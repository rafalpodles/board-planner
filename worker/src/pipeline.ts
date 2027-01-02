import { dirname } from "path";
import { CLAUDE_SIGNED_OUT } from "./agents/claude.js";
import { ApiClient, BoardColumnRole, COMMAND_GATES, StatusIds } from "./api.js";
import { noteMovedBase } from "./base-moved.js";
import { BaseTests, BaseTestsAnswer, buildBefore, entriesForBase, inFull } from "./base-tests.js";
import { createBudget } from "./budget.js";
import { commitAll, MissingIdentityError, TamperedCheckoutError } from "./commit.js";
import { WorkerConfig } from "./config.js";
import { Correction, foreignInstructions, goneBeforeTheRound, goneNow, InstructionsIn, keptWorkPastUse, prepareCorrection, PullRequestGone, whyNotCorrected } from "./correction.js";
import { GateFallbacks } from "./gates/from-entry.js";
import { refusedAtPush } from "./gates/protected-paths.js";
import { gateCommandsOf, gateConfigFault, usesOwnCommands } from "./gates/gate-commands.js";
import { unexpectedHistory } from "./provenance.js";
import { skillsForRun } from "./repository-skills.js";
import { createGivenSkills, notedOnce } from "./skills.js";
import { failedToMerge, leftOut, newestCommit, onlyHere, RunState, runStep, StepContext, StepOutcome } from "./steps.js";
import { askedInRepair, inOneLine } from "./repair.js";
import { createRepairLoop, GateRefused, LeftBehind, PUT_BACK, RepairLoop, RepairTree } from "./repair-loop.js";
import { besideRefusal, redOnBaseDetail } from "./red-on-base.js";
import { createRunCost } from "./run-cost.js";
import { onTheRemote, recordFor, RunRecord } from "./run-record.js";
import { StreamEvent } from "./stream.js";
import { branchFor, OpenDecisionInput, WORKER_BRANCH_SLUG } from "./decisions.js";
import { BranchTakenError, Delivery, isUndeliverable, KeptHereError, toGoOnFrom, UnansweredPushError } from "./delivery.js";
import { Runner } from "./exec.js";
import { Executor } from "./executor.js";
import { gitArgs, localGitEnv, requireGitPath } from "./git-safety.js";
import { HiddenFiles, hiddenFromGit, IgnoredFiles, ignoredFiles, PORCELAIN_STATUS } from "./hidden-files.js";
import { removeFromWorktree } from "./ignored-removal.js";
import { pinGit } from "./worktree-pin.js";
import { agentHash, KeptWork, KeptWorks, startedOver, workFor } from "./kept-work.js";
import { wasSentBack } from "./sent-back.js";
import { endedWith, endedWithoutText, isPlan, planIsApproved } from "./plan.js";
import { filesAfterAQuestion, goesOnAfterAnAnswer } from "./question.js";
import { MAX_BESIDE_CHARS, MAX_REASON_CHARS, Reporter, safeText } from "./reporter.js";
import { SHUTDOWN_SIGNAL } from "./commands.js";
import { StoppedByPerson } from "./run-stops.js";
import type { Pushed } from "./pushed-commits.js";
import { scrub } from "./scrub.js";
import { GivenPicture } from "./pictures.js";
import { SentTaskContext } from "./task-context.js";
import { NO_JOURNAL, RunJournal } from "./journal.js";
import { OutcomeKind, Phase, Telemetry } from "./telemetry.js";
import { hitUsageLimit } from "./usage-limit.js";
import {
  BaseAccess,
  BaseUnavailableError,
  KeptCommits,
  PoisonedCheckoutError,
  RemoteUnavailableError,
  StartUnavailableError,
  startOf,
  Workspace,
  Worktree,
} from "./workspace.js";
import {
  ClaimedTask,
  DiffStats,
  ExecutionResult,
  Gate,
  GateResult,
  JudgedCheck,
  SnapshotEntry,
} from "./types.js";

export interface PipelineDeps {
  config: WorkerConfig;
  api: ApiClient;
  boardColumns: (projectId: string) => Promise<BoardColumnRole[]>;
  createReporter: (api: ApiClient, statusIds: StatusIds) => Reporter;
  createDelivery: (runner: Runner, baseBranch?: string) => Delivery;
  workspace: Workspace;
  /** With `baseTests`, what tells a test that fails because of the change from one that failed before it. */
  base?: BaseAccess;
  baseTests?: BaseTests;
  /**
   * The full id of the commit to go on from instead of starting from base. Work kept for an answered
   * question comes before it. Whoever sets it answers for what comes after "start-unavailable", which is
   * what `runTask` returns when the commit cannot be used (BP-1293).
   */
  startFrom?: string;
  /** The branch the task took that commit from, where it names one: what is on it now, nobody took off (BP-1335). */
  startBranch?: string;
  /** Where a run that asks leaves its work, and where the run with the answer finds it. Absent, every run starts over. */
  keptWorks?: KeptWorks;
  /** The commits of this machine's own that a branch had as its newest. */
  madeHere?: (branch: string) => Pushed[];
  /** What failed in CI, for the prompts of a run that corrects it */
  failedCi?: (prUrl: string, round: NonNullable<NonNullable<ClaimedTask["sentBack"]>["round"]>) => Promise<string>;
  /** A delivered pull request whose CI this machine goes on watching */
  follow?: (delivered: { prUrl: string; head: string }) => void;
  executor: Executor;
  collectDiff: (
    runner: Runner,
    worktreePath: string,
    baseSha: string,
  ) => Promise<DiffStats>;
  // Injected like every other collaborator here, so a test can watch what a gate was given without
  // standing up the gate itself. wiring.ts supplies the real one.
  gateFor: (
    entry: SnapshotEntry,
    runner: Runner,
    timeoutMs: number,
    fallbacks: GateFallbacks,
  ) => Gate | null;
  runner: Runner;
  // Resolved once by preflight and threaded down beside the runner it is paired with — the same
  // absolute path every call site here uses instead of resolving "git" by name on PATH (BP-641).
  gitPath: string;
  // Fire and forget, onto the outbox: a record that fails to post must not turn a delivered run
  // into a failed one, and must not be lost to the redeploy a merge triggers either.
  recordRun: (projectId: string, record: RunRecord) => void;
  signal?: AbortSignal;
  /** Worker-side stderr for faults an operator has to see without opening the board. */
  logError?: (message: string) => void;
  /**
   * Offer a refused change to a person, instead of leaving it to sit in a worktree on this
   * machine. Supplied only where a decision can actually be answered; a pipeline without it
   * behaves exactly as it did before there was anything to answer.
   */
  openDecision?: (input: Omit<OpenDecisionInput, "baseBranch">) => Promise<void>;
  /**
   * Stop offering this project until an operator has been. Called when the checkout itself is the
   * problem, so that refusing a run does not simply hand the same clone to the next one (BP-504).
   *
   * Required, not optional: an assembly that forgot it would refuse, back off, claim, and refuse
   * again for ever — the exact loop the quarantine exists to end — and would do it without
   * anything failing to compile.
   */
  /**
   * Stops this machine claiming for every project bound to that checkout. `reason` completes "its
   * git config …" and `repair` is the sentence that follows it, because what to do about a planted
   * key and about a config that names no identity are different instructions (BP-516).
   */
  quarantineProject: (projectId: string, reason: string, repair?: string) => void;
  /** Injected only so a test can move the run's clock; the run itself reads the wall clock. */
  now?: () => number;
  // Where the run says what it is doing. Left out entirely, the run behaves exactly as it did
  // before there was anything to say it to.
  telemetry?: Pick<Telemetry, "emit" | "emitEvent">;
  journal?: RunJournal;
}

/**
 * Whether the tests a gate just refused were red before the run changed anything. Null where the
 * question does not arise: the gate is not the tests, or the suite did not run to its end.
 */
export async function askOfBase(
  deps: Pick<PipelineDeps, "baseTests" | "gateFor" | "config" | "signal" | "logError">,
  run: {
    task: ClaimedTask;
    position: number;
    verdict: GateResult;
    base: BaseAccess | undefined;
    baseSha: string;
    runner: Runner;
    fallbacks: GateFallbacks;
    budget: ReturnType<typeof createBudget>;
  },
): Promise<BaseTestsAnswer | null> {
  if (!deps.baseTests || !run.base || !run.verdict.suite) return null;
  const answer = await deps.baseTests.ask({
    task: run.task,
    base: run.base,
    baseSha: run.baseSha,
    failure: run.verdict.suite,
    commands: gateCommandsOf(deps.config),
    entries: entriesForBase(run.task.agent.sequence, run.position),
    gateFor: (entry, timeoutMs) => deps.gateFor(entry, run.runner, timeoutMs, run.fallbacks),
    timeoutFor: () => (run.budget.remaining() < MIN_ENTRY_MS ? 0 : run.budget.forEntry(gateCapFor(deps.config))),
    signal: deps.signal,
  });
  if (answer.kind === "undecided") deps.logError?.(`${run.task.taskKey}: ${scrub(inFull(answer))}`);
  return answer;
}

// Named for what it bounds. run-record.ts has a cap of its own, ten times this, for the wire
// rather than for a banner, and a contract test matches that one by name.
const MAX_NOTIFICATION_CHARS = 200;
// A failed push or a git status can print a page, and where the work is stands after it in the comment
const MAX_PRINTED_FAULT_CHARS = 600;

/**
 * The cut that keeps both ends of a detail too long for a notification.
 *
 * Head-only was the obvious thing and it was wrong twice in one review. These sentences are built
 * context-first — "the review gate could not run: ", "could not resolve base branch main: " — and
 * what actually broke is last, so a plain `slice` keeps the part every one of them shares and drops
 * the only part that differs. Over https git echoes the remote a second time inside its own stderr,
 * which doubles the cost of the URL. Measured on the base-branch path against the stderr
 * `fatal: unable to access '<url>/': Could not resolve host: github.com`, the repository-name
 * length at which a head-only cut loses the cause entirely: 14 characters behind a one-character
 * organisation, 11 behind `acme`, 4 behind `rafalpodles`, 1 behind a 24-character one. The input
 * is named because the quantity depends on it — a reviewer measuring against a stderr ten
 * characters longer got 24 / 21 / 14 / 1, and a measurement without its input is a recollection
 * with digits. Either way it is load-bearing at ordinary repository names rather than at unusual
 * ones. (An earlier version of this comment said "about 25", and a commit message said 26 for a
 * different quantity; neither reproduced.)
 *
 * Tail-only would be the mirror mistake: `UNCONFINED_REASON` deliberately puts the way out first
 * (sandbox.ts), because whatever is at the end is what an operator never reads. It is 204
 * characters bare and 235 wrapped by the gate path, so it is genuinely over the cap, and tail-only
 * would eat the word `set` along with the gate's name.
 *
 * The ellipsis is the cut, so nothing reads as a complete sentence it is not, and the head backs up
 * to a space: cut mid-URL it reads as a real, shorter remote, which is the one way this can mislead
 * rather than merely shorten. Only as far as most of the way, though — a long unbroken token after
 * a short prefix would otherwise back up to a five-character head and throw away ninety-five
 * characters of a budget this whole function exists to spend well.
 *
 * Neither seam is safe to split a token at, and the backup does not change that: it runs only when
 * the first half holds a space past 60% of the head, so both a space-free detail — `delivered`
 * carries a bare URL — and one whose only early space is git's own `fatal: ` take a raw cut at the
 * halfway mark. The threshold widened that branch, which is the price of not spending five
 * characters of the budget. That is why `scrub` runs before this and not after: a credential
 * straddling either seam survives in halves that match no pattern.
 *
 * The one exception to the threshold is a token carrying `://`, which is backed up to whatever it
 * costs. That is the shape the misleading-remote argument above is entirely about, and the
 * threshold is a budget rule rather than a truth one — so where the two disagree the budget gives
 * way. Reached by an ordinary base-branch failure since BP-619 stopped restating the branch in
 * front of the remote: the shorter sentence moved the cut from after the URL to inside it.
 *
 * Both seams also avoid splitting a surrogate pair, which a lone half of renders as a replacement
 * character.
 *
 * `scrub` still runs before this, so no secret is straddled — a redaction cannot be reassembled
 * from the two halves. What is new is that the last hundred characters leave the worker at all,
 * where head-only dropped them, so scrub's coverage is now load-bearing over text that never
 * reached Notification Center before.
 */
export function fitDetail(text: string, limit = MAX_NOTIFICATION_CHARS): string {
  if (text.length <= limit) return text;
  const room = Math.ceil((limit - 1) / 2);
  const head = text.slice(0, room);
  const space = head.lastIndexOf(" ");
  const cuttingAnAddress = head.slice(space + 1).includes("://");
  const kept = space > 0 && (space > room * 0.6 || cuttingAnAddress) ? head.slice(0, space) : head;
  const tail = text.slice(text.length - (limit - 1 - room));
  return `${withoutHalfAPair(kept)}…${withoutLeadingHalfAPair(tail)}`;
}

/** A reason as long as an agent made it, and after it, whole, where the run's work is. */
export function above(reason: string, whereWorkIs: string): string {
  if (!whereWorkIs) return reason;
  return `${fitDetail(scrub(reason), Math.max(MAX_PRINTED_FAULT_CHARS, MAX_REASON_CHARS - whereWorkIs.length))}${whereWorkIs}`;
}

/** A high surrogate at the end is the first half of a character whose second half was cut off. */
function withoutHalfAPair(text: string): string {
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
}

function withoutLeadingHalfAPair(text: string): string {
  const first = text.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? text.slice(1) : text;
}
const GIT_TIMEOUT_MS = 60_000;
const ROLES = ["approved", "review", "done"] as const;

export async function resolveStatusIds(
  api: Pick<ApiClient, "statusIds">,
  boardColumns: (projectId: string) => Promise<BoardColumnRole[]>,
  projectId: string,
): Promise<StatusIds> {
  const [statusIds, columns] = await Promise.all([
    api.statusIds(projectId),
    boardColumns(projectId),
  ]);
  // Existence was the whole check, and it is not enough. The two reads above are separate round
  // trips, so a board edited between them can answer `review -> "in_review"` for a column that is
  // now an active one — and the run would deliver a refused change into a column the execution
  // lease still sweeps, taking away the worktree a person is being asked about (BP-381). What a
  // role means is the thing automation keys on, so the role is what has to still be true.
  const byId = new Map(columns.map((column) => [column.id, column.role]));
  const unroutable = ROLES.filter((role) => byId.get(statusIds[role]) !== role);
  if (unroutable.length === 0) return statusIds;

  // Three repairs, not one: a role no column carries at all, an id the board no longer has, and an
  // id it still has under a different meaning. Naming which one saves a person reading the columns.
  const detail = unroutable
    .map((role) => {
      if (!statusIds[role]) return `${role} (no column carries that role)`;
      const carries = byId.get(statusIds[role]);
      return carries === undefined
        ? `${role} -> "${statusIds[role]}"`
        : `${role} -> "${statusIds[role]}" (that column is ${carries} now)`;
    })
    .join(", ");
  throw new Error(
    `the board has no column for ${detail}, so a run could not be routed out of it`,
  );
}

// A gate is bounded by the cap buildGates always applied — it bounds one npm install however large
// the run ceiling is. A model step is bounded by taskTimeoutMs, which is what bounded it before the
// sequence existed and what the project's "Timeout for one step" setting still means. Folding both
// into the gate cap silently cut every step from thirty minutes to ten.
export const GATE_CAP_MS = 600_000;

// A project's own commands start with an empty home every run, so a slow toolchain never warms up and
// ten minutes could never pass. The project's own step timeout is the knob that says otherwise.
export function gateCapFor(config: WorkerConfig): number {
  return usesOwnCommands(gateCommandsOf(config)) ? Math.max(GATE_CAP_MS, config.taskTimeoutMs) : GATE_CAP_MS;
}

// Below this there is no point starting anything: whatever it is would fail on the clock and be
// reported as its own verdict rather than as the ceiling.
export const MIN_ENTRY_MS = 30_000;

export const EMPTY_RESULT: ExecutionResult = {
  status: "completed",
  summary: "",
  filesChanged: [],
  testsAdded: [],
  blockedReason: "",
};

// The delivery steps keep the phase names the board and the menubar already know; only a model step
// names its own block, because that is the one an operator cannot otherwise see the shape of.
const DELIVERY_PHASES: Record<string, Phase> = {
  push: "push",
  "pull-request": "pr",
  merge: "merge",
};

export function phaseFor(entry: SnapshotEntry): Phase {
  if (entry.kind === "gate") return `gates:${entry.key}`;
  return DELIVERY_PHASES[entry.key] ?? `step:${entry.key}`;
}

export function asksAModel(sequence: readonly SnapshotEntry[]): boolean {
  return sequence.some((entry) => entry.kind === "step" && !entry.deterministic);
}

// Committed but unpushed work is invisible from the board, so an exit that leaves some has to say
// where it is — the branch ref alone does not survive the next attempt's `git worktree add -B`.
function unpushedWork(state: RunState, worktreePath: string, continuedUnpushed = false): string {
  if (!continuedUnpushed && (!state.committed || state.pushed)) return "";
  return `\n\nAn earlier step had already committed. That work is not pushed; the worktree is kept at \`${worktreePath}\` on the worker host.`;
}

// A stop between the push and the merge leaves work on the remote, and the release comment is the
// only place that says so.
export function whatLanded(state: RunState, branch: string): string {
  if (state.merged) return "";
  if (state.overtaken)
    return `: an earlier step pushed to \`${branch}\`, which somebody has changed since${state.prUrl && `, and ${state.prUrl} is open`}`;
  if (state.mergeQueued)
    return `: \`${branch}\` is pushed and ${state.prUrl} is open with auto-merge armed`;
  if (state.prUrl)
    return `: \`${branch}\` is pushed and ${state.prUrl} is open, but it was not merged`;
  if (state.pushed)
    return `: \`${branch}\` is pushed, but no pull request was opened for it`;
  return "";
}

function pushedBefore({ pushedCommit, prUrl, overtaken }: RunState, branch: string): string {
  if (!pushedCommit) return "";
  if (overtaken) return `An earlier step pushed \`${pushedCommit.slice(0, 10)}\` to \`${branch}\`, which somebody has changed since.`;
  const carried = prUrl ? `, which ${prUrl} now carries` : "";
  return `\`${branch}\` was pushed by an earlier step, and nothing since. The commit pushed is \`${pushedCommit.slice(0, 10)}\`${carried}.`;
}

const pushedSoFar = (state: RunState, branch: string): string => pushedBefore(state, branch) || "Nothing was pushed.";

// What this run wrote is in the tree and nowhere else, so the comment that ends the run says where
// it is. Kept until the next attempt rebuilds the worktree — a window for a person, not durability.
function tamperedEvidence(state: RunState, branch: string, path: string): string {
  return `\n\n${pushedSoFar(state, branch)} The worktree is kept at \`${path}\` on the worker host as the check found it, until the next attempt on this task, or a restart of the worker, discards it.`;
}

export const REFUSED_THE_SAME_WAY =
  "A previous attempt at this task was already rejected for this same reason, which was in this attempt's brief; it made no difference:";

export function keptWorktree(path: string): string {
  return `\n\nThe worktree is kept at \`${path}\` on the worker host, with what this run wrote, until the next attempt on this task rebuilds it.`;
}

/** What the tree holds that its commit does not, or why git could not say. Null when they match. */
async function differsFromCommit(
  runner: Runner,
  gitPath: string,
  worktreePath: string,
  alsoConfig: string[] = [],
): Promise<string | null> {
  const result = await runner.run(requireGitPath(gitPath), gitArgs(PORCELAIN_STATUS, alsoConfig), {
    cwd: worktreePath,
    timeoutMs: GIT_TIMEOUT_MS,
    env: localGitEnv(),
  });
  if (result.timedOut)
    return `\`git status\` timed out after ${GIT_TIMEOUT_MS}ms`;
  if (result.code !== 0)
    return `\`git status\` failed: ${result.stderr || result.stdout}`;
  return result.stdout.trim() || null;
}

/**
 * What a pass of this gate is worth to the commit. Build and test-run execute the files in the tree,
 * which an earlier gate may have rewritten; every other gate reads the commit itself.
 */
export async function passOver(
  runner: Runner,
  gitPath: string,
  entry: SnapshotEntry,
  worktreePath: string,
  log: (message: string) => void,
): Promise<"passed" | "files-changed"> {
  if (!COMMAND_GATES.includes(entry.gateKind ?? "")) return "passed";
  // Here alone: a commit leaves out the modes a checkout ignores, so after an edit step they are no fault
  const changed = await differsFromCommit(runner, gitPath, worktreePath, ["core.fileMode=true"]);
  if (!changed) return "passed";
  log(`the ${entry.name} gate runs on files that could not be shown to be the commit's, so a pass is not recorded for it: ${changed.slice(0, 500)}`);
  return "files-changed";
}

export async function unfinishedWork(
  runner: Runner,
  gitPath: string,
  worktreePath: string,
  baseSha: string,
  ignoredByGates?: IgnoredFiles,
): Promise<string | null> {
  return (
    (await differsFromCommit(runner, gitPath, worktreePath)) ||
    (await hiddenFromGit(runner, gitPath, worktreePath, baseSha, undefined, ignoredByGates))?.detail ||
    null
  );
}

const fallbacksOf = (config: WorkerConfig): GateFallbacks => ({
  maxDiffLines: config.maxDiffLines,
  maxDiffFiles: config.maxDiffFiles,
  reviewModel: config.reviewModel ?? "",
});

const writes = (entry: SnapshotEntry): boolean => entry.kind === "step" && entry.capability === "edit" && !entry.deterministic;

// In a pull request that can hold a person's commits too, under an account that can be theirs
const COMMITTED_BY_THE_WORKER = "Written by an agent and committed by its Board Planner worker.";

const nothingToPush = (why = ""): string => `The run changed nothing, so there was nothing to push${why && `: ${why}`}.`;

type InspectionPush = { kind: "pushed" } | { kind: "nothing"; why?: string } | { kind: "failed"; reason: string; unanswered?: boolean; undeliverable?: boolean } | { kind: "taken"; error: BranchTakenError; undeliverable: boolean };

// The gate-rejected branch is still delivered for a human to see, so it gets the same provenance
// check the push step does — a gate can reject on a diff that is not what actually reaches the
// remote otherwise (BP-382).
async function pushForInspection(
  runner: Runner,
  gitPath: string,
  state: RunState,
  delivery: Delivery,
  worktree: Worktree,
  branch: string,
): Promise<InspectionPush> {
  const expected = state.commits;
  const tampered = await worktree.tampering();
  if (tampered) return { kind: "failed", reason: `refusing to push: the checkout now has ${tampered}` };
  const wrong = await unexpectedHistory(
    runner,
    gitPath,
    worktree.path,
    startOf(worktree),
    expected,
    worktree.continuedFrom !== null,
  );
  if (wrong) return { kind: "failed", reason: `refusing to push: ${wrong}` };
  const commit = newestCommit(expected, worktree);
  if (!commit) return { kind: "nothing" };
  try {
    const left = await leftOut(delivery, worktree, branch, state);
    if (left) return { kind: "nothing", why: left.why };
    await delivery.push(worktree.path, branch, commit, worktree.baseSha);
    return { kind: "pushed" };
  } catch (error) {
    const undeliverable = isUndeliverable(error);
    return error instanceof BranchTakenError ? { kind: "taken", error, undeliverable } : { kind: "failed", reason: String(error), unanswered: error instanceof UnansweredPushError, undeliverable };
  }
}

/**
 * From where what no agent may push is judged, settled at the push and not when the run began: the
 * earlier commits are left out only while the branch the push goes to holds them (BP-1293).
 */
export async function pushJudgedFrom(
  delivery: Pick<Delivery, "onRemote">,
  worktree: Pick<Worktree, "path" | "baseSha" | "pushJudgedFrom">,
  branch: string,
): Promise<string> {
  const { path, baseSha, pushJudgedFrom: from } = worktree;
  if (from === baseSha) return baseSha;
  const held = await delivery.onRemote(path, branch, from).catch(() => false);
  return held ? from : baseSha;
}

/** Short enough that what a comment says after it, such as where the work is, is not cut off. */
export function shortFault(fault: string, sharedBy = 1): string {
  return fitDetail(scrub(fault), Math.floor(MAX_PRINTED_FAULT_CHARS / sharedBy));
}

/** What a stopped run says of its pull request, which a merge that was under way may have touched. */
export function pullRequestAtStop(urls: string[], mergeFault: string): string {
  if (urls.length === 0) return "";
  const merge = mergeFault ? ` A merge was already under way and failed: ${shortFault(mergeFault)}.` : "";
  return `${merge} ${urls.length > 1 ? "Its pull requests" : "Its pull request"}: ${urls.join(", ")}.`;
}

export function mergeFaultOf(entry: SnapshotEntry, outcome: StepOutcome): string {
  return outcome.kind === "error" && failedToMerge(entry, outcome) ? outcome.message : "";
}

export function noCommitAtStop(continued: boolean): string {
  return `Nothing had been committed. ${WRITTEN_IS_GONE}${continued ? " The commits it continued from are untouched." : ""}`;
}

/** What a stop says while the worktrees are still being made, with no delivery yet that could push what the run was to continue from. */
export async function noWorktreeAtStop(
  taskKey: string,
  repositories: { label: string; workspace: Pick<Workspace, "keepStart">; startFrom?: string }[],
): Promise<string> {
  const notFound: string[] = [];
  const notAsked: string[] = [];
  for (const { label, workspace, startFrom } of repositories) {
    const kept = startFrom ? await workspace.keepStart(taskKey, startFrom).catch(() => null) : null;
    if (kept) (kept.remoteAnswered ? notFound : notAsked).push(`${label}\`${kept.branch}\``);
  }
  const here = "kept in the clone on this worker's machine";
  return [
    noCommitAtStop(repositories.some(({ startFrom }) => startFrom !== undefined)),
    notFound.length > 0 ? `What it found on no branch of the remote is ${here}: ${notFound.join(", ")}.` : "",
    notAsked.length > 0 ? `The remote could not be asked whether it has them, so they are ${here}: ${notAsked.join(", ")}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** A run that continued from commits nobody had pushed, pushed them, and had added none of its own. */
export function onlyEarlierAtStop(where: string, standing: string, kept: string): string {
  return `It had committed nothing of its own. An earlier step pushed the commits it continued from to ${where}.${standing}${kept || ` ${WRITTEN_IS_GONE}`}`;
}
const WRITTEN_IS_GONE = "Anything the step under way had written is gone.";

export async function quietly(work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch {
    return;
  }
}

export interface AtStop {
  /** Of a run that has pushed: its record is the only thing that names the commit. */
  settle?: (outcome: OutcomeKind, detail?: string) => void;
  /** A person ended this run from its task, and not the machine. */
  onStop?: (by: string) => Promise<void>;
}

// An operator's stop is not the task's failure — released refunds the attempt, where requeued
// would charge it and eventually park the task in review as "gave up". Checked on both sides of
// every phase that spawns: a killed child settles as an ordinary non-zero exit, indistinguishable
// from a real build failure by the time the verdict is read.
export async function releaseIfAborted(
  deps: Pick<PipelineDeps, "signal" | "telemetry">,
  reporter: Reporter,
  task: ClaimedTask,
  detail = "",
  { settle, onStop }: AtStop = {},
): Promise<boolean> {
  if (!deps.signal?.aborted) return false;
  if (onStop && deps.signal.reason instanceof StoppedByPerson) {
    await onStop(deps.signal.reason.by);
    return true;
  }
  // A signal-driven shutdown charges the attempt; an operator's explicit stop does not. See
  // SHUTDOWN_SIGNAL for why the distinction matters.
  const stoppedByProcessSignal = deps.signal.reason === SHUTDOWN_SIGNAL;
  const report = stoppedByProcessSignal ? reporter.requeued : reporter.released;
  const outcome = stoppedByProcessSignal ? "requeued" : "released";
  if (settle) settle(outcome, "the run was stopped");
  else deps.telemetry?.emit({ outcome, taskKey: task.taskKey, detail: "the run was stopped" });
  await report(task, `the run was stopped${detail}`);
  return true;
}

/**
 * "machine-fault" means the run failed for a reason that has nothing to do with the task and will
 * repeat on the next one — the loop stops claiming for a cycle rather than feeding it the queue.
 *
 * Every path that returns it settles `machineFault`, which is what the board records too, but for a
 * repair this machine could not run or check: that one is recorded as the refusal it was to answer
 * (BP-1273). Elsewhere the task is still handed back with `reporter.released`, attempt refunded — what
 * changed in BP-609 is only what the run is recorded as, because a plain `released` reads the same as a
 * usage limit and it is the machine, not the task, that an operator has to be told about.
 *
 * "settings-fault" ends the pass the same way for a project's own commands that cannot run here, and the
 * task goes to review rather than back to the queue: nothing on this machine changes until a person
 * edits them, so a task handed back would be claimed again on every poll. Its attempt is refunded, and
 * the agent is held from later claims (settings-hold.ts).
 *
 * "start-unavailable" is about the one task: the commit it was to continue from cannot be used. Nothing
 * ran and its attempt is refunded, and the loop goes on claiming.
 */
export type RunDisposition = void | "machine-fault" | "settings-fault" | "session-fault" | "start-unavailable";

/**
 * "session-fault" is a machine fault that says which one: a run found claude with no login. The loop
 * treats the two alike, and the wiring goes on to hold claims, because this one repeats on every task
 * until somebody signs in.
 */
export function faultOf(message: string): "machine-fault" | "session-fault" {
  return message === CLAUDE_SIGNED_OUT ? "session-fault" : "machine-fault";
}

/** What the board is told when a run moves a branch that held commits nobody had pushed (BP-1300). */
export function keptNote(kept: KeptCommits): string {
  const some = kept.commits === 1 ? "a commit" : `${kept.commits} commits`;
  const remote = kept.remoteAnswered ? "found on no branch of the remote" : "could not look for on the remote, which did not answer";
  return `\`${kept.from}\` in the clone on this worker's machine held ${some} that the worker has no record of making and ${remote}. This run uses that branch name, so the work is kept there on \`${kept.branch}\`. ${toGoOnFrom(kept.from)}. Delete the kept branch once nobody needs it.`;
}

/**
 * What a run owes the board and the machine when it could not make its worktree. Shared by the run in
 * one repository and the run in several, so the two refuse a poisoned checkout, a missing identity and
 * an unreachable base in exactly the same words and with the same settlement.
 *
 * `quarantine` is told which checkout is the problem by whoever built it: a run in several
 * repositories knows which of them the error came from, and the project is stopped on that checkout.
 */
export interface WorktreeFailureContext {
  task: ClaimedTask;
  reporter: Reporter;
  settle: (outcome: OutcomeKind, detail?: string, reason?: string) => void;
  /** Destroys whatever worktrees this run had made, the failed one included. */
  destroy: () => Promise<void>;
  quarantine: (reason: string, repair?: string) => void;
  logError?: (message: string) => void;
}

export async function refuseWorktree(
  error: unknown,
  ctx: WorktreeFailureContext,
): Promise<RunDisposition> {
  const { task } = ctx;
  await ctx.destroy();
  // The checkout carries a key git runs on checkout, so it was refused before it ran. The task
  // did nothing — refunded, exactly as a transport fault is — and the loop is told to stop
  // claiming, because every other task on this machine meets the same key. The project is
  // quarantined on top of that: without it, refusing is only the old requeue with the charge
  // taken off, and something hands the same clone to the next run (BP-504).
  if (error instanceof PoisonedCheckoutError) {
    ctx.logError?.(`${task.taskKey}: ${String(error)}`);
    // Only a key somebody planted quarantines the project. `unreadable` is git declining to
    // answer — a checkout being re-cloned, a machine under load, a 60-second timeout — and
    // latching a project off until the process restarts on the strength of one bad answer would
    // turn an ordinary transient into an outage nothing on the machine can lift. The run is
    // refused either way, and a transient one is refused again next time if it persists.
    if (error.kind === "planted") {
      ctx.quarantine(`carries ${error.finding}`);
    }
    // Said separately for each kind. The detail is what the AgentRun record keeps and what the
    // menubar's notification shows, and it outlives the run — so it must not claim a key was
    // found when the finding was that nothing could be read.
    ctx.settle(
      "machineFault",
      error.kind === "planted"
        ? "the checkout's git config carries an executable key"
        : "the checkout's git config could not be read"
    );
    await ctx.reporter.released(task, String(error));
    return "machine-fault";
  }
  // Two settlements, because the fault is one of two things and they are owed opposite answers —
  // the same split, and for the same reason, as BaseUnavailableError's `kind` below.
  if (error instanceof MissingIdentityError) {
    ctx.logError?.(`${task.taskKey}: ${String(error)}`);
    // The checkout's own config leaves no identity — a `user.name = ""` in the shared
    // `.git/config` does it, well-formed and carrying no program, so no scan refuses it. Handled
    // exactly as a poisoned checkout is, and for the same reason: the fault is in a file shared
    // by every project bound to that path, and it repeats until a human edits it. The first
    // version of this charged the attempt and returned, which let the loop claim task after task
    // at spawn speed and charge each one — emptying the approved column of every project on that
    // checkout into escalation, where round two's undistinguished behaviour had cost one idled
    // pass (BP-516 review).
    if (error.kind === "checkout") {
      ctx.quarantine(
        "leaves no identity to commit as",
        "Set user.name and user.email there, or remove the empty ones",
      );
      ctx.settle("machineFault", "this checkout's git config leaves no identity to commit as");
      await ctx.reporter.released(task, String(error));
      return "machine-fault";
    }
    // Nothing on this machine will change while the worker runs, and every task it claims meets
    // the same wall — so the attempt comes back and the loop stops claiming for the rest of the
    // pass, the way an unreachable remote does below. git's own answer travels with it, which is
    // where the two commands to run are.
    ctx.settle("machineFault", "this machine has no git identity to commit as");
    await ctx.reporter.released(task, String(error));
    return "machine-fault";
  }
  // Not returned to the queue: the next claim would name the same commit and get the same answer
  if (error instanceof StartUnavailableError) {
    ctx.settle("failed", error.message);
    await ctx.reporter.startUnavailable(task, error.message);
    return "start-unavailable";
  }
  if (error instanceof RemoteUnavailableError) {
    ctx.logError?.(`${task.taskKey}: ${error.message}`);
    ctx.settle("machineFault", error.message);
    await ctx.reporter.released(task, error.message);
    return "machine-fault";
  }
  if (error instanceof BaseUnavailableError) {
    ctx.logError?.(`${task.taskKey}: ${String(error)}`);
    // The remote answered and this repository has no such base branch — a default branch of
    // master against a policy default of main, a branch renamed away, an empty repository.
    // Nothing on this machine will change that, and no other project on it is affected, so the
    // attempt is spent and the task escalates to whoever can fix the setting.
    if (error.kind === "configuration") {
      ctx.settle(
        "requeued",
        "the base branch is not configured for this repository",
      );
      await ctx.reporter.requeued(task, String(error));
      return;
    }
    // A transport failure is this machine's, not the task's, and it will fail identically for the
    // next task and the one after it. Charging the attempt would walk the whole approved queue
    // into the escalation column over one unreachable remote — and nothing ever resets
    // execution.attempts, so a human moving those tasks back gets cards no worker will look at
    // again. Released with the attempt refunded, and the loop is told to stop claiming.
    // With the error, not without it: the detail is the only durable account of the fault — the
    // card's comment is not reachable from the run history, and the menubar keeps no reason at
    // all once its notification is gone. A fixed sentence cannot tell a DNS outage from a
    // revoked token.
    //
    // Unprefixed: the error already names the branch, the remote and git's own answer, so it
    // needs no sentence of ours in front of it. The class names go because they are noise in a
    // two-hundred-character notification — one `BaseUnavailableError: ` since workspace.ts
    // stopped wrapping one in another (BP-619), and `String(error)` on anything that reached
    // there by another route can still carry its own. Readability, not fitting: what makes the
    // cause survive the cut is fitDetail, and this pattern naming no class in particular is what
    // keeps a rename from quietly undoing it. `\w+`, not `\w*`, which matched empty and ate a
    // bare "Error: " out of git's own output too.
    ctx.settle("machineFault", String(error).replace(/\w+Error: /g, ""));
    await ctx.reporter.released(task, String(error));
    return "machine-fault";
  }
  ctx.settle("requeued", "could not create a worktree");
  await ctx.reporter.requeued(
    task,
    `could not create a worktree: ${String(error)}`,
  );
  return;

}

/**
 * What a gate must not run over: a checkout that was tampered with, a nested repository, or files git
 * hides. Ignored files a step wrote are removed first when that can be done safely, and the board is
 * told; anything else comes back as the refusal, naming what it is and what is left in the tree.
 * Shared by the run in one repository and the run in several.
 */
export interface GateRefusal {
  tampered: boolean;
  over: string;
  left: string;
  detail: string;
}

export async function vetBeforeGate(
  runner: Runner,
  gitPath: string,
  worktree: Worktree,
  ignoredBeforeSteps: Awaited<ReturnType<typeof ignoredFiles>>,
  gateName: string,
  noted: (note: string) => Promise<void>,
  ignoredByGates?: IgnoredFiles,
): Promise<GateRefusal | null> {
  const tampered = await worktree.tampering();
  let hidden: HiddenFiles | { kind: "tampered"; detail: string } | null = tampered
    ? { kind: "tampered" as const, detail: `the checkout now has ${tampered}` }
    : await hiddenFromGit(runner, gitPath, worktree.path, worktree.baseSha, ignoredBeforeSteps, ignoredByGates);
  if (hidden?.kind === "written") {
    const removal = removeFromWorktree(worktree.path, hidden.paths);
    if (removal.refused.length > 0) {
      hidden = {
        kind: "unreviewed",
        detail: `${hidden.detail}; and not every one could be removed safely: ${removal.refused.slice(0, 5).join(", ")}${
          removal.removed.length > 0 ? `. Already removed: ${removal.removed.slice(0, 5).join(", ")}${removal.removed.length > 5 ? `, and ${removal.removed.length - 5} more` : ""}` : ""
        }`,
      };
    } else {
      const count = removal.removed.length;
      await noted(
        `Before the **${gateName}** gate the worker removed ${count} ignored ${count === 1 ? "entry" : "entries"} a step wrote, since no commit, diff or reviewer sees them and the gate could still run them: ${hidden.named}`,
      );
      hidden = null;
    }
  }
  if (!hidden) return null;
  const found =
    hidden.kind === "tampered"
      ? { over: "a tampered checkout", left: "what the agent changed" }
      : hidden.kind === "nested"
        ? { over: "a nested git repository", left: "the nested repository" }
        : hidden.kind === "unreviewed"
          ? { over: "ignored files a step wrote", left: "those files" }
          : { over: "files git hides", left: "the hidden files" };
  return { ...found, tampered: hidden.kind === "tampered", detail: hidden.detail };
}

/** Somebody pushed to the pull request before this run had written anything, so it begins again from there. */
const FROM_THE_NEW_HEAD = "from-the-new-head";

export async function runTask(deps: PipelineDeps, task: ClaimedTask): Promise<RunDisposition> {
  const begun = { startedAt: (deps.now ?? Date.now)(), cost: createRunCost() };
  const ended = await runOnce(deps, task, begun, true);
  if (ended !== FROM_THE_NEW_HEAD) return ended;
  return (await runOnce(deps, task, begun, false)) as RunDisposition;
}

async function runOnce(
  deps: PipelineDeps,
  task: ClaimedTask,
  { startedAt, cost }: { startedAt: number; cost: ReturnType<typeof createRunCost> },
  mayBeginAgain: boolean,
): Promise<RunDisposition | typeof FROM_THE_NEW_HEAD> {
  const { config, workspace, executor, telemetry, journal = NO_JOURNAL } = deps;
  const now = deps.now ?? Date.now;
  const ownBranch = branchFor(task.taskKey);
  let branch = ownBranch;

  // Coarse on purpose: a phase names the stage a run is in, and every stage below either finishes
  // or ends the run, so the last one emitted is always where the run actually is.
  const enter = (phase: Phase): void =>
    telemetry?.emit({ phase, taskKey: task.taskKey });

  // Emitted before the matching reporter call, so a reporter that throws cannot swallow the
  // operator's only local sign that the run ended. Detail takes the same redaction as board-bound
  // text: it reaches a Notification Center database that outlives the run.
  let gone: PullRequestGone | undefined;
  let reached = () => onTheRemote([]);
  let stoppedAtMerge = false;
  let repairs: RepairLoop | undefined;
  let taskContext: SentTaskContext | undefined;
  const onContext = (sent: SentTaskContext): void => {
    taskContext = sent;
  };
  // Of every step so far: one can leave a picture where only a later one gets it committed
  const pictures = new Map<string, GivenPicture>();
  const onPictures = (given: GivenPicture[]): void => {
    for (const picture of given) pictures.set(picture.fileId, picture);
  };
  const skillsGiven = createGivenSkills();

  // Every exit goes through here but the machine's own stop before anything was pushed, which leaves
  // no record. That makes it the one place a run can be recorded from.
  // `reason` only ever accompanies "gateRejected" — the gate's own verdict, read back at the next
  // claim so that attempt does not start cold (BP-289).
  let undeliverable = false;
  const settle = (outcome: OutcomeKind, detail?: string, reason?: string, onSocket = detail): void => {
    telemetry?.emit(
      onSocket === undefined
        ? { outcome, taskKey: task.taskKey }
        : {
            outcome,
            taskKey: task.taskKey,
            detail: fitDetail(scrub(onSocket)),
          },
    );
    deps.recordRun(
      task.projectId,
      recordFor(task, outcome, scrub(detail ?? ""), startedAt, now(), cost.usd, reason ? scrub(reason) : undefined, {
        costReported: cost.reported,
        ...reached(),
        stoppedAtMerge,
        taskContext,
        pictures: pictures.size || undefined,
        skills: skillsGiven.list(),
        ...(gone ? { pullRequestGone: gone } : {}),
        repairs: repairs?.count() ?? 0,
        ...(repairs?.count() ? { repairCostUsd: repairs.costUsd() } : {}),
      }),
    );
  };

  const onEvent = (event: StreamEvent): void => {
    telemetry?.emitEvent(event);
    journal.event(event);
  };

  enter("claiming");

  let statusIds: StatusIds;
  try {
    statusIds = await resolveStatusIds(
      deps.api,
      deps.boardColumns,
      task.projectId,
    );
  } catch (error) {
    // Without a validated review column the queue is the only move left that cannot strand the task.
    // This comment does not go through the reporter, so it needs its own scrub.
    await quietly(() =>
      deps.api.comment(
        task.projectId,
        task.taskId,
        scrub(`The worker stopped working on the task: ${String(error)}`),
      ),
    );
    // Charged, not refunded. Refunded, the task went back to the head of the queue, and the loop —
    // which does not sleep after a run — claimed it again at once: a comment on the task every
    // iteration, without a poll interval, for ever. Three charged attempts park it for a person
    // instead (BP-512). The claim now refuses such a board before anything is taken, so this is
    // for columns edited between the claim and the run, and for a server older than that rule.
    await quietly(() => deps.api.release(task.projectId, task.taskId, { refund: false }));
    // settle, like every other exit: without it the menubar shows the run parked in "claiming"
    // for ever and no AgentRun is written for a task that was genuinely claimed and handed back.
    settle("released", "the board could not route the outcome");
    return;
  }

  const reporter = deps.createReporter(deps.api, statusIds);

  const reportStop = async (by: string, work: string): Promise<void> => {
    settle("stopped", `stopped by ${by}`);
    await reporter.stopped(task, by, work);
  };

  const endGone = async (found: PullRequestGone): Promise<"start-unavailable"> => {
    gone = found;
    settle("failed", `${found.url} is ${found.state}`);
    await reporter.startUnavailable(task, round ? goneBeforeTheRound(found) : goneNow(found));
    return "start-unavailable";
  };

  const staysOff = task.agent.sequence.some(({ key }) => key === "merge") ? "" : ", and leaves it off";
  let correction: Correction | null = null;
  const round = task.sentBack?.round;
  const madeHere = (branches: string[]) => branches.flatMap((each) => deps.madeHere?.(each) ?? []);
  if (task.sentBack) {
    const prepared = await prepareCorrection({
      prUrl: task.sentBack.pullRequest,
      cwd: config.repoPath,
      remote: deps.base?.remote ?? "",
      baseBranch: config.baseBranch,
      delivery: deps.createDelivery(deps.runner, config.baseBranch),
      ...(round ? { startsAt: ({ branch: its, head }: { branch: string; head: string }) => [round.head, ...madeHere([its]).map((each) => each.commit)].includes(head) } : {}),
    });
    if (await releaseIfAborted(deps, reporter, task, "", { onStop: (by) => reportStop(by, noCommitAtStop(true)) })) return;
    if (prepared.kind === "gone") return endGone(prepared.gone);
    if (prepared.kind === "refused") {
      settle("failed", prepared.why);
      await reporter.startUnavailable(task, prepared.why);
      return "start-unavailable";
    }
    if (prepared.kind === "unread") {
      settle("requeued", prepared.why);
      await reporter.requeued(task, prepared.why);
      return;
    }
    correction = prepared.correction;
    branch = correction.branch;
    if (prepared.autoMergeTurnedOff) {
      await reporter.noted(task, `Auto-merge was on for ${correction.prUrl}. The worker turned it off before correcting it${staysOff}.`);
    }
  }
  const corrects = correction;
  const isOwnBranch = branch.replace(/-\d+$/, "") === ownBranch;

  const answeredTo = deps.keptWorks ? workFor(task, deps.keptWorks.of(task.taskId), now(), deps.keptWorks.whyGivenUp(task.lastQuestion?.runId)) : { work: null, why: "" };
  let goesOn: KeptWork | null = answeredTo.work;
  let whyOver = answeredTo.why;
  const pastUse = corrects && goesOn?.commit ? await keptWorkPastUse(deps.runner, deps.gitPath, config.repoPath, task.taskKey, corrects, goesOn) : "";
  if (pastUse) {
    whyOver = pastUse;
    goesOn = null;
  }
  const startAnew = corrects?.head ?? deps.startFrom;
  let startFrom = goesOn?.commit || startAnew;

  let worktree: Worktree;
  try {
    enter("worktree");
    const make = () =>
      workspace.create(task.taskKey, WORKER_BRANCH_SLUG, { startFrom, ...(corrects ? { remoteBranch: corrects.branch } : {}), onKept: (kept) => reporter.noted(task, keptNote(kept)) });
    try {
      worktree = await make();
    } catch (error) {
      if (!goesOn || !(error instanceof StartUnavailableError)) throw error;
      whyOver = `its commit \`${goesOn.commit.slice(0, 10)}\` cannot be used, because ${error.why}`;
      goesOn = null;
      startFrom = startAnew;
      worktree = await make();
    }
    if (whyOver) await reporter.noted(task, startedOver(whyOver, corrects ? "the pull request" : undefined));
  } catch (error) {
    if (deps.signal?.aborted) {
      await quietly(() => workspace.destroy(task.taskKey));
      if (await releaseIfAborted(deps, reporter, task, "", { onStop: async (by) => reportStop(by, await noWorktreeAtStop(task.taskKey, [{ label: "", workspace, startFrom }])) })) return;
    }
    return refuseWorktree(error, {
      task,
      reporter,
      settle,
      destroy: () => quietly(() => workspace.destroy(task.taskKey)),
      quarantine: (reason, repair) =>
        repair === undefined
          ? deps.quarantineProject(task.projectId, reason)
          : deps.quarantineProject(task.projectId, reason, repair),
      logError: deps.logError,
    });
  }

  const pinned = worktree;
  const runner = pinGit(deps.runner, () => [pinned.pin]);
  const fromBase = deps.createDelivery(runner, config.baseBranch);
  const autoMergeTurnedOff = () =>
    reporter.noted(task, `Auto-merge was turned on for ${corrects?.prUrl} while this run worked. The worker turned it off before pushing to it${staysOff}.`);
  const startBranch = corrects?.branch ?? deps.startBranch;
  const nowhereElse = round ? { nowhereElse: true as const } : {};
  const delivery = worktree.continuedFrom === null ? fromBase : fromBase.continuing(worktree.continuedFrom, { startBranch, ...(corrects ? { taskKey: task.taskKey, prUrl: corrects.prUrl, head: corrects.head, keepsBranch: !isOwnBranch, autoMergeTurnedOff, ...nowhereElse } : {}) });

  // What was refused, or stopped halfway, goes on no branch that is not the worker's own
  const inspected = corrects && !isOwnBranch && worktree.continuedFrom !== null ? { delivery: fromBase.continuing(worktree.continuedFrom, { startBranch, taskKey: task.taskKey, prUrl: corrects.prUrl, head: corrects.head, aside: branch, ...nowhereElse }), branch: ownBranch } : { delivery, branch };

  const correctedFrom = corrects?.head ?? goesOn?.startedFrom;
  const accepted = (task.sentBack ?? goesOn)?.accepted ?? [];
  const instructionsIn = (diff: DiffStats, worktreePath: string): InstructionsIn => ({
    runner, gitPath: deps.gitPath, worktreePath, baseSha: pinned.baseSha, head: diff.headSha, accepted, diff,
    madeHere: madeHere([branch, ownBranch]),
  });
  let keepWorktree = false;
  const state: RunState = {
    committed: false,
    uncommittedWork: false,
    commits: [],
    pushed: Boolean(goesOn?.pushedCommit),
    pushedCommit: goesOn?.pushedCommit ?? "",
    prUrl: goesOn?.prUrl ?? "",
    merged: false,
    mergeQueued: false,
    summary: goesOn?.summary ?? "",
    checks: [...(goesOn?.checks ?? [])],
    lastResult: EMPTY_RESULT,
  };
  const tree: RepairTree = { worktree, state, label: "", ignoredBeforeSteps: { kind: "listed", files: new Map<string, string>() } };
  reached = () => onTheRemote([state]);
  /** An earlier run's commits that only this machine has, which the next run from base would replace. */
  const continuedUnpushed = (): boolean => Boolean(goesOn?.commit) && goesOn?.commit !== goesOn?.pushedCommit && state.pushedCommit === goesOn?.pushedCommit;
  const atStop = (): AtStop => ({ settle: state.pushedCommit !== "" ? settle : undefined, onStop });

  let mergeFault = "";
  const onStop = async (by: string): Promise<void> => {
    const { note, unclean, atRefused } = (await repairs?.atStop()) ?? { note: "", ...PUT_BACK };
    const report = (work: string) => reportStop(by, [work, unclean, note].filter(Boolean).join("\n\n"));
    if (!atRefused) {
      keepWorktree = true;
      await report("Nothing was pushed.");
      return;
    }
    const pushedWhole = state.pushed && state.pushedCommit === worktree.continuedFrom;
    const standing = pullRequestAtStop(state.prUrl ? [state.prUrl] : [], mergeFault);
    if (!state.committed && state.pushedCommit !== null && (pushedWhole || !(await onlyHere(delivery, worktree, branch)))) {
      keepWorktree = state.uncommittedWork || unclean !== "";
      const kept = keepWorktree ? keptWorktree(worktree.path) : "";
      if (pushedWhole) await report(onlyEarlierAtStop(`\`${branch}\``, standing, kept));
      else await report(kept ? `Nothing had been committed.${kept}` : noCommitAtStop(worktree.continuedFrom !== null));
      return;
    }
    const uncommitted = !state.committed && state.uncommittedWork;
    const pushed = await pushAtStop();
    if (pushed.kind === "pushed" && inspected.branch === branch) state.pushedCommit = newestCommit(state.commits, worktree);
    if (pushed.kind === "failed" && pushed.unanswered) state.pushedCommit = null;
    if (pushed.kind === "pushed") {
      keepWorktree = uncommitted || unclean !== "";
      await report(`${state.committed ? "What it had committed is" : "The commits it continued from are"} on the branch \`${inspected.branch}\`.${standing}${uncommitted ? keptWorktree(worktree.path) : unclean ? "" : " Anything the step under way had not committed is gone."}`);
      return;
    }
    if (pushed.kind === "nothing") {
      keepWorktree = unclean !== "";
      await report(`It had committed nothing of its own: ${pushed.why}.${standing}${unclean ? "" : ` ${WRITTEN_IS_GONE}`}`);
      return;
    }
    keepWorktree = uncommitted || unclean !== "" || pushed.kind !== "taken" || !pushed.error.savedTo;
    const earlier = state.pushed ? `An earlier step pushed \`${branch}\`.${standing} ` : "";
    await report(
      pushed.kind === "taken"
        ? `${earlier}${shortFault(pushed.error.message)}.${keepWorktree ? keptWorktree(worktree.path) : ""}`
        : state.pushedCommit === null
          ? `${earlier}The worker could not confirm that ${state.committed ? "what it had committed was" : "the commits it continued from were"} pushed, so \`${inspected.branch}\` may or may not have ${state.committed ? "it" : "them"}: ${shortFault(pushed.reason)}${keptWorktree(worktree.path)}`
          : `${earlier}${state.committed ? "What it had committed" : "The commits it continued from"} could not be pushed: ${shortFault(pushed.reason)}${keptWorktree(worktree.path)}`,
    );
  };

  async function pushForAPerson(): Promise<InspectionPush> {
    const pushed = await pushForInspection(runner, deps.gitPath, state, inspected.delivery, worktree, inspected.branch);
    if ((pushed.kind === "taken" || pushed.kind === "failed") && pushed.undeliverable) undeliverable = true;
    return pushed;
  }

  async function pushAtStop(): Promise<InspectionPush> {
    try {
      const refused = refusedAtPush(await deps.collectDiff(runner, worktree.path, await pushJudgedFrom(inspected.delivery, worktree, inspected.branch)));
      if (refused) return { kind: "failed", reason: refused };
      const pushed = await pushForAPerson();
      return pushed.kind === "nothing" && !pushed.why ? { kind: "failed", reason: "the worker lost track of what was committed" } : pushed;
    } catch (error) {
      return { kind: "failed", reason: String(error) };
    }
  }

  try {
    const budget = createBudget(config.runCeilingMs, now);
    tree.ignoredBeforeSteps = await ignoredFiles(runner, deps.gitPath, worktree.path);

    const onOwnCommands = usesOwnCommands(gateCommandsOf(config));
    // Here and not at the gate, which is after the step somebody pays for. Not released: this task
    // would stay at the head of the queue for ever, with the tasks of agents the fault does not touch
    // behind it. The agent is held after this, so one wrong setting takes a task a day, not its queue
    // Where a step has written already, a script that is gone is the change's doing and its gate's to say
    const configFault = goesOn?.commit ? "" : gateConfigFault(task.agent.sequence, gateCommandsOf(config), worktree.path);
    if (configFault) {
      settle("failed", configFault);
      await reporter.settingsFault(task, configFault);
      return "settings-fault";
    }

    const standing = corrects ? await deps.collectDiff(runner, pinned.path, pinned.baseSha) : null;
    const foreign = corrects && standing ? await whyNotCorrected({ ...instructionsIn(standing, pinned.path), head: corrects.head }, corrects.prUrl) : "";
    if (foreign) {
      settle("failed", foreign);
      await reporter.startUnavailable(task, foreign);
      return "start-unavailable";
    }
    const correctedFiles = standing ? await standingChange(standing) : undefined;
    const failedCi = corrects && round && deps.failedCi ? await deps.failedCi(corrects.prUrl, round) : "";

    /** A correction may end with the imported instructions it may begin with, so its gates are told only of the others. */
    async function asTheGatesSeeIt(diff: DiffStats, path: string): Promise<DiffStats> {
      if (!correctedFrom || !diff.instructionImports) return diff;
      return { ...diff, instructionImports: (await foreignInstructions(instructionsIn(diff, path))).map((hit) => hit.path) };
    }

    /** What the pull request changes already, which a person is told before the agent is paid for where a gate will refuse it. */
    async function standingChange(diff: DiffStats): Promise<string[]> {
      const gateEntry = task.agent.sequence.find((entry) => entry.gateKind === "protected-paths");
      const gate = gateEntry && !goesOn ? deps.gateFor(gateEntry, runner, budget.forEntry(gateCapFor(config)), fallbacksOf(config)) : null;
      const verdict = await gate?.run({
        worktreePath: pinned.path,
        worktreeDir: pinned.dir,
        gateHome: pinned.gateHome,
        checkoutGitDir: dirname(dirname(pinned.pin.gitDir)),
        task,
        result: EMPTY_RESULT,
        diff: await asTheGatesSeeIt(diff, pinned.path),
        signal: deps.signal,
      });
      if (corrects && gate && verdict && !verdict.ok && !verdict.machineFault) {
        await reporter.noted(task, `${corrects.prUrl} already holds what this agent's ${gate.name} gate refuses, and the gate judges the whole pull request. Unless this run takes that change out, it will be refused again: ${shortFault(verdict.reason)}`);
      }
      return diff.changedFiles;
    }

    const noted = notedOnce((note) => reporter.noted(task, note));
    const skills = asksAModel(task.agent.sequence) ? await skillsForRun(runner, deps.gitPath, [{ ...worktree, address: deps.base?.remote }], noted, task.agent.skills) : [];

    const stepContext = (position: number): StepContext => ({
      worktreePath: worktree.path,
      worktreeDir: worktree.dir,
      checkoutGitDirs: [dirname(dirname(worktree.pin.gitDir))],
      skills,
      noted,
      branch,
      task,
      executor,
      delivery,
      commit: async (message) => {
        const tampered = await worktree.tampering();
        if (tampered) throw new TamperedCheckoutError(tampered);
        const sha = await commitAll(runner, deps.gitPath, worktree.path, corrects ? `${message}\n\n${COMMITTED_BY_THE_WORKER}` : message, worktree.commitIdentity, worktree.baseSha, onOwnCommands ? tree.ignoredBeforeSteps : undefined, [...pictures.values()], startOf(worktree));
        if (sha) await worktree.recordCommit(sha);
        return sha;
      },
      // What a gate left must not reach the gate after this step: that one judges a new tree
      treeChanged: onOwnCommands ? () => worktree.emptyGateHome() : undefined,
      tampering: () => worktree.tampering(),
      state,
      timeoutMs: budget.forEntry(config.taskTimeoutMs),
      signal: deps.signal,
      onEvent,
      onCost: cost.add,
      onContext,
      onPictures,
      onSkills: skillsGiven.add,
      baseSha: worktree.baseSha,
      continuedFrom: worktree.continuedFrom,
      ...(corrects ? { corrects: corrects.prUrl, correctedFiles } : {}),
      ...(failedCi ? { failedCi } : {}),
      runner,
      gitPath: deps.gitPath,
      position,
      refusedAtPush: async () => refusedAtPush(await deps.collectDiff(runner, worktree.path, await pushJudgedFrom(delivery, worktree, branch))),
      refusedAtMerge: async () => refusedAtPush(await deps.collectDiff(runner, worktree.path, worktree.baseSha)),
    });

    const endRefused = async ({ gate, entry, verdict, onBase, diff }: GateRefused, sentBack = "", { unclean, atRefused }: LeftBehind = PUT_BACK): Promise<void> => {
      if (unclean) keepWorktree = true;
      // The refusals that must not push: a pushed branch carrying .github/workflows/*.yml
      // runs in Actions with the repository's secrets, whatever this verdict said — and since
      // BP-1127 an agent without a Protected files gate can reach here carrying one.
      const opensDecision = entry.gateKind === "protected-paths";
      let cannotPush = atRefused ? "" : "the worktree could not be confirmed to be at the commit that was refused";
      let withheldAtPush: string | null = null;
      if (!cannotPush) {
        const judgedFrom = await pushJudgedFrom(inspected.delivery, worktree, inspected.branch);
        try {
          withheldAtPush = refusedAtPush(judgedFrom === worktree.baseSha ? diff : await deps.collectDiff(runner, worktree.path, judgedFrom));
        } catch (error) {
          cannotPush = `the worker could not see what a push would carry: ${String(error)}`;
        }
      }
      const withholdsPush = opensDecision || withheldAtPush !== null;

      // Before the report, and that ordering is the entitlement rather than a nicety: the
      // comment below moves the task out of the active column, and a person reading it there
      // has to find the panel already offering the reply. Written from this one branch — the
      // single condition that keeps every other gate's rejection out of it.
      //
      // A failure here is logged and nothing else: the comment still carries the patch, which
      // is what the board had before any of this existed.
      //
      // Accepting pushes the commit as this worker's own, so one with somebody else's under it is
      // not offered: a later run would replace both (BP-1315).
      const notOffered =
        opensDecision && deps.openDecision
          ? branch !== ownBranch
            ? `its pull request is on \`${branch}\`, and an accepted change goes to \`${ownBranch}\``
            : await unexpectedHistory(runner, deps.gitPath, worktree.path, startOf(worktree), state.commits, worktree.continuedFrom !== null)
          : "";
      if (opensDecision && deps.openDecision && !notOffered) {
        try {
          await deps.openDecision({
            task,
            gate,
            diff,
            worktreePath: worktree.path,
            worktreeRoot: config.worktreeRoot,
            baseSha: worktree.baseSha,
            continuedFrom: worktree.continuedFrom,
            startBranch,
            ...(corrects ? { corrects: { prUrl: corrects.prUrl, branch, head: state.commits.find((each) => each === state.pushedCommit) ?? corrects.head } } : {}),
            pin: worktree.pin,
            dir: worktree.dir,
            commands: gateCommandsOf(config),
          });
        } catch (error) {
          deps.logError?.(
            `${task.taskKey}: the refused change could not be offered for a decision: ${String(error)}`,
          );
        }
      }

      const refusedCommit = newestCommit(state.commits, worktree);
      // Otherwise the worktree goes next, so the pushed branch is the only copy a human reaches
      const pushed: InspectionPush | null = withholdsPush
        ? null
        : cannotPush
          ? { kind: "failed", reason: cannotPush }
          : await pushForAPerson();
      if (pushed?.kind === "pushed" && inspected.branch === branch) state.pushedCommit = refusedCommit;
      if (pushed?.kind === "failed" && pushed.unanswered) state.pushedCommit = null;
      const taken = pushed?.kind === "taken" ? pushed.error : null;
      if (taken instanceof KeptHereError) state.overtaken = state.pushed;
      const keptOn = taken instanceof KeptHereError ? `The work is kept on \`${taken.keptOn}\`, in the clone on this worker's machine.` : "";
      const fault = pushed?.kind === "failed" ? pushed.reason : taken && !taken.savedTo ? taken.message : null;
      const pushFailed = fault && shortFault(fault);
      const noBranch = withholdsPush || Boolean(pushFailed) || pushed?.kind === "nothing";
      if (noBranch) keepWorktree = true;
      // A comment of its own, because a long verdict is cut and would take this with it
      if (taken) await reporter.noted(task, `${taken.message}.`);

      const before = pushedBefore(state, branch);
      const earlier = before && `${before} This gate judged ${state.pushedCommit === diff.headSha ? "that commit" : "a later one"}. `;
      const again = before ? " again" : "";

      if (onBase?.kind === "red-on-base") {
        const notPushed = withholdsPush ? withheldAtPush : pushFailed && `${pushFailed}.`;
        settle("machineFault", redOnBaseDetail(onBase));
        const where =
          state.pushedCommit === null
            ? `The worker could not confirm that the work was pushed: ${pushFailed}. \`${inspected.branch}\` may or may not have it; it is also in the worktree at \`${worktree.path}\` on the worker host, until the next attempt rebuilds it.`
            : keptOn
              ? `The work was not pushed${again}. ${earlier}${keptOn}`
              : notPushed
                ? `The work was not pushed${again}: ${notPushed} ${earlier}It is in the worktree at \`${worktree.path}\` on the worker host, until the next attempt rebuilds it.`
                : pushed?.kind === "nothing"
                  ? nothingToPush(pushed.why)
                  : `The work is kept: it is pushed to \`${taken?.savedTo ?? inspected.branch}\`.`;
        await reporter.redOnBase(task, onBase, config.baseBranch, [safeText(where), corrects ? `${corrects.prUrl} does not get that repair by itself: update its branch from \`${config.baseBranch}\` before you move this task back.` : "", sentBack].filter(Boolean).join("\n\n"));
        return;
      }

      // The comparison is against the raw verdict, before either annotation below: a decorated
      // copy fed back as next attempt's "previous reason" would never equal itself again, and
      // the repeat this is meant to catch would go unnoticed a second time running (BP-289).
      const repeatsLastRejection =
        task.previousRejectionReason !== "" && verdict.reason === task.previousRejectionReason;

      const push = withholdsPush
        ? `**The branch was not pushed${again}**, on purpose: ${
            opensDecision ? "what it carries is exactly what this gate refused." : withheldAtPush
          }${notOffered ? ` It is not offered for a decision: ${notOffered}.` : ""} ${earlier}The work is in the worktree at \`${worktree.path}\` on the worker host.`
        : state.pushedCommit === null
          ? `**The worker could not confirm that the branch was pushed**: ${pushFailed}. \`${inspected.branch}\` may or may not have this work; it is also in the worktree at \`${worktree.path}\` on the worker host.`
          : keptOn
            ? `**The branch was not pushed${again}.** ${earlier}${keptOn}`
            : pushFailed
              ? `**The branch was not pushed${again}**: ${pushFailed}. ${earlier ? `${earlier}The work is` : "This work is not on the remote; it exists only"} in the worktree at \`${worktree.path}\` on the worker host.`
              : pushed?.kind === "nothing"
                ? nothingToPush(pushed.why)
                : corrects && pushed?.kind === "pushed" && inspected.branch === branch
                  ? `The refused commits are on ${corrects.prUrl}, and the next run goes on from them.`
                  : "";
      const behind =
        corrects && onBase?.kind === "only-with-change" && baseNow !== worktree.baseSha
          ? `\`${config.baseBranch}\` has moved on since ${corrects.prUrl} took it in, and these tests pass there. If they were repaired there, update the pull request's branch from it and send the work back again.`
          : "";

      settle("gateRejected", gate, verdict.reason);
      await reporter.gateRejected(
        task,
        gate,
        verdict.reason,
        // Neither refusal is known to have reached the remote, so neither may promise a branch there — the
        // pushFailed message already says as much, and repeating it as "pushed for inspection"
        // is the exact contradiction a human reading the comment would have to untangle.
        noBranch ? "" : (taken?.savedTo ?? inspected.branch),
        // Only where no branch carries it. A patch in a comment executes nothing, and this
        // gate's demand is that a human read the change — which otherwise means a shell on
        // whichever machine happened to claim the task.
        diff.patch,
        // Not in the reason, whose end is cut off where a suite printed much
        [safeText(push, MAX_BESIDE_CHARS), sentBack, besideRefusal(onBase), behind].filter(Boolean).join("\n\n"),
        repeatsLastRejection ? REFUSED_THE_SAME_WAY : "",
      );
    };

    /** Where base is when its tests are asked about: the one a correction began from can be long out of date. */
    let baseNow = worktree.baseSha;
    const baseToAsk = async (): Promise<string> => {
      if (corrects && deps.base) baseNow = await deps.base.fetchBase().catch(() => baseNow);
      return baseNow;
    };

    const nothingToAdd = (): boolean => corrects !== null && state.commits.length === 0 && startOf(worktree) === corrects.head;
    const endUnchanged = async (prUrl: string): Promise<void> => {
      settle("unchanged", prUrl);
      await reporter.unchanged(task, prUrl, state.summary);
    };

    const endTampered = async (message: string): Promise<void> => {
      keepWorktree = true;
      undeliverable = true;
      settle("failed", message);
      await reporter.failed(task, `${message}${tamperedEvidence(state, branch, worktree.path)}`);
    };

    const loop = createRepairLoop({
      runner,
      gitPath: deps.gitPath,
      trees: [tree],
      sequence: task.agent.sequence,
      onOwnCommands,
      remainingMs: () => budget.remaining(),
      log: (message) => deps.logError?.(`${task.taskKey}: ${scrub(message)}`),
      write: (entry, position, refused, onCost) => {
        enter(phaseFor(entry));
        return journal.step(entry.key, [worktree], () => runStep(entry, { ...stepContext(position), refused, onCost }), true);
      },
      onCost: cost.add,
      unfinishedWork: () => unfinishedWork(runner, deps.gitPath, worktree.path, worktree.baseSha, onOwnCommands ? tree.ignoredBeforeSteps : undefined),
      ends: {
        stopped: () => {
          if (deps.signal?.aborted) keepWorktree = true;
          return releaseIfAborted(deps, reporter, task, keptWorktree(worktree.path), atStop());
        },
        refused: endRefused,
        tampered: endTampered,
        asked: async (question, refused) => {
          keepWorktree = true;
          settle("blocked", endedWith(question), undefined, endedWithoutText(question));
          await reporter.asked(task, question, [askedInRepair(refused), filesAfterAQuestion({ keptAt: `\`${worktree.path}\``, unpushed: state.commits.length || continuedUnpushed() ? "The refused commit is not pushed." : "" })].join("\n\n"));
        },
      },
    });
    repairs = loop;

    /** Keeps and names the worktree where a repaired change is in it alone. */
    const keptRepair = (): string => {
      if (loop.answered.length === 0 || state.pushedCommit !== "") return "";
      keepWorktree = true;
      return keptWorktree(worktree.path);
    };
    const stopped = async (): Promise<boolean> =>
      Boolean(deps.signal?.aborted) && (await releaseIfAborted(deps, reporter, task, `${whatLanded(state, branch)}${keptRepair()}`, atStop()));

    const repaired = (): string[] => [...(goesOn?.repaired ?? []), ...loop.answered.map(inOneLine)];

    /** Commits what the asking step wrote, as if it had ended, and records where the run stood. */
    const keepForTheAnswer = async (entry: SnapshotEntry, position: number): Promise<boolean> => {
      if (!deps.keptWorks || state.pushedCommit === null) return false;
      try {
        if (entry.capability === "edit") {
          const sha = await stepContext(position).commit(`${task.taskKey}: ${entry.name.toLowerCase()}`);
          if (sha) state.commits.push(sha);
          state.committed = state.committed || sha !== "";
          const leftover = await unfinishedWork(runner, deps.gitPath, worktree.path, worktree.baseSha, onOwnCommands ? tree.ignoredBeforeSteps : undefined);
          if (leftover) throw new Error(leftover);
        }
        const wrong = await unexpectedHistory(runner, deps.gitPath, worktree.path, startOf(worktree), state.commits, worktree.continuedFrom !== null);
        if (wrong) throw new Error(wrong);
        // What the next run cannot read would end it before its agent starts
        await deps.collectDiff(runner, worktree.path, worktree.baseSha);
      } catch (error) {
        state.uncommittedWork = true;
        deps.logError?.(`${task.taskKey}: the work of the run that asked could not be kept for the next one: ${scrub(String(error))}`);
        return false;
      }
      const commit = newestCommit(state.commits, worktree);
      if (!commit && position === 0) return false;
      return deps.keptWorks.keep({
        taskId: task.taskId,
        runId: task.runId,
        agent: agentHash(task.agent),
        position,
        commit,
        pushedCommit: state.pushedCommit,
        ...(correctedFrom ? { startedFrom: correctedFrom, accepted } : {}),
        afterSendBack: wasSentBack(task),
        prUrl: state.prUrl,
        summary: state.summary,
        checks: state.checks,
        repaired: repaired(),
        keptAt: now(),
      });
    };
    const writtenSoFar = async (): Promise<string[]> =>
      goesOn?.commit ? (await deps.collectDiff(runner, worktree.path, worktree.baseSha)).changedFiles : [];

    /** A build gate has run in this worktree, or the sequence has yet to come to it. */
    let built = !goesOn;
    for (let position = goesOn?.position ?? 0; position < task.agent.sequence.length; position += 1) {
      // What the tests stand on was installed in the worktree of the run that asked
      const buildAgain = !built && task.agent.sequence[position].gateKind === "test-run" ? buildBefore(task.agent.sequence, position) : undefined;
      const entry = buildAgain ?? task.agent.sequence[position];
      const rechecking = loop.rechecking(position);
      if (rechecking && entry.kind === "step") continue;

      if (await stopped()) return;

      // Not just exhausted: an entry handed the few seconds left would fail on the clock and be
      // reported as its own refusal — "blocked the merge at the build gate" for a build that never
      // ran. Below the floor the run is over, and the reason says so.
      if (budget.exhausted() || budget.remaining() < MIN_ENTRY_MS) {
        if (rechecking) return await loop.endOutOfRunTime(rechecking);
        settle("requeued", "the run hit its ceiling");
        await reporter.requeued(
          task,
          `the run hit its ceiling of ${config.runCeilingMs}ms before reaching ${entry.name}${keptRepair()}`,
        );
        return;
      }

      if (corrects && nothingToAdd()) {
        if ((entry.kind === "gate" || entry.deterministic) && !task.agent.sequence.slice(position).some(writes)) {
          return await endUnchanged(corrects.prUrl);
        }
        if (writes(entry)) {
          const there = await delivery.pullRequest(worktree.path, corrects.prUrl).catch(() => null);
          if (there && there.state !== "open") return await endGone({ url: corrects.prUrl, state: there.state });
          if (there && there.head !== corrects.head && mayBeginAgain) return FROM_THE_NEW_HEAD;
        }
      }

      enter(phaseFor(entry));

      if (entry.kind === "step") {
        // The only agent-authored material that reaches a sink, and it reaches one only through
        // summarise(), whose result type cannot hold a file body, a prompt or a diff
        const context = { ...stepContext(position), ...(goesOn?.position === position ? { goesOnFrom: await writtenSoFar() } : {}) };
        const outcome = await (planIsApproved(entry, task) ? NO_JOURNAL : journal).step(entry.key, [worktree], () => runStep(entry, context));
        stoppedAtMerge = failedToMerge(entry, outcome) && state.prUrl !== "";
        mergeFault = mergeFaultOf(entry, outcome);
        // Before the abort check, not after it. An earlier step may already have committed, and
        // exiting without keeping the worktree destroys the only copy of that work: nothing is
        // pushed, and the branch ref the parent clone holds is reset by the next attempt's
        // `git worktree add -B`. A stop pressed while this step was finishing takes the `return`
        // below, so a keep computed after it is a keep that never happens (BP-516 review).
        //
        // `uncommittedWork` is the same sentence one step earlier: a commit that was attempted and
        // did not happen leaves what the agent wrote in the tree and in no history at all, so an
        // agent whose sequence has a single edit step used to lose everything it had written the
        // moment `commitAll` threw (BP-506).
        if (outcome.kind !== "ok" && (state.committed || state.uncommittedWork))
          keepWorktree = true;

        // Never once the merge has landed — see the same guard after the loop. gh pr merge runs
        // without a signal, so the stop is only ever observed after the change is on the base
        // branch, and releasing there queues a second full run over work that has already landed.
        if (
          !state.merged &&
          !state.mergeQueued &&
          (await stopped())
        ) {
          return;
        }

        if (outcome.kind === "ok" && entry.key === "pull-request" && isOwnBranch) {
          await noteMovedBase({
            base: deps.base,
            baseBranch: config.baseBranch,
            baseSha: worktree.baseSha,
            changedFiles: async () => (await deps.collectDiff(runner, pinned.path, pinned.baseSha)).changedFiles,
            delivery,
            worktreePath: worktree.path,
            prUrl: state.prUrl,
            failed: async (message) => {
              if (!deps.signal?.aborted) await quietly(() => reporter.noted(task, message));
            },
          });
        }

        if (outcome.kind === "usage_limit") {
          settle("released", "usage limit reached");
          await reporter.released(
            task,
            `usage limit reached${unpushedWork(state, worktree.path)}`,
          );
          return;
        }
        // The machine cannot run the step and will be no more able on the next task. Same handling
        // as an unreachable base branch above, for the same reason: charge the attempt and one
        // misconfigured machine walks the whole approved queue into the escalation column, where
        // nothing resets execution.attempts. Released with the attempt refunded, and the loop is
        // told to stop claiming so the queue is left for a machine that can run it.
        if (outcome.kind === "machine_fault") {
          settle("machineFault", outcome.message);
          await reporter.released(
            task,
            above(outcome.message, unpushedWork(state, worktree.path)),
          );
          return faultOf(outcome.message);
        }
        if (outcome.kind === "timeout") {
          settle("requeued", `${entry.name} timed out`);
          await reporter.requeued(task, `${entry.name} timed out${keepWorktree ? keptWorktree(worktree.path) : ""}`);
          return;
        }
        if (outcome.kind === "blocked") {
          if (continuedUnpushed()) keepWorktree = true;
          settle("blocked", outcome.reason);
          await reporter.blocked(
            task,
            outcome.reason,
            unpushedWork(state, worktree.path, continuedUnpushed()),
          );
          return;
        }
        if (outcome.kind === "asked") {
          const workKept = !isPlan(outcome.question) && (await keepForTheAnswer(entry, position));
          keepWorktree = !workKept && (state.committed || state.uncommittedWork || continuedUnpushed());
          settle("blocked", endedWith(outcome.question), undefined, endedWithoutText(outcome.question));
          if (workKept) {
            await reporter.asked(task, { ...outcome.question, workKept }, goesOnAfterAnAnswer(newestCommit(state.commits, worktree) !== ""));
            return;
          }
          const unpushed =
            state.committed && !state.pushed ? "What this run had committed is not pushed." : continuedUnpushed() ? "The commits it continued from are not pushed." : "";
          await reporter.asked(task, outcome.question, filesAfterAQuestion({ keptAt: keepWorktree ? `\`${worktree.path}\`` : "", unpushed }));
          return;
        }
        // The tree is evidence, not just work: the config the agent planted is inside it, and the
        // refusal that found it names a key somebody now has to look at. Parked rather than
        // requeued for the same reason — a requeue sends the next attempt at the same checkout,
        // and `worktree add -B` would have taken the evidence with it (BP-506).
        if (outcome.kind === "tampered") {
          keepWorktree = true;
          undeliverable = true;
          settle("failed", outcome.message);
          await reporter.failed(task, `${outcome.message}${tamperedEvidence(state, branch, worktree.path)}`);
          return;
        }
        if (outcome.kind === "error") {
          // A delivery step failing is the run's failure — a human has to look at the remote. A
          // model step failing is usually the CLI flaking ("could not parse claude output"), which
          // main retried inside the attempt budget; parking the task on one flake wastes a human.
          if (entry.deterministic) {
            keepWorktree = true;
            undeliverable = outcome.undeliverable === true;
            settle("failed", outcome.message);
            await reporter.failed(
              task,
              `${entry.name} failed${whatLanded(state, branch)}: ${shortFault(outcome.message)}\n\nThe worktree is kept at \`${worktree.path}\` on the worker host, with the branch checked out.`,
              ...(repaired().length > 0 ? [repaired()] : []),
            );
          } else {
            settle("requeued", outcome.message);
            await reporter.requeued(
              task,
              // The path only where there is something at it. A commit that did not happen leaves
              // the agent's work in the worktree and in no history, and this run keeps it — until
              // the next attempt, whose `worktree add -B` rebuilds it. Saying where it is, is the
              // whole of what that window is worth to a person (BP-506). No claim about what was
              // committed: `rev-parse` can fail after `commit` succeeded, and "nothing was
              // committed" would then be the one sentence a person checks and finds untrue.
              above(
                `${entry.name} failed: ${outcome.message}`,
                state.committed || state.uncommittedWork ? keptWorktree(worktree.path) : "",
              ),
            );
          }
          return;
        }
      } else {
        const fallbacks = fallbacksOf(config);
        const allowedMs = budget.forEntry(gateCapFor(config));
        const gate = deps.gateFor(entry, runner, allowedMs, fallbacks);
        // Not skipped: skipping runs a shorter agent than the one somebody composed, and a missing
        // check looks exactly like a check that passed.
        if (!gate) {
          keepWorktree = true;
          settle("failed", `no gate named ${entry.key}`);
          await reporter.failed(
            task,
            `this worker implements no gate of kind ${JSON.stringify(entry.gateKind ?? "")} (${entry.key}), so the agent could not be run as it was composed. ${pushedSoFar(state, branch)} The worktree is kept at \`${worktree.path}\` on the worker host.`,
          );
          return;
        }

        // Before every gate, not only after edit steps: build and test-run execute the agent's own
        // code, which can hide a file from git as well as an Implement step can (BP-640, BP-794)
        const refused = await vetBeforeGate(
          runner,
          deps.gitPath,
          worktree,
          tree.ignoredBeforeSteps,
          gate.name,
          (note) => reporter.noted(task, note),
          onOwnCommands ? tree.ignoredBeforeSteps : undefined,
        );
        if (refused && rechecking && !refused.tampered) {
          return await loop.endUnjudged(rechecking, gate.name, refused.detail);
        }
        if (refused) {
          keepWorktree = true;
          settle("failed", `refused to run the ${gate.name} gate over ${refused.over}`);
          await reporter.failed(
            task,
            `refusing to run the ${gate.name} gate: ${refused.detail}\n\nThe worktree is kept at \`${worktree.path}\` on the worker host, with ${refused.left} still in it.`,
          );
          return;
        }

        const diff = await asTheGatesSeeIt(await deps.collectDiff(runner, worktree.path, worktree.baseSha), worktree.path);
        const pass = await passOver(runner, deps.gitPath, entry, worktree.path, (message) =>
          deps.logError?.(`${task.taskKey}: ${message}`),
        );
        const gateStartedAt = now();
        const verdict = await journal.check(entry.key, () =>
          gate.run({
            worktreePath: worktree.path,
            worktreeDir: worktree.dir,
            gateHome: worktree.gateHome,
            checkoutGitDir: dirname(dirname(worktree.pin.gitDir)),
            task,
            result: state.lastResult,
            diff,
            signal: deps.signal,
            onCost: cost.add,
          }),
        );
        const judged = (result: JudgedCheck["result"]): JudgedCheck => ({
          name: gate.name,
          result,
          commit: diff.headSha,
          commands: verdict.commands ?? [],
          durationMs: Math.max(0, now() - gateStartedAt),
        });
        if (await stopped()) return;
        if (buildAgain) state.checks = state.checks.filter(({ name, commit }) => name !== gate.name || commit !== diff.headSha);
        if (verdict.ok) {
          tree.ignoredBeforeSteps = await ignoredFiles(runner, deps.gitPath, worktree.path);
          state.checks.push(judged(pass));
          if (entry.gateKind === "build") built = true;
          if (buildAgain) position -= 1;
          if (entry.gateKind === "test-run" && deps.base) deps.baseTests?.passed(deps.base.remote, gateCommandsOf(config));
        }

        if (!verdict.ok) {
          // The gate did not judge the change; this machine could not run it. Reported as a
          // refusal it would blame the diff and push its branch (BP-349 review).
          //
          // The worktree is kept, for the reason the step path keeps it a hundred lines above: a
          // gate only runs once a commit exists — it refuses "there is no patch to review"
          // otherwise — so on this path there is always committed work, unpushed unless a Push step
          // ran before the gate. The sequence is the board's to compose and its order is not
          // validated, so `Implement → Push → Review` is expressible; there `unpushedWork` returns
          // nothing and this keeps a tree nobody needs, which is what line 628 already does for a
          // pushed-but-withheld branch. Either way it is the one path where the work is fine and
          // only the machine is broken.
          //
          // Kept until the next attempt claims this task, not kept for good: workspace.create()
          // clears every earlier attempt's entry before `worktree add -B`. So this buys a person a window to
          // look at what the run produced, and the comment above carries the path to look at — it
          // does not make the work durable, and the run is repeated either way.
          //
          // The usage-limit branch below does not keep it, and that asymmetry is deliberate: a
          // usage limit is this account waiting for a clock, and the same machine will run the
          // task again.
          if (verdict.tampered) {
            return await endTampered(`refusing to run the ${gate.name} gate: the checkout now has ${verdict.tampered}`);
          }
          if (rechecking && (verdict.machineFault || hitUsageLimit(verdict))) {
            await loop.endUnjudged(rechecking, gate.name, verdict.reason);
            return verdict.machineFault ? faultOf(verdict.reason) : undefined;
          }
          if (verdict.machineFault) {
            keepWorktree = true;
            // With the reason, for what the base-branch path above says: on this path it is
            // confine()'s own refusal, which names the path it could not resolve.
            settle("machineFault", `the ${gate.name} gate could not run: ${verdict.reason}`);
            await reporter.released(
              task,
              above(`the ${gate.name} gate could not run: ${verdict.reason}`, unpushedWork(state, worktree.path)),
            );
            return faultOf(verdict.reason);
          }
          if (hitUsageLimit(verdict)) {
            settle("released", `the ${gate.name} gate could not run`);
            await reporter.released(
              task,
              `the ${gate.name} gate could not run: ${verdict.reason}`,
            );
            return;
          }
          if (rechecking && verdict.outOfTime && allowedMs < gateCapFor(config)) {
            return await loop.endHurried(rechecking, gate.name, verdict.reason);
          }
          state.checks.push(judged("refused"));
          loop.refusedBy(gate.name, verdict);

          const onBase = await askOfBase(deps, {
            task,
            position,
            verdict,
            base: deps.base,
            baseSha: verdict.suite ? await baseToAsk() : worktree.baseSha,
            runner,
            fallbacks,
            budget,
          });
          if (onBase && (await stopped())) return;

          const refusal: GateRefused = { gate: gate.name, entry, verdict, onBase, diff, tree: 0, commits: [newestCommit(state.commits, worktree)] };
          const next = await loop.repair(refusal, position);
          if (next.kind === "ended") return next.machineFault === undefined ? undefined : faultOf(next.machineFault);
          if (next.kind === "refused") return await endRefused(refusal, next.sentBack);
          position = -1;
          continue;
        }
      }

      // After every step that could write — not after a gate. With several steps an unclean tree
      // poisons everything after it, and a gate would judge a diff that is not what was committed.
      // Gates are the wrong place to ask: `build` runs npm ci and `test-run` runs the suite, so any
      // artifact the target repo does not gitignore would fail a run that did nothing wrong.
      if (entry.kind !== "step" || entry.capability !== "edit") continue;

      const leftover = await unfinishedWork(runner, deps.gitPath, worktree.path, worktree.baseSha, onOwnCommands ? tree.ignoredBeforeSteps : undefined);
      if (leftover) {
        keepWorktree = true;
        settle("failed", `${entry.name} left the worktree unclean`);
        await reporter.failed(
          task,
          `${entry.name} left the worktree unclean, so anything after it would judge a tree that is not what was committed:\n\n${shortFault(leftover)}\n\n${pushedSoFar(state, branch)} The worktree is kept at \`${worktree.path}\` on the worker host.`,
        );
        return;
      }
    }

    // Not checked once the merge landed: gh pr merge deliberately runs without a signal, so a stop
    // pressed during it is only seen afterwards — and releasing there would put a task whose change
    // is already on the base branch back in the queue for another full run.
    if (
      !state.merged &&
      !state.mergeQueued &&
      (await releaseIfAborted(deps, reporter, task, whatLanded(state, branch), atStop()))
    ) {
      return;
    }

    if (corrects && nothingToAdd()) return await endUnchanged(corrects.prUrl);

    // Merged because the sequence carried a Merge step, not because a flag beside it said so.
    // Branching on the pull request url instead would call every merge a delivery: the url is set
    // either way, and only the step knows whether anything was merged.
    if (state.merged) {
      settle("merged");
      await reporter.merged(task, state.prUrl, state.summary, repaired());
    } else {
      settle("delivered", state.prUrl);
      // Before the report, for the reason a queued merge is noted before it
      if (task.agent.followUp && state.pushedCommit) deps.follow?.({ prUrl: state.prUrl, head: state.pushedCommit });
      await reporter.delivered(task, state.prUrl, state.summary, state.mergeQueued, repaired(), ...(corrects ? [true] : []));
    }
  } catch (error) {
    if (
      !state.merged &&
      !state.mergeQueued &&
      deps.signal?.reason instanceof StoppedByPerson &&
      (await releaseIfAborted(deps, reporter, task, "", atStop()))
    ) {
      return;
    }
    // Whatever threw, the work is still in the tree: a `git diff` that timed out and a gate that
    // threw both land here, and both used to take the run's commits with them on the way out
    // (BP-516 review).
    const keeping = state.committed || state.uncommittedWork;
    if (keeping) keepWorktree = true;
    settle("requeued", "the worker hit an unexpected error");
    await reporter.requeued(
      task,
      above(`the worker hit an unexpected error: ${String(error)}`, keeping ? keptWorktree(worktree.path) : ""),
    );
  } finally {
    // The branch on the remote is past it now, or a push was refused over what it would have delivered, by this run or an earlier one
    if (undeliverable) deps.keptWorks?.giveUpEarlier(task, "a run after the question could not deliver its work");
    else if (state.pushedCommit !== null && state.pushedCommit !== (goesOn?.pushedCommit ?? "")) deps.keptWorks?.giveUpEarlier(task, "a run after the question has pushed to the branch since");
    if (!keepWorktree) {
      await quietly(() => workspace.destroy(task.taskKey));
    }
  }
}
