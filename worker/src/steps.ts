import { TamperedCheckoutError } from "./commit.js";
import { StoppedByPerson } from "./run-stops.js";
import { Delivery, isUndeliverable, KeptHereError, pushFault, STOPPED_BEFORE_MERGE, UnansweredPushError } from "./delivery.js";
import { Executor, WorktreeRef } from "./executor.js";
import { Runner } from "./exec.js";
import { unexpectedHistory } from "./provenance.js";
import { planIsApproved, planToApprove } from "./plan.js";
import { AskedByStep, stoppedForAPerson } from "./question.js";
import { RecordedDir } from "./sandbox.js";
import { GivenSkill, Skill } from "./skills.js";
import { StreamEvent } from "./stream.js";
import { PictureInChangeError } from "./picture-leak.js";
import { GivenPicture } from "./pictures.js";
import { describedOnPushedCommit } from "./run-record.js";
import { SentTaskContext } from "./task-context.js";
import { REPAIR_PROMPT } from "./repair.js";
import { wasSentBack } from "./sent-back.js";
import { ClaimedTask, ExecutionResult, JudgedCheck, SnapshotEntry } from "./types.js";

export type StepOutcome =
  | { kind: "ok" }
  /** `notCaused` only from a repair: what was refused is not this change's doing. */
  | { kind: "blocked"; reason: string; notCaused?: boolean }
  | { kind: "asked"; question: AskedByStep }
  | { kind: "usage_limit" }
  | { kind: "timeout" }
  | { kind: "machine_fault"; message: string }
  // The checkout carries a key git would run, found by the scan in front of the staging. Its own
  // kind rather than an `error` carrying a sentence, because the pipeline owes it a different
  // answer: a person has to look at the tree, so the run is parked and the worktree is kept, where
  // an `error` from a model step is requeued and the tree destroyed (BP-506).
  /** `picture`: nothing is wrong with the checkout, and the agent put a picture of the task into the change. */
  | { kind: "tampered"; finding: string; message: string; picture?: boolean; repository?: string }
  /** `undeliverable`: something in what was to be pushed was refused, whichever step wrote it, so the next run starts over. */
  | { kind: "error"; message: string; undeliverable?: true };

export interface RunState {
  /** Whether any step has committed yet — an exit after one must not destroy the worktree. */
  committed: boolean;
  /**
   * Whether a commit was attempted and did not happen, which means work the agent wrote is in the
   * worktree and in no history. The `finally` that destroys the worktree is then the only thing
   * between that work and its removal, so this keeps it — for a refusal, where the
   * tree is also the evidence, and for the ordinary failures of `status`, `add`, `commit` and
   * `rev-parse`, where it is simply the one copy (BP-506).
   *
   * Where it stops, said rather than left to be discovered: a step that never reaches its commit —
   * a timeout, a usage limit, a block — does not set this, and the tree goes, as it did before.
   * Those are the agent failing rather than the commit failing, and the usage-limit case is
   * deliberately kept that way (the same machine runs the task again).
   */
  uncommittedWork: boolean;
  /** Every sha this run created, oldest first. The only thing that commits here is commitAll. */
  commits: string[];
  /** What has already reached the remote, so an interrupted run can say where the work is. */
  pushed: boolean;
  /** Somebody has taken what this run pushed off the branch since. */
  overtaken?: boolean;
  /**
   * The commit the last push sent, which is what a pull request of this run carries. Null when that
   * push got no answer and reading the remote did not settle it.
   */
  pushedCommit: string | null;
  prUrl: string;
  merged: boolean;
  /** The Merge step armed GitHub's auto-merge: the pull request merges once its required checks pass. */
  mergeQueued: boolean;
  summary: string;
  /** Every verdict a gate of this run gave, in order, whichever commit it judged: read them by commit. */
  checks: JudgedCheck[];
  /** A gate's context takes one result and a composed agent produces several; the last is the honest one. */
  lastResult: ExecutionResult;
}

export interface StepContext {
  worktreePath: string;
  worktreeDir: RecordedDir;
  checkoutGitDirs?: string[];
  skills?: readonly Skill[];
  noted?: (note: string) => Promise<void>;
  branch: string;
  task: ClaimedTask;
  executor: Executor;
  delivery: Delivery;
  commit: (message: string) => Promise<string>;
  /** After a commit is recorded, so that what throws here cannot read as the commit having failed. */
  treeChanged?: () => void;
  /** What the run has done to `.git` or the index flags, checked before anything is delivered (BP-794). */
  tampering: () => Promise<string | null>;
  state: RunState;
  timeoutMs: number;
  signal?: AbortSignal;
  onEvent?: (event: StreamEvent) => void;
  onCost?: (usd: number | undefined) => void;
  onContext?: (sent: SentTaskContext) => void;
  onPictures?: (given: GivenPicture[]) => void;
  onSkills?: (given: GivenSkill[]) => void;
  baseSha: string;
  /** The commit a continued run goes on from, or null for a run from base. */
  continuedFrom: string | null;
  /** The address of the pull request this run adds commits to. */
  corrects?: string;
  /** The files that pull request changed when the run began. */
  correctedFiles?: string[];
  failedCi?: string;
  runner: Runner;
  gitPath: string;
  /** Where this entry sits in the agent's sequence — two identical steps are not the same step */
  position?: number;
  /** The step is run again to repair what a check refused, which this quotes. */
  refused?: string;
  /** The files changed so far, where this step asked a question in an earlier run and goes on from there. */
  goesOnFrom?: string[];
  /** What the change carries that no agent may push, read just before the push. */
  refusedAtPush: () => Promise<string | null>;
  /** The same of the whole change, other people's commits included: a merge brings in all of it. */
  refusedAtMerge: () => Promise<string | null>;
}

/** The earlier work a continued run delivers beside its own: none when its start is in the base already. */
export function earlierWork(from: Pick<StepContext, "baseSha" | "continuedFrom">): string | null {
  return from.continuedFrom === from.baseSha ? null : from.continuedFrom;
}

/** The commit a run delivers. A continued run that added none still has the work it continued. */
export function newestCommit(commits: string[], from: Pick<StepContext, "baseSha" | "continuedFrom">): string {
  return commits[commits.length - 1] ?? earlierWork(from) ?? "";
}

/** A run that continued, and its agent added nothing to what the remote already has. */
export function changedNothing(continuedFrom: string, where = "the branch on the remote"): string {
  return `the agent changed nothing: ${where} already holds \`${continuedFrom.slice(0, 10)}\`, which this run continued from, and there is no commit to add to it`;
}

/**
 * A repository is left out only if everything this run would push there is already published or not
 * the worker's, and nothing of this run was delivered there yet. Null where the push goes on as
 * usual, aside if it must. `delivered` is the last condition failing: then the push is refused, since
 * the others would go on without a change that already has its branch or pull request.
 */
export async function leftOut(
  delivery: Pick<Delivery, "takenBy" | "holdsUnpublished">,
  worktree: { path: string } & Pick<StepContext, "baseSha" | "continuedFrom">,
  branch: string,
  state: Pick<RunState, "commits" | "pushedCommit" | "prUrl">,
): Promise<{ why: string; delivered: boolean } | null> {
  const earlier = earlierWork(worktree);
  if (earlier === null || state.commits.length > 0) return null;
  const why = await delivery.takenBy(worktree.path, branch, earlier, worktree.baseSha);
  if (!why || (await delivery.holdsUnpublished(worktree.path, branch, earlier, worktree.baseSha))) return null;
  return { why: `this run added nothing to \`${earlier.slice(0, 10)}\`, and ${why}`, delivered: state.pushedCommit !== "" || state.prUrl !== "" };
}

/** Whether only this clone has the worker's own commits the run continued from, so that a later run from base would drop them. */
export async function onlyHere(
  delivery: Pick<Delivery, "holdsUnpublished">,
  worktree: { path: string; tampering: () => Promise<string | null> } & Pick<StepContext, "baseSha" | "continuedFrom">,
  branch: string,
): Promise<boolean> {
  const earlier = earlierWork(worktree);
  if (earlier === null) return false;
  try {
    return (await worktree.tampering()) !== null || (await delivery.holdsUnpublished(worktree.path, branch, earlier, worktree.baseSha));
  } catch {
    return true;
  }
}

// A push or a merge that throws must not reach the pipeline's outer catch: that requeues and
// destroys the worktree, and after a failed push the worktree is the only copy of the work.
async function runWorkerAction(
  entry: SnapshotEntry,
  ctx: StepContext,
): Promise<StepOutcome> {
  try {
    return await deliver(entry, ctx);
  } catch (error) {
    return { kind: "error", message: pushFault(error), ...(isUndeliverable(error) ? { undeliverable: true } : {}) };
  }
}

async function deliver(
  entry: SnapshotEntry,
  ctx: StepContext,
): Promise<StepOutcome> {
  const tampered = await ctx.tampering();
  if (tampered) {
    const act = entry.key === "pull-request" ? "open a pull request" : entry.key;
    return { kind: "error", message: `refusing to ${act}: the checkout now has ${tampered}`, undeliverable: true };
  }
  switch (entry.key) {
    case "push": {
      const wrong = await unexpectedHistory(
        ctx.runner,
        ctx.gitPath,
        ctx.worktreePath,
        ctx.continuedFrom ?? ctx.baseSha,
        ctx.state.commits,
        ctx.continuedFrom !== null,
      );
      if (wrong)
        return { kind: "error", message: `refusing to push: ${wrong}`, undeliverable: true };
      const refused = await ctx.refusedAtPush();
      if (refused)
        return { kind: "error", message: `refusing to push: ${refused}`, undeliverable: true };
      const { continuedFrom } = ctx;
      // Before the push, which answers a commit already on the branch with success
      if (continuedFrom !== null && ctx.state.commits.length === 0) {
        const pushedBefore = ctx.state.pushedCommit === continuedFrom;
        if (!pushedBefore && earlierWork(ctx) === null) return { kind: "error", message: changedNothing(continuedFrom, "the base branch"), undeliverable: true };
        if (!pushedBefore && (await ctx.delivery.onRemote(ctx.worktreePath, ctx.branch, continuedFrom)))
          return { kind: "error", message: changedNothing(continuedFrom), undeliverable: true };
        const left = await leftOut(ctx.delivery, { ...ctx, path: ctx.worktreePath }, ctx.branch, ctx.state);
        if (left) return { kind: "error", message: `the agent changed nothing: ${left.why}`, undeliverable: true };
      }
      const commit = newestCommit(ctx.state.commits, ctx);
      try {
        await ctx.delivery.push(ctx.worktreePath, ctx.branch, commit, ctx.baseSha);
      } catch (error) {
        if (error instanceof UnansweredPushError) ctx.state.pushedCommit = null;
        if (error instanceof KeptHereError) ctx.state.overtaken = ctx.state.pushed;
        throw error;
      }
      ctx.state.pushed = true;
      ctx.state.pushedCommit = commit;
      if (ctx.corrects) ctx.state.prUrl = ctx.corrects;
      return { kind: "ok" };
    }

    case "pull-request":
      if (ctx.corrects) {
        return ctx.state.pushed ? { kind: "ok" } : { kind: "error", message: `no step before this one pushed to ${ctx.corrects}` };
      }
      ctx.state.prUrl = await ctx.delivery.openPr(
        ctx.worktreePath,
        ctx.branch,
        ctx.task,
        ctx.state.summary,
        describedOnPushedCommit(ctx.state),
      );
      return { kind: "ok" };

    case "merge":
      // agentProblems refuses this shape on save, but a snapshot taken before that rule existed
      // still has to fail loudly rather than merge nothing and report a delivery
      if (!ctx.state.prUrl) {
        return {
          kind: "error",
          message: "the merge step ran with no pull request to merge",
        };
      }
      const refused = await ctx.refusedAtMerge();
      if (refused) return { kind: "error", message: `refusing to merge: ${refused}` };
      const pushed = newestCommit(ctx.state.commits, ctx);
      if ((await ctx.delivery.merge(ctx.worktreePath, ctx.state.prUrl, pushed, ctx.signal)) === "queued") {
        ctx.state.mergeQueued = true;
      } else {
        ctx.state.merged = true;
      }
      return { kind: "ok" };

    default:
      return {
        kind: "error",
        message: `this worker implements no action named ${entry.key}`,
      };
  }
}

export function failedToMerge(entry: SnapshotEntry, outcome: StepOutcome): boolean {
  return Boolean(entry.deterministic) && entry.key === "merge" && outcome.kind === "error" && !outcome.message.includes(STOPPED_BEFORE_MERGE);
}

function laterGateKinds(ctx: ModelCall, entry: SnapshotEntry): string[] {
  const sequence = ctx.task.agent?.sequence ?? [];
  // Every check runs again after a repair, those before this step too
  if (ctx.refused) return sequence.filter((other) => other.kind === "gate").map((gate) => gate.gateKind ?? "");
  // indexOf finds the first entry that looks like this one, and a sequence may hold the same step
  // twice — the caller knows which position this is
  const at = ctx.position ?? sequence.indexOf(entry);
  if (at === -1 || sequence[at] !== entry) return [];
  return sequence
    .slice(at + 1)
    .filter((later) => later.kind === "gate")
    .map((later) => later.gateKind ?? "");
}

export function refusedOver(entry: SnapshotEntry, finding: string): StepOutcome {
  return { kind: "tampered", finding, message: `refusing to run ${entry.name}: the checkout now has ${finding}` };
}

export const STOPPED_IN_STEP: StepOutcome = { kind: "error", message: "the run was stopped during this step" };

export interface ModelCall
  extends Pick<
    StepContext,
    "worktreePath" | "worktreeDir" | "checkoutGitDirs" | "skills" | "noted" | "task" | "executor" | "timeoutMs" | "signal" | "onEvent" | "onCost" | "onContext" | "onPictures" | "onSkills" | "position" | "refused" | "goesOnFrom" | "correctedFiles" | "failedCi"
  > {
  repositories?: readonly WorktreeRef[];
}

/** Runs the agent and keeps what it says of its work in `states`. Null where it ended as a step should. */
export async function callModel(entry: SnapshotEntry, ctx: ModelCall, states: RunState[]): Promise<StepOutcome | null> {
  const outcome = await ctx.executor.execute({
    task: ctx.task,
    worktreePath: ctx.worktreePath,
    worktreeDir: ctx.worktreeDir,
    ...(ctx.repositories ? { repositories: ctx.repositories } : {}),
    checkoutGitDirs: ctx.checkoutGitDirs,
    skills: ctx.skills,
    noted: ctx.noted,
    signal: ctx.signal,
    onEvent: ctx.onEvent,
    onCost: ctx.onCost,
    onContext: ctx.onContext,
    onPictures: ctx.onPictures,
    onSkills: ctx.onSkills,
    brief: {
      provider: entry.provider,
      prompt: ctx.refused ? REPAIR_PROMPT : (entry.prompt ?? ""),
      capability: entry.capability ?? "read-only",
      model: entry.model ?? "",
      fallbackModel: entry.fallbackModel ?? "",
      timeoutMs: ctx.timeoutMs,
      laterChecks: laterGateKinds(ctx, entry),
      ...(wasSentBack(ctx.task) ? { sentBack: true } : {}),
      ...(ctx.refused ? { refused: ctx.refused } : {}),
      ...(ctx.goesOnFrom ? { goesOnFrom: ctx.goesOnFrom } : {}),
      ...(ctx.correctedFiles ? { correctedFiles: ctx.correctedFiles } : {}),
      ...(ctx.failedCi ? { failedCi: ctx.failedCi } : {}),
    },
  });

  if (outcome.kind === "usage_limit") return { kind: "usage_limit" };
  if (outcome.kind === "timeout") return { kind: "timeout" };
  if (outcome.kind === "machine_fault")
    return { kind: "machine_fault", message: outcome.message };
  if (outcome.kind === "tampered")
    return refusedOver(entry, outcome.finding);
  if (outcome.kind === "error")
    return { kind: "error", message: outcome.message };
  if (outcome.result.status === "not_caused" && ctx.refused) {
    return { kind: "blocked", reason: outcome.result.blockedReason || outcome.result.summary, notCaused: true };
  }
  const stopped = stoppedForAPerson(outcome.result, entry, ctx.position);
  if (stopped) return stopped;

  // An agent told to end can still exit 0 with a result, and what it wrote is half of a step
  if (ctx.signal?.reason instanceof StoppedByPerson) return STOPPED_IN_STEP;
  if (entry.capability === "plan") return planToApprove(outcome.result, entry, ctx.position, ctx.task);

  for (const state of states) {
    // A repair speaks of its own few lines, and the summary describes the whole change
    if (ctx.refused) {
      state.summary = [state.summary, outcome.result.summary].filter(Boolean).join("\n\n");
    } else {
      state.summary = outcome.result.summary || state.summary;
      state.lastResult = outcome.result;
    }
  }
  return null;
}

/** One position in the sequence: a call to the model, or something the worker does itself. */
export async function runStep(
  entry: SnapshotEntry,
  ctx: StepContext,
): Promise<StepOutcome> {
  if (entry.deterministic) return runWorkerAction(entry, ctx);
  if (planIsApproved(entry, ctx.task)) return { kind: "ok" };

  // A step is the next confinement, and what the one before it left behind can have replaced the
  // worktree itself (BP-804) — so the same check a gate and a delivery get, before the spawn.
  const tampered = await ctx.tampering();
  if (tampered) return refusedOver(entry, tampered);

  const stopped = await callModel(entry, ctx, [ctx.state]);
  if (stopped) return stopped;

  // Only a step that could write has anything to commit. A commit that fails is the step's failure:
  // letting it throw would reach the pipeline's outer catch, which destroys the worktree holding the
  // only copy of the work.
  if (entry.capability === "edit") {
    let sha = "";
    try {
      sha = await ctx.commit(
        `${ctx.task.taskKey}: ${entry.name.toLowerCase()}`,
      );
      if (sha) ctx.state.commits.push(sha);
      // Sticky, not overwritten: a later edit step that finds nothing to commit must not erase what
      // an earlier one already did.
      ctx.state.committed = ctx.state.committed || sha !== "";
    } catch (error) {
      // Set before anything is returned, and for every failure rather than the refusal alone: what
      // the agent wrote is in the worktree and in no history, whichever call threw.
      ctx.state.uncommittedWork = true;
      if (error instanceof TamperedCheckoutError || error instanceof PictureInChangeError) {
        return { kind: "tampered", finding: error.finding, message: error.message, ...(error instanceof PictureInChangeError ? { picture: true } : {}) };
      }
      return { kind: "error", message: String(error) };
    }
    if (sha) {
      try {
        ctx.treeChanged?.();
      } catch (error) {
        return { kind: "error", message: String(error) };
      }
    }
  }

  return { kind: "ok" };
}
