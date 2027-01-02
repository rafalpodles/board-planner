import type { ScopedDb } from "@/lib/db-scope";
import type { ILinkedPR, RuleShortfall } from "@/types";
import { asUnread, isOwnPullRequest, missingText, PULL_REQUEST_RULES, ruleConflictOf, type RuleBoard, type Unread } from "@/lib/column-rules";
import { logActivity } from "@/lib/activity";
import { raiseBoardVersion } from "@/lib/board-version";
import { decryptSecret } from "@/lib/encryption";
import { fetchPullRequests, GitHubRateLimited, GitHubRefused, matchPRsToTasks, parseRepoString } from "@/lib/github";
import { GitLabRefused } from "@/lib/gitlab";
import { AnotherGitLab, rereadMergeRequest } from "@/lib/gitlab-sync";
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

/** What one move has asked GitHub or GitLab so far: it has one deadline and takes one place in the limits, however much it asks */
export interface Asking {
  reread: RereadDepth;
  /** Whose share of the rereads this takes, null for a worker: its report comes once and nobody is there to try again */
  asker: string | null;
  /** The links it has asked about, whether or not there was an answer */
  asked: string[];
  /** The links that were answered for from the board's own repository, under whatever name */
  confirmed: string[];
  /** The links a newer run may speak for, from when GitHub is asked which until it has said so, and why it has not */
  doubted: Map<string, Unread>;
  /** Why something could not be read */
  unread: Unread | null;
  until?: number;
  /** The deadline has passed, so the move may be over before the rest of the answers is stored */
  late?: boolean;
  /** An answer was stored on the task in time: open boards hear of it with the move, or from its writer when it is refused */
  stored?: boolean;
  limit?: { who: string; resetAt: Date } | null;
  /** That it may not ask again yet, and for how long */
  tooOften?: Unread;
}

type Task = { _id: unknown; taskNumber: number; linkedPRs?: ILinkedPR[] | null };

const PROJECT_PATHS = "key formerKeys githubRepo repositoryUrl repositories gitlabRepo gitlabHost githubToken gitlabToken";

const nothingRead = (cause: Omit<Unread, "rules">): Unread => ({ ...cause, rules: PULL_REQUEST_RULES });

type Host = NonNullable<ILinkedPR["provider"]>;
const HOST_NAMES: Record<Host, string> = { github: "GitHub", gitlab: "GitLab" };
type ReadableProject = SyncableProject & RuleBoard & { gitlabToken?: string | null };
const TOKENS = { github: "githubToken", gitlab: "gitlabToken" } as const;
const hostOf = (link: Pick<ILinkedPR, "provider"> | undefined): Host => link?.provider ?? "github";

const minutesUntil = (at: Date): number => Math.max(1, Math.ceil((at.getTime() - Date.now()) / 60_000));
const tryIn = (at: Date): string => `try in ${minutesUntil(at)} min`;
export function waitFor({ resetAt }: { resetAt: Date }): string {
  const minutes = minutesUntil(resetAt);
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

function notRead(err: unknown, host: Host): Unread {
  if (err instanceof AnotherGitLab) return nothingRead({ why: "this board's GitLab host is another one (Settings, Integrations)", short: "Another GitLab host in Settings", again: "fixed" });
  if (err instanceof GitHubRateLimited) return nothingRead({ why: "GitHub's rate limit for this board's token is spent", short: `GitHub's limit is spent, ${tryIn(err.until)}`, again: "fixed", passes: true });
  if (err instanceof GitHubRefused) return nothingRead({ ...refusedBecause(err, "github"), again: "fixed" });
  if (err instanceof GitLabRefused) return nothingRead({ ...refusedBecause(err, "gitlab"), again: "fixed" });
  const silent = `${HOST_NAMES[host]} did not answer`;
  return nothingRead({ why: silent, short: silent, again: "now" });
}

function refusedBecause({ status }: GitHubRefused | GitLabRefused, host: Host): Pick<Unread, "why" | "short" | "passes"> {
  const name = HOST_NAMES[host];
  if (status === 401) return { why: `${name} refused this board's token`, short: `${name} refused the token` };
  const answered = `${name} answered ${status}`;
  if (status !== 404) return { why: answered, short: answered, ...(status === 429 || status >= 500 ? { passes: true } : {}) };
  return { why: `${answered}: check the repository's address in Settings, Integrations, and that the board's token may read it`, short: `${name} did not find the repository` };
}

const noTokenFor = (host: Host): Unread => nothingRead({ why: `the board has no ${HOST_NAMES[host]} token`, short: `No ${HOST_NAMES[host]} token`, again: "fixed" });

async function spent(projectId: string, asking: Asking, host: Host): Promise<Unread | null> {
  if (asking.limit === undefined) asking.limit = asking.asker === null ? null : await overLimit(projectId, asking.asker);
  if (!asking.limit) return null;
  const { who, resetAt } = asking.limit;
  asking.tooOften = nothingRead({
    why: `${who} has asked ${HOST_NAMES[host]} too often in the last ten minutes: try again in ${waitFor(asking.limit)}`,
    short: `${HOST_NAMES[host]} asked too often, ${tryIn(resetAt)}`,
    again: "fixed",
  });
  return asking.tooOften;
}

async function overLimit(projectId: string, asker: string): Promise<Asking["limit"]> {
  const over = async (who: string, key: string, limit: number) => {
    const { count, resetAt } = await countInWindow(`rule-reread:${projectId}${key}`, READ_WINDOW_MS);
    return count > limit ? { who, resetAt } : null;
  };
  // One's own first: what that refuses is not counted against the board
  return (await over("this account or token", `:${asker}`, OWN_READS)) ?? (await over("this board", "", BOARD_READS));
}

const ACCESS = { checks: "check runs", statuses: "commit statuses" };

type ReadAgain = Pick<RereadPullRequest, "headSha"> & Partial<Pick<RereadPullRequest, "ci" | "missingAccess" | "workflowsUnread">>;

const CI_NOT_SAID: Unread = { why: "GitHub did not say what CI has found", short: "GitHub did not answer", rules: ["ci"], again: "now" };

function ciUnread(pulls: (ReadAgain | null)[]): Unread | null {
  const unknown = pulls.filter((pull) => pull?.ci === "unknown");
  if (unknown.length === 0) return null;
  const refused = unknown.some((pull) => pull?.workflowsUnread === "refused") ? ["workflow runs"] : [];
  const lacking = [...new Set(unknown.flatMap((pull) => pull?.missingAccess ?? []))].map((access) => ACCESS[access]).concat(refused);
  if (lacking.length === 0) return CI_NOT_SAID;
  const named = lacking.join(" or ");
  return { why: `the board's GitHub token may not read ${named}`, short: `The token may not read ${named}`, rules: ["ci"], again: "fixed" };
}

async function noteStored(db: ScopedDb, projectId: string, asking: Asking): Promise<void> {
  if (asking.late) await raiseBoardVersion(db, projectId);
  else asking.stored = true;
}

const withinDeadline = (asking: Asking, work: Promise<Unread | null>, host: Host): Promise<Unread | null> => {
  asking.until ??= Date.now() + REREAD_DEADLINE_MS;
  const left = asking.until - Date.now();
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<Unread>((resolve) => {
    const why = `${HOST_NAMES[host]} did not answer within ${REREAD_DEADLINE_MS / 1000} seconds`;
    timer = setTimeout(() => {
      asking.late = true;
      resolve(nothingRead({ why, short: `${HOST_NAMES[host]} did not answer`, again: "now" }));
    }, left);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

const githubRepositories = (project: RuleBoard): string[] => {
  const listed = repositoriesOfProvider(project, "github");
  if (listed.length > 0) return listed;
  return repositoryProvider(project) === "github" ? [projectRepositoryUrl(project)] : [];
};

const onGitlab = (project: RuleBoard): boolean => repositoriesOfProvider(project, "gitlab").length > 0 || repositoryProvider(project) === "gitlab";

const unlinkedOnGitlab = (project: RuleBoard, links: readonly unknown[]): Unread | null =>
  links.length > 0 || !onGitlab(project)
    ? null
    : nothingRead({ why: "a merge request on GitLab is linked only when the board is synced, in Settings, Integrations", short: "Sync the board" });

type Tokens = Pick<ReadableProject, "githubToken" | "gitlabToken">;
const hasToken = (project: Tokens, link: ILinkedPR): boolean => !!project[TOKENS[hostOf(link)]];
const canBeAsked = (project: RuleBoard, links: ILinkedPR[]): ILinkedPR[] =>
  links.filter((link) => (hostOf(link) === "github" ? githubRepositories(project).length > 0 : isOwnPullRequest(project, link.url)));

function withoutTokenFor(project: RuleBoard & Tokens, toRead: ILinkedPR[]): Unread | null {
  const noToken = toRead.find((link) => !hasToken(project, link));
  if (noToken) return noTokenFor(hostOf(noToken));
  return !project.githubToken && githubRepositories(project).length > 0 && !toRead.some((link) => hasToken(project, link)) ? noTokenFor("github") : null;
}

/** What a move would answer without asking anybody: on a board with nothing on GitHub it looks for no other merge request */
export function unreadWithoutAsking(project: RuleBoard & Tokens, links: ILinkedPR[]): Unread | null {
  return withoutTokenFor(project, canBeAsked(project, links)) ?? (githubRepositories(project).length > 0 ? null : unlinkedOnGitlab(project, links));
}

async function linkWhatIsMissing(db: ScopedDb, project: SyncableProject, task: Task, repositories: string[], asking: Asking): Promise<ILinkedPR[]> {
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
    if (modifiedCount === 0) continue;
    await recordLinkChanges(db, project._id, String(task._id), null, [link], []);
    await noteStored(db, String(project._id), asking);
  }
  return links;
}

type Reader = (...args: Parameters<typeof rereadPullRequest>) => Promise<ReadAgain | null>;
const READERS: Record<Host, Reader> = { github: rereadPullRequest, gitlab: rereadMergeRequest };

/** A doubt counts as soon as it arises: the move may not wait long enough to hear what came of it */
async function readInDoubt(db: ScopedDb, project: SyncableProject, link: ILinkedPR, { doubted }: Asking) {
  const pull = await READERS[hostOf(link)](db, project, link, undefined, () => doubted.set(link.url, CI_NOT_SAID));
  const why = pull?.workflowsUnread ? ciUnread([pull]) : null;
  if (why) doubted.set(link.url, why);
  else doubted.delete(link.url);
  return pull;
}

/** Why what is missing could not be read. CI in doubt has its own reason: what else was not read may be on another host. */
export function whyUnread(missing: RuleShortfall[], links: ILinkedPR[] | null | undefined, { unread, doubted }: Pick<Asking, "unread" | "doubted">): Unread | null {
  const inDoubt = missing.find(({ rule, reason }) => rule === "ci" && reason === "unread");
  const link = inDoubt && links?.find(({ number, url }) => number === inDoubt.pullRequest && doubted.has(url));
  const why = link && doubted.get(link.url);
  return why ? { ...why, rules: [...new Set([...why.rules, ...(unread?.rules ?? [])])] } : unread;
}

/**
 * Asks about the one open pull request that would let a task in, since somebody may have pushed to it
 * since it was read. When there is no answer, what is stored stands for a person and for CI, and an
 * approval does not let a machine in (`judgeRules`).
 */
export async function rereadOne(db: ScopedDb, projectId: string, task: Task, url: string, asking: Asking): Promise<void> {
  asking.asked.push(url);
  const link = (task.linkedPRs ?? []).find((one) => one.url === url);
  const host = hostOf(link);
  const project = link && (await db.Project.findById(projectId, PROJECT_PATHS).lean<ReadableProject>());
  if (!project || (await spent(projectId, asking, host))) return;
  const confirmed: string[] = [];
  const read = async () => {
    const pull = await readInDoubt(db, project, link, asking);
    if (pull) {
      confirmed.push(url);
      await noteStored(db, projectId, asking);
    } else if (!project[TOKENS[host]]) return noTokenFor(host);
    return ciUnread([pull]);
  };
  asking.unread = (await withinDeadline(asking, read().catch((err) => couldNotRead(err, task, project, host)), host)) ?? asking.unread;
  asking.confirmed.push(...confirmed);
}

/**
 * Asks about the rest of a task's pull requests before a rule refuses it, and stores the answers.
 * What was asked goes on past the deadline and is stored, so the next try may find it there.
 */
export async function rereadForRules(db: ScopedDb, projectId: string, task: Task, asking: Asking): Promise<void> {
  const confirmed: string[] = [];
  asking.unread = (await readAgain(db, projectId, task, asking, confirmed)) ?? asking.unread;
  asking.confirmed.push(...confirmed);
}

function couldNotRead(err: unknown, task: Task, project: SyncableProject, host: Host): Unread {
  console.warn(`Could not read the pull requests of task ${task.taskNumber} on ${project.key} again:`, err instanceof Error ? err.message : err);
  return notRead(err, host);
}

async function readAgain(db: ScopedDb, projectId: string, task: Task, asking: Asking, confirmed: string[]): Promise<Unread | null> {
  const { reread: depth, asked } = asking;
  if (depth === "none") return null;
  const project = await db.Project.findById(projectId, PROJECT_PATHS).lean<ReadableProject>();
  if (!project) return null;
  const repositories = githubRepositories(project);
  const links = task.linkedPRs ?? [];
  const toRead = canBeAsked(project, links).filter((link) => !asked.includes(link.url));
  const linked = toRead
    .filter((link) => hasToken(project, link))
    .sort(
      (one, other) =>
        Number(isOwnPullRequest(project, other.url)) - Number(isOwnPullRequest(project, one.url)) ||
        Number(one.state === "closed") - Number(other.state === "closed") ||
        new Date(other.updatedAt).getTime() - new Date(one.updatedAt).getTime()
    )
    .slice(0, MOST_READ);
  const withoutToken = withoutTokenFor(project, toRead);
  const looksForMore = depth === "full" && repositories.length > 0 && !!project.githubToken;
  if (linked.length === 0 && !looksForMore) {
    return withoutToken ?? unlinkedOnGitlab(project, links);
  }
  const host = hostOf(linked[0]);
  const tooOften = await spent(projectId, asking, host);
  if (tooOften) return tooOften;

  const read = async (): Promise<Unread | null> => {
    const reread = async (links: ILinkedPR[]) => {
      const answers = await Promise.allSettled(
        links.map(async (link) => {
          asked.push(link.url);
          const pull = await readInDoubt(db, project, link, asking);
          if (pull) {
            confirmed.push(link.url);
            await noteStored(db, projectId, asking);
          }
          return pull;
        })
      );
      return answers.map((answer) => {
        if (answer.status === "rejected") throw answer.reason;
        return answer.value;
      });
    };
    // Beside what is linked too: a second pull request may have merged seconds ago, after the first was closed
    const missing = looksForMore ? linkWhatIsMissing(db, project, task, repositories, asking).then(reread) : Promise.resolve([]);
    const answers = await Promise.allSettled([...linked.map(async (link) => reread([link])), missing]);
    const at = answers.findIndex(({ status }) => status === "rejected");
    if (at >= 0) return notRead((answers[at] as PromiseRejectedResult).reason, hostOf(linked[at]));
    return withoutToken ?? ciUnread(answers.flatMap((answer) => (answer.status === "fulfilled" ? answer.value : [])));
  };
  return withinDeadline(asking, read().catch((err) => couldNotRead(err, task, project, host)), host);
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
