import type { ScopedDb } from "@/lib/db-scope";
import type { ILinkedPR, RuleShortfall } from "@/types";
import { isOwnPullRequest, missingText, PULL_REQUEST_RULES, ruleConflictOf, type RuleBoard, type Unread } from "@/lib/column-rules";
import { logActivity } from "@/lib/activity";
import { decryptSecret } from "@/lib/encryption";
import { fetchPullRequests, GitHubRateLimited, GitHubRefused, matchPRsToTasks, parseRepoString } from "@/lib/github";
import { rereadPullRequest, type SyncableProject } from "@/lib/github-sync";
import { recordLinkChanges } from "@/lib/pr-links";
import { countInWindow } from "@/lib/rate-limit";
import { repositoriesOfProvider } from "@/lib/repo-match";
import { projectRepositoryUrl, repositoryProvider } from "@/lib/repository";

/** How long somebody waits for GitHub before a refusal; each of its requests may take 15 s, one after another */
export const REREAD_DEADLINE_MS = 10_000;
const MOST_READ = 3;
const READS_PER_WINDOW = 60;
const READ_WINDOW_MS = 10 * 60_000;

/**
 * `full` also looks for pull requests the board has not linked yet: a worker reports seconds after its
 * merge, before any sync. `linked` rereads only what is linked, `none` judges on what is stored.
 */
export type RereadDepth = "full" | "linked" | "none";

type Task = { _id: unknown; taskNumber: number; linkedPRs?: ILinkedPR[] | null };

const PROJECT_PATHS = "key formerKeys githubRepo repositoryUrl repositories gitlabRepo gitlabHost githubToken";

function why(err: unknown): string {
  if (err instanceof GitHubRateLimited) return "GitHub's rate limit for this board's token is spent";
  if (err instanceof GitHubRefused) return err.status === 401 ? "GitHub refused this board's token" : `GitHub answered ${err.status}`;
  return "GitHub did not answer";
}

const nothingRead = (reason: string): Unread => ({ why: reason, rules: PULL_REQUEST_RULES });

const withinDeadline = (work: Promise<Unread | null>): Promise<Unread | null> => {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<Unread>((resolve) => {
    timer = setTimeout(() => resolve(nothingRead(`GitHub did not answer within ${REREAD_DEADLINE_MS / 1000} seconds`)), REREAD_DEADLINE_MS);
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

/**
 * Asks GitHub about a task's pull requests before a rule refuses it, and stores the answers. Null when
 * they were read, or when there is nothing to ask GitHub about; otherwise why they could not be.
 * What was asked goes on past the deadline and is stored, so the next try may find it there.
 */
export async function rereadForRules(db: ScopedDb, projectId: string, task: Task, depth: RereadDepth): Promise<Unread | null> {
  if (depth === "none") return null;
  const project = await db.Project.findById(projectId, PROJECT_PATHS).lean<SyncableProject & RuleBoard>();
  const repositories = project ? githubRepositories(project) : [];
  if (!project) return null;
  if (repositories.length === 0) {
    return repositoriesOfProvider(project, "gitlab").length > 0 || repositoryProvider(project) === "gitlab"
      ? nothingRead("GitLab is read only when the board is synced, in its settings")
      : null;
  }
  if (!project.githubToken) return nothingRead("the board has no GitHub token");

  const linked = (task.linkedPRs ?? [])
    .filter((link) => isOwnPullRequest(project, link.url))
    .sort((one, other) => Number(one.state === "closed") - Number(other.state === "closed") || new Date(other.updatedAt).getTime() - new Date(one.updatedAt).getTime())
    .slice(0, MOST_READ);
  if (linked.length === 0 && depth !== "full") return null;
  if ((await countInWindow(`rule-reread:${projectId}`, READ_WINDOW_MS)).count > READS_PER_WINDOW) {
    return nothingRead("this board has asked GitHub too often in the last ten minutes");
  }

  const read = async (): Promise<Unread | null> => {
    const reread = (links: ILinkedPR[]) => Promise.all(links.map((link) => rereadPullRequest(db, project, link)));
    // Beside what is linked too: a second pull request may have merged seconds ago, after the first was closed
    const missing = depth === "full" ? linkWhatIsMissing(db, project, task, repositories).then(reread) : Promise.resolve([]);
    const answers = await Promise.allSettled([...linked.map(async (link) => reread([link])), missing]);
    const refused = answers.find((answer) => answer.status === "rejected");
    if (refused) return nothingRead(why(refused.reason));
    const noCi = answers.some((answer) => answer.status === "fulfilled" && answer.value.some((pull) => pull?.ci === "unknown"));
    return noCi ? { why: "GitHub did not say what CI has found", rules: ["ci"] } : null;
  };
  return withinDeadline(
    read().catch((err) => {
      console.warn(`Could not read the pull requests of task ${task.taskNumber} on ${project.key} again:`, err instanceof Error ? err.message : err);
      return nothingRead(why(err));
    })
  );
}

export interface RuleRefusal {
  ok: false;
  error: string;
  status: 409;
  ruleConflict: ReturnType<typeof ruleConflictOf>;
}

export function ruleRefusal(board: RuleBoard | null | undefined, column: string, missing: RuleShortfall[], subject: string): RuleRefusal {
  const ruleConflict = ruleConflictOf(board, column, missing);
  return { ok: false, error: `${subject} ${ruleConflict.column.label}: ${missingText(missing)}.`, status: 409, ruleConflict };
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
 * createdAt` is indexed, so a board's refusals are counted from the same rows. `repeated` is a retry by
 * the clock of a move already refused, which is said again only when what is missing has changed.
 */
export async function recordRuleRefusal(
  db: ScopedDb,
  { projectId, taskId, actorId, missing, column, repeated = false }: OnTask & { column: string; repeated?: boolean }
): Promise<void> {
  const text = missingText(missing);
  if (repeated) {
    const last = await db.ActivityLog.findOne({ task: taskId, action: "rule_refused" }, "oldValue newValue").sort({ createdAt: -1 }).lean();
    if (last?.oldValue === column && last.newValue === text) return;
  }
  await logActivity(db, projectId, taskId, actorId, "rule_refused", kindsOf(missing), column, text);
}

export const recordRuleOverride = (db: ScopedDb, { projectId, taskId, actorId, missing, reason }: OnTask & { reason: string }): Promise<void> =>
  logActivity(db, projectId, taskId, actorId, "rule_overridden", kindsOf(missing), reason, missingText(missing));
