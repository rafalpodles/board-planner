import type { ScopedDb } from "@/lib/db-scope";
import type { ILinkedPR, RuleShortfall } from "@/types";
import { asUnread, isOwnPullRequest, missingText, PULL_REQUEST_RULES, ruleConflictOf, type RuleBoard, type Unread } from "@/lib/column-rules";
import { logActivity } from "@/lib/activity";
import { decryptSecret } from "@/lib/encryption";
import { fetchPullRequests, GitHubRateLimited, GitHubRefused, matchPRsToTasks, parseRepoString } from "@/lib/github";
import { rereadPullRequest, type RereadPullRequest, type SyncableProject } from "@/lib/github-sync";
import { recordLinkChanges } from "@/lib/pr-links";
import { countInWindow } from "@/lib/rate-limit";
import { repositoriesOfProvider } from "@/lib/repo-match";
import { projectRepositoryUrl, repositoryProvider } from "@/lib/repository";

/** How long somebody waits for GitHub before a refusal; each of its requests may take 15 s, one after another */
export const REREAD_DEADLINE_MS = 10_000;
const MOST_READ = 3;
/** Rereads for one board, and for one person or token on it, so that none of them spends the board's */
export const BOARD_READS = 60;
export const OWN_READS = 20;
const READ_WINDOW_MS = 10 * 60_000;

/**
 * `full` also looks for pull requests the board has not linked yet: a worker reports seconds after its
 * merge, before any sync. `linked` rereads only what is linked, `none` judges on what is stored.
 */
export type RereadDepth = "full" | "linked" | "none";

/** What one move has asked GitHub so far: it has one deadline and takes one place in the limits, however much it asks */
export interface Asking {
  reread: RereadDepth;
  /** Whose share of the rereads this takes, null for a worker: its report comes once and nobody is there to try again */
  asker: string | null;
  /** The links it has asked about, whether or not there was an answer */
  asked: string[];
  /** The links GitHub has answered for from the board's own repository, under whatever name */
  confirmed: string[];
  /** The links a newer run may speak for: from when GitHub is asked which, until it has said so */
  doubted: Set<string>;
  /** Why something could not be read */
  unread: Unread | null;
  until?: number;
  tooOften?: Unread | null;
}

type Task = { _id: unknown; taskNumber: number; linkedPRs?: ILinkedPR[] | null };

const PROJECT_PATHS = "key formerKeys githubRepo repositoryUrl repositories gitlabRepo gitlabHost githubToken";

const nothingRead = (cause: Omit<Unread, "rules">): Unread => ({ ...cause, rules: PULL_REQUEST_RULES });
const tryIn = (at: Date): string => `try in ${Math.max(1, Math.ceil((at.getTime() - Date.now()) / 60_000))} min`;

function notRead(err: unknown): Unread {
  if (!(err instanceof GitHubRateLimited || err instanceof GitHubRefused)) return nothingRead({ why: "GitHub did not answer", short: "GitHub did not answer", again: "now" });
  return nothingRead({ ...refusedBecause(err), again: "fixed" });
}

function refusedBecause(err: GitHubRateLimited | GitHubRefused): Pick<Unread, "why" | "short"> {
  if (err instanceof GitHubRateLimited) return { why: "GitHub's rate limit for this board's token is spent", short: `GitHub's limit is spent, ${tryIn(err.until)}` };
  if (err.status === 401) return { why: "GitHub refused this board's token", short: "GitHub refused the token" };
  const answered = `GitHub answered ${err.status}`;
  if (err.status !== 404) return { why: answered, short: answered };
  return { why: `${answered}: check the repository's address in Settings, Integrations, and that the board's token may read it`, short: "GitHub did not find the repository" };
}

async function spent(projectId: string, asking: Asking): Promise<Unread | null> {
  if (asking.tooOften === undefined) asking.tooOften = asking.asker === null ? null : await overLimit(projectId, asking.asker);
  return asking.tooOften;
}

async function overLimit(projectId: string, asker: string): Promise<Unread | null> {
  const over = async (key: string, limit: number, why: string) => {
    const { count, resetAt } = await countInWindow(`rule-reread:${projectId}${key}`, READ_WINDOW_MS);
    return count > limit ? nothingRead({ why, short: `GitHub asked too often, ${tryIn(resetAt)}`, again: "fixed" }) : null;
  };
  // One's own first: what that refuses is not counted against the board
  return (
    (await over(`:${asker}`, OWN_READS, "this account or token has had GitHub asked too often in the last ten minutes")) ??
    (await over("", BOARD_READS, "this board has asked GitHub too often in the last ten minutes"))
  );
}

const ACCESS = { checks: "check runs", statuses: "commit statuses" };

function ciUnread(pulls: (RereadPullRequest | null)[]): Unread | null {
  const unknown = pulls.filter((pull) => pull?.ci === "unknown");
  if (unknown.length === 0) return null;
  const refused = unknown.some((pull) => pull?.workflowsUnread === "refused") ? ["workflow runs"] : [];
  const lacking = [...new Set(unknown.flatMap((pull) => pull?.missingAccess ?? []))].map((access) => ACCESS[access]).concat(refused);
  return {
    why: lacking.length > 0 ? `the board's GitHub token may not read ${lacking.join(" or ")}` : "GitHub did not say what CI has found",
    short: lacking.length > 0 ? `The token may not read ${lacking.join(" or ")}` : "GitHub did not answer",
    rules: ["ci"],
    again: lacking.length > 0 ? "fixed" : "now",
  };
}

const withinDeadline = (asking: Asking, work: Promise<Unread | null>): Promise<Unread | null> => {
  asking.until ??= Date.now() + REREAD_DEADLINE_MS;
  const left = asking.until - Date.now();
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<Unread>((resolve) => {
    timer = setTimeout(
      () => resolve(nothingRead({ why: `GitHub did not answer within ${REREAD_DEADLINE_MS / 1000} seconds`, short: "GitHub did not answer", again: "now" })),
      left
    );
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

const githubRepositories = (project: RuleBoard): string[] => {
  const listed = repositoriesOfProvider(project, "github");
  if (listed.length > 0) return listed;
  return repositoryProvider(project) === "github" ? [projectRepositoryUrl(project)] : [];
};

async function linkWhatIsMissing(db: ScopedDb, project: SyncableProject, task: Task, repositories: string[]): Promise<ILinkedPR[]> {
  const token = decryptSecret(project.githubToken!, db.organisation);
  const found = await Promise.all(
    repositories.slice(0, MOST_READ).map(async (url) => {
      const parsed = parseRepoString(url);
      if (!parsed) return [];
      const pulls = await fetchPullRequests(parsed.owner, parsed.repo, token);
      return matchPRsToTasks(pulls, project.key, project.formerKeys ?? []).filter((pr) => pr.matchedTaskNumbers.includes(task.taskNumber));
    })
  );
  const links = found
    .flat()
    .filter(({ url }) => !(task.linkedPRs ?? []).some((link) => link.url === url))
    .sort((one, other) => other.updatedAt.getTime() - one.updatedAt.getTime())
    .slice(0, MOST_READ)
    .map(({ matchedTaskNumbers: _numbers, ...pr }) => ({ ...pr, provider: "github" as const, ci: "unknown" as const }) as unknown as ILinkedPR);
  for (const link of links) {
    const { modifiedCount } = await db.Task.updateOne(
      { _id: String(task._id), project: project._id, "linkedPRs.url": { $ne: link.url } },
      { $push: { linkedPRs: link } },
      { timestamps: false }
    );
    if (modifiedCount > 0) await recordLinkChanges(db, project._id, String(task._id), null, [link], []);
  }
  return links;
}

type Reader = typeof rereadPullRequest;
/** Who can read one pull request again. What is at a host that is not here is judged on what is stored. */
const READERS: Partial<Record<NonNullable<ILinkedPR["provider"]>, Reader>> = { github: rereadPullRequest };

/** A doubt counts as soon as it arises: the move may not wait long enough to hear what came of it */
async function readInDoubt(reader: Reader, db: ScopedDb, project: SyncableProject, link: ILinkedPR, { doubted }: Asking) {
  const pull = await reader(db, project, link, undefined, () => doubted.add(link.url));
  if (!pull?.workflowsUnread) doubted.delete(link.url);
  return pull;
}

/**
 * Asks about the one open pull request that would let a task in, since somebody may have pushed to it
 * since it was read. When its host cannot be asked, or may not be asked again yet, what is stored stands.
 */
export async function rereadOne(db: ScopedDb, projectId: string, task: Task, url: string, asking: Asking): Promise<void> {
  asking.asked.push(url);
  const link = (task.linkedPRs ?? []).find((one) => one.url === url);
  const reader = link && READERS[link.provider ?? "github"];
  const project = reader && (await db.Project.findById(projectId, PROJECT_PATHS).lean<SyncableProject & RuleBoard>());
  if (!project || (await spent(projectId, asking))) return;
  const confirmed: string[] = [];
  const read = async () => {
    const pull = await readInDoubt(reader, db, project, link, asking);
    if (pull) confirmed.push(url);
    return ciUnread([pull]);
  };
  asking.unread = (await withinDeadline(asking, read().catch((err) => couldNotRead(err, task, project)))) ?? asking.unread;
  asking.confirmed.push(...confirmed);
}

/**
 * Asks GitHub about the rest of a task's pull requests before a rule refuses it, and stores the answers.
 * What was asked goes on past the deadline and is stored, so the next try may find it there.
 */
export async function rereadForRules(db: ScopedDb, projectId: string, task: Task, asking: Asking): Promise<void> {
  const confirmed: string[] = [];
  asking.unread = (await readAgain(db, projectId, task, asking, confirmed)) ?? asking.unread;
  asking.confirmed.push(...confirmed);
}

function couldNotRead(err: unknown, task: Task, project: SyncableProject): Unread {
  console.warn(`Could not read the pull requests of task ${task.taskNumber} on ${project.key} again:`, err instanceof Error ? err.message : err);
  return notRead(err);
}

async function readAgain(db: ScopedDb, projectId: string, task: Task, asking: Asking, confirmed: string[]): Promise<Unread | null> {
  const { reread: depth, asked } = asking;
  if (depth === "none") return null;
  const project = await db.Project.findById(projectId, PROJECT_PATHS).lean<SyncableProject & RuleBoard>();
  const repositories = project ? githubRepositories(project) : [];
  if (!project) return null;
  if (repositories.length === 0) {
    const links = task.linkedPRs ?? [];
    // What the refusal says of these already ends with the sync: a sync links them under the address the board has now
    if (links.length > 0 && !links.some((link) => isOwnPullRequest(project, link.url))) return null;
    return repositoriesOfProvider(project, "gitlab").length > 0 || repositoryProvider(project) === "gitlab"
      ? nothingRead({ why: "GitLab is read only when the board is synced, in its settings", short: "Sync the board" })
      : null;
  }
  if (!project.githubToken) return nothingRead({ why: "the board has no GitHub token", short: "No GitHub token", again: "fixed" });

  const linked = (task.linkedPRs ?? [])
    .filter((link) => (link.provider ?? "github") === "github" && !asked.includes(link.url))
    .sort(
      (one, other) =>
        Number(isOwnPullRequest(project, other.url)) - Number(isOwnPullRequest(project, one.url)) ||
        Number(one.state === "closed") - Number(other.state === "closed") ||
        new Date(other.updatedAt).getTime() - new Date(one.updatedAt).getTime()
    )
    .slice(0, MOST_READ);
  if (linked.length === 0 && depth !== "full") return null;
  const tooOften = await spent(projectId, asking);
  if (tooOften) return tooOften;

  const read = async (): Promise<Unread | null> => {
    const reread = (links: ILinkedPR[]) =>
      Promise.all(
        links.map(async (link) => {
          asked.push(link.url);
          const pull = await readInDoubt(rereadPullRequest, db, project, link, asking);
          if (pull) confirmed.push(link.url);
          return pull;
        })
      );
    // Beside what is linked too: a second pull request may have merged seconds ago, after the first was closed
    const missing = depth === "full" ? linkWhatIsMissing(db, project, task, repositories).then(reread) : Promise.resolve([]);
    const answers = await Promise.allSettled([...linked.map(async (link) => reread([link])), missing]);
    const refused = answers.find((answer) => answer.status === "rejected");
    if (refused) return notRead(refused.reason);
    return ciUnread(answers.flatMap((answer) => (answer.status === "fulfilled" ? answer.value : [])));
  };
  return withinDeadline(asking, read().catch((err) => couldNotRead(err, task, project)));
}

export interface RuleRefusal {
  ok: false;
  error: string;
  status: 409;
  ruleConflict: ReturnType<typeof ruleConflictOf>;
}

export function ruleRefusal(board: RuleBoard | null | undefined, column: string, found: RuleShortfall[], subject: string, unread: Unread | null = null): RuleRefusal {
  const { missing, why, short } = asUnread(found, unread);
  const ruleConflict = { ...ruleConflictOf(board, column, missing), ...(why ? { unread: why, unreadShort: short } : {}) };
  return { ok: false, error: `${subject} ${ruleConflict.column.label}: ${missingText(missing, why)}.`, status: 409, ruleConflict };
}

const kindsOf = (missing: RuleShortfall[]) => missing.map(({ rule }) => rule).join(",");

interface OnTask {
  projectId: string;
  taskId: string;
  actorId: string;
  missing: RuleShortfall[];
}

/**
 * Kept in the task's history: it is where somebody asks why the task did not move, and `project, action,
 * createdAt` is indexed, so a board's refusals are counted from the same rows. `repeated` is a move
 * that may have been refused before, tried again by the clock or reported twice: it is stored again only
 * when what is missing has changed. `waits` is a worker's task left in review, which nothing tries again
 * by itself.
 */
export async function recordRuleRefusal(
  db: ScopedDb,
  { projectId, taskId, actorId, missing, column, unread = null, repeated = false, waits = false }: OnTask & { column: string; unread?: Unread | null; repeated?: boolean; waits?: boolean }
): Promise<void> {
  const { why, again } = asUnread(missing, unread);
  const advice = again && `. The task waits in review: ${again === "fixed" ? "once that is fixed, " : ""}move it again to have it checked`;
  const text = missingText(missing, why) + (waits && advice ? advice : "");
  if (repeated) {
    const last = await db.ActivityLog.findOne({ task: taskId, action: "rule_refused" }, "oldValue newValue").sort({ createdAt: -1 }).lean();
    if (last?.oldValue === column && last.newValue === text) return;
  }
  await logActivity(db, projectId, taskId, actorId, "rule_refused", kindsOf(missing), column, text);
}

export const recordRuleOverride = (db: ScopedDb, { projectId, taskId, actorId, missing, reason }: OnTask & { reason: string }): Promise<void> =>
  logActivity(db, projectId, taskId, actorId, "rule_overridden", kindsOf(missing), reason, missingText(missing));
