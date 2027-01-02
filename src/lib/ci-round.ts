import type { ScopedDb } from "@/lib/db-scope";
import { raiseBoardVersion } from "@/lib/board-version";
import { columnFor } from "@/lib/columns";
import { decryptSecret } from "@/lib/encryption";
import { MAX_ROUNDS, whyNoFollowUp } from "@/lib/follow-up";
import { areUnfinished, branchCi, countedChecks, isLasting, NO_BRANCH } from "@/lib/counted-checks";
import { failedChecks, GitHubRateLimited, GitHubRefused, parseRepoString, reduceRequired } from "@/lib/github";
import { rereadPullRequest, type SyncableProject } from "@/lib/github-sync";
import { prUrlNamesProjectRepo, sameRepo } from "@/lib/repo-match";
import { putBack, SEND_BACK_PROJECT_FIELDS, SENT_BACK_FIELDS } from "@/lib/task-send-back";
import { WITH_HOLD } from "@/lib/task-hold";
import { projectRunsWorkers } from "@/lib/worker-gate";
import { canServe, ownerReachableProjectIds } from "@/lib/worker-service";
import type { FailedCheck, FailedOnCommit, ILinkedPR, IProject, ITask, ITaskSentBack, IWorker } from "@/types";

const MAX_CHECKS = 20;
const MAX_NAME_CHARS = 200;

export interface Delivered {
  taskId: string;
  runId: string;
  pullRequest: string;
  head: string;
}

/** Why CI of this pull request is not this machine's to follow any more. */
export type Over = "superseded" | "switched-off" | "unsupported" | "merged" | "closed" | "another-head" | "told" | "no-access";

export type CiAnswer =
  | { state: "over"; why: Over }
  | { state: "wait" }
  | { state: "green" }
  | { state: "red"; base: string; failed: (FailedOnCommit & { onBase: boolean })[]; round: number; of: number }
  | { state: "started"; round: number; of: number };

const numberIn = (url: string): number => Number(/\/pull\/(\d+)\/?$/.exec(url)?.[1]);
const repositoryIn = (url: string): string => url.replace(/\/pull\/\d+\/?$/, "");
const isSamePullRequest = (a: string, b: string): boolean => numberIn(a) === numberIn(b) && sameRepo(repositoryIn(a), repositoryIn(b));

/** The rounds this pull request had since a person last sent its work back. */
function roundsOf(sent: ITaskSentBack[] = [], pullRequest: string): ITaskSentBack[] {
  return sent.slice(sent.findLastIndex(({ reason }) => reason === "remarks") + 1).filter((entry) => entry.round && isSamePullRequest(entry.pullRequest, pullRequest));
}

/**
 * What CI says of a commit this machine delivered, by the rule the board's own badge goes by, and with `start` the
 * round that corrects it: the checks are named by their place in the last answer, and must still be failing.
 */
export async function ciOf(db: ScopedDb, worker: IWorker, delivered: Delivered, start?: string[]): Promise<CiAnswer> {
  const over = (why: Over): CiAnswer => ({ state: "over", why });
  const { taskId, runId, pullRequest: url, head } = delivered;
  const ownerId = String(worker.owner);
  const task = await db.Task.findById(taskId).select(`+question ${SENT_BACK_FIELDS} ${WITH_HOLD}`).lean<ITask | null>();
  const project = task && (await db.Project.findById(task.project, `${SEND_BACK_PROJECT_FIELDS} formerKeys githubConnection columnRules`).lean<IProject | null>());
  if (!task || !project) return over("superseded");

  const { execution } = task;
  const theirs = execution?.runId || execution?.lastRunId !== runId || String(execution?.workerId) !== String(worker._id) || String(task.assignee) !== ownerId;
  if (theirs || task.archivedAt || task.question?.state === "open" || columnFor(project, task.status)?.role !== "review") return over("superseded");
  if (!canServe(await ownerReachableProjectIds(db, worker), String(project._id))) return over("superseded");
  if (!projectRunsWorkers(project.worker)) return { state: "wait" };
  const run = await db.AgentRun.findOne({ task: taskId, runId, worker: worker._id }, "pullRequests").lean();
  if (!run?.pullRequests?.some((delivered) => delivered.url === url && delivered.commit === head)) return over("superseded");
  const agent = task.agent && (await db.Agent.findById(task.agent, "followUp").lean());
  if (!agent?.followUp) return over("switched-off");
  if (whyNoFollowUp(project, !!project.githubToken) || !prUrlNamesProjectRepo(url, project)) return over("unsupported");

  const rounds = roundsOf(task.sentBack, url);
  if (rounds.some(({ round }) => round!.head === head)) return over("told");

  const linked = task.linkedPRs?.find((each) => each.url === url);
  const link = linked ?? ({ url, provider: "github" } as ILinkedPR);
  const now = await rereadPullRequest(db, project as unknown as SyncableProject, link).catch((error) => {
    if (isLasting(error)) return "no access" as const;
    if (error instanceof GitHubRefused || error instanceof GitHubRateLimited) return "refused" as const;
    throw error;
  });
  if (now === "refused") return { state: "wait" };
  if (now === "no access") return over("no-access");
  if (!now) return over("unsupported");
  if (linked && (now.state !== linked.state || (now.ci !== "unknown" && now.ci !== linked.ci))) await raiseBoardVersion(db, project._id);
  if (now.state !== "open") return over(now.state);
  if (now.headSha !== head) return over("another-head");

  const { owner, repo } = parseRepoString(repositoryIn(url)) ?? {};
  if (!now.reports && now.missingAccess?.length) return over("no-access");
  if (!owner || !repo || !now.reports) return { state: "wait" };
  const at = { owner, repo, token: decryptSecret(project.githubToken, db.organisation) };
  const counted = await countedChecks(at, head, now.reports, { pullRequest: now.number, repository: now.headRepository, branch: now.headBranch });
  if (counted === "forbidden") {
    if (now.ci === "success") return { state: "green" };
    return now.ci === "none" ? { state: "wait" } : over("no-access");
  }
  if (!counted || areUnfinished(counted)) return { state: "wait" };
  const { required, complete } = now.reports;
  const { ci } = reduceRequired(required, counted.runs, counted.status);
  if (ci === "success" && complete) return { state: "green" };
  if (ci !== "failure") return { state: "wait" };
  const failing = failedChecks(required, counted.runs, counted.status);

  const round = rounds.length + 1;
  if (start) {
    const failed = failing.filter((check) => start.includes(idOf(check)));
    if (failed.length === 0) return { state: "wait" };
    if (round > MAX_ROUNDS) return over("told");
    const kept = failed.slice(0, MAX_CHECKS).map(({ name, url, job }) => ({ name: name.slice(0, MAX_NAME_CHARS), url, job }));
    const put = await putBack(
      db,
      project,
      task,
      { reason: "ci", remarks: "", pullRequest: url, round: { number: round, head, failed: kept } },
      { actorId: String(worker.identity), whileAssignedTo: ownerId }
    );
    return put.ok ? { state: "started", round, of: MAX_ROUNDS } : over("superseded");
  }

  const base = now.baseBranch ?? "";
  const there = base ? await branchCi(at, base) : NO_BRANCH;
  const onBase = ({ name }: FailedOnCommit) => !!there?.failing.has(name);
  if (!there || failing.some((check) => check.blocks && !onBase(check) && there.mayReport(check.name))) return { state: "wait" };
  return {
    state: "red",
    base,
    failed: failing.map((check) => ({ ...check, onBase: onBase(check) })),
    round,
    of: MAX_ROUNDS,
  };
}

export const idOf = ({ name, job }: FailedCheck): string => (job ? `job:${job}` : `check:${name}`);
