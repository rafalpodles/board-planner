import type { PullRequestGone } from "./correction.js";
import { OutcomeKind } from "./telemetry.js";
import { scrub } from "./scrub.js";
import { GivenSkill } from "./skills.js";
import { RunState } from "./steps.js";
import { SentTaskContext } from "./task-context.js";
import { ClaimedTask, JudgedCheck } from "./types.js";

// The worker's own vocabulary is about what it did; the board's is about what came of it. Only
// gateRejected differs, and it differs because "refused" is the word a report groups by.
const OUTCOMES: Record<OutcomeKind, string> = {
  delivered: "delivered",
  merged: "merged",
  unchanged: "unchanged",
  gateRejected: "refused",
  blocked: "blocked",
  failed: "failed",
  requeued: "requeued",
  released: "released",
  machineFault: "machineFault",
  stopped: "stopped",
};

/**
 * The wire bound on what a finished run sends. Cut here as well as at the server, because the
 * server cuts after reading the body: a failed fetch puts the whole of git's stderr in the detail,
 * and this record goes to the outbox, which retries it.
 *
 * The same number as the route's `MAX_DETAIL`, held there by a contract test rather than by this
 * sentence, and since BP-620 the route cuts `refusedBy` at it too, so the symmetry is both fields'.
 */
const MAX_DETAIL_CHARS = 2000;

export interface RunRecord {
  taskId: string;
  /** What the board matches the record to this machine's run by, and keeps one record per. */
  runId: string;
  taskKey: string;
  agentId: string;
  agentName: string;
  outcome: string;
  refusedBy: string;
  detail: string;
  startedAt: string;
  finishedAt: string;
  costUsd: number;
  /** False when a model call of this run named no price, so `costUsd` is not all of it. */
  costReported?: boolean;
  /** Every pull request this run opened or moved, with the commit it pushed there, blank when that is not known. */
  pullRequests?: DeliveredPullRequest[];
  /** What this run pushed to the task's branch without opening a pull request for it: no delivery. Absent when not known. */
  pushedCommits?: PushedCommit[];
  /** The run had opened every pull request it meant to, and its merge step is what failed. */
  stoppedAtMerge?: boolean;
  /** How often this run sent a refused change back to the agent, and what those calls said they cost (BP-1273). */
  repairs?: number;
  repairCostUsd?: number;
  /** What the coding steps were told around the task; absent when none ran or the board sent nothing. */
  taskContext?: SentTaskContext;
  /** How many pictures of the task its steps were given; absent for none. */
  pictures?: number;
  /** The skills its steps were given, by name, source and version; absent when none ran, empty for none. */
  skills?: GivenSkill[];
  /** The pull request this run was to correct took no commits any more, so the next run starts from base (BP-1269). */
  pullRequestGone?: PullRequestGone;
}

export interface DeliveredPullRequest {
  url: string;
  commit: string;
  /** What the gates said of `commit`, and of no other. A gate with no result for it is absent. */
  checks: RunCheck[];
}

export interface PushedCommit {
  /** The board's id for the repository, of a run in several. */
  repositoryId?: string;
  commit: string;
  checks: RunCheck[];
}

export interface RunCheck {
  name: string;
  result: "passed" | "refused";
}

type Pushed = Pick<RunState, "pushedCommit" | "checks">;

function onPushedCommit({ pushedCommit, checks }: Pushed): JudgedCheck[] {
  return checks.filter((check) => check.commit === pushedCommit);
}

/** For the pull request's description, which says of a `files-changed` one why it is no pass. */
export function describedOnPushedCommit(state: Pushed): JudgedCheck[] {
  return onPushedCommit(state).filter((check) => check.result !== "refused");
}

function resultsOnPushedCommit(state: Pushed): RunCheck[] {
  return onPushedCommit(state).flatMap(({ name, result }) => (result === "files-changed" ? [] : [{ name, result }]));
}

type Reached = Pushed & Pick<RunState, "prUrl"> & { repositoryId?: string };

/** With a push whose result is not known, the commits are left out: a list would claim to be all of them. */
export function onTheRemote(states: Reached[]): Pick<RunRecord, "pullRequests" | "pushedCommits"> {
  const pullRequests = states
    .filter((state) => state.prUrl)
    .map((state) => ({ url: scrub(state.prUrl), commit: state.pushedCommit ?? "", checks: resultsOnPushedCommit(state) }));
  if (states.some((state) => state.pushedCommit === null)) return { pullRequests };
  const pushedCommits = states.flatMap((state) =>
    state.pushedCommit && !state.prUrl
      ? [{
          ...(state.repositoryId ? { repositoryId: state.repositoryId } : {}),
          commit: state.pushedCommit,
          checks: resultsOnPushedCommit(state),
        }]
      : [],
  );
  return { pullRequests, pushedCommits };
}

/** The same lists as the record's, for a comment that ends a run in several repositories. */
export function toldOfTheRemote(
  { pullRequests = [], pushedCommits }: ReturnType<typeof onTheRemote>,
  branch: string,
  labelOf: (repositoryId: string | undefined) => string,
): string {
  const at = (commit: string) => `at \`${commit.slice(0, 10)}\``;
  const pushed = [
    ...pullRequests.filter(({ commit }) => commit).map(({ url, commit }) => `${url} ${at(commit)}`),
    ...(pushedCommits ?? []).map(({ repositoryId, commit }) => `${labelOf(repositoryId)} ${at(commit)}`),
  ].join(", ");
  const unknown = pullRequests.filter(({ commit }) => !commit).map(({ url }) => url).join(", ");
  return [
    pushedCommits ? "" : `The worker could not confirm every push of this run, so \`${branch}\` may or may not have its work.`,
    pushed ? `An earlier step of this run pushed to \`${branch}\`: ${pushed}.` : "",
    pushedCommits && pushed ? "Nothing was pushed after that, in any repository." : "",
    pushedCommits && !pushed ? "Nothing was pushed, in any repository: a run that spans several delivers all of them or none." : "",
    unknown ? `At a commit the worker does not know: ${unknown}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * What a finished run leaves behind. Nothing did before: `execution.runId` lives on the task and
 * every exit clears it, so a run that ended was a run nobody could ask about afterwards.
 */
export function recordFor(
  task: ClaimedTask,
  kind: OutcomeKind,
  detail: string,
  startedAt: number,
  finishedAt: number,
  costUsd: number,
  /** The gate's own reason, for a rejection — see BP-289. Read back at the next claim so that
   * attempt does not start cold; `detail` used to be left blank here for exactly the field it now
   * fills. */
  reason?: string,
  facts: Pick<RunRecord, "costReported" | "pullRequests" | "pushedCommits" | "stoppedAtMerge" | "repairs" | "repairCostUsd" | "taskContext" | "pictures" | "skills" | "pullRequestGone"> = {}
): RunRecord {
  const refused = kind === "gateRejected";
  return {
    taskId: task.taskId,
    runId: task.runId,
    taskKey: task.taskKey,
    // By name as well as by id: an agent can be renamed or deleted, and what ran must not change
    // when it is.
    agentId: task.agent.agentId,
    agentName: task.agent.name,
    outcome: OUTCOMES[kind] ?? "failed",
    refusedBy: refused ? detail.slice(0, MAX_DETAIL_CHARS) : "",
    detail: refused ? (reason ?? "").slice(0, MAX_DETAIL_CHARS) : detail.slice(0, MAX_DETAIL_CHARS),
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    costUsd,
    ...facts,
  };
}
