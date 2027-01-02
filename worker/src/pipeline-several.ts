import { dirname } from "path";
import { gateCommandsOf, gateConfigFault, usesOwnCommands } from "./gates/gate-commands.js";
import { refusedAtPush } from "./gates/protected-paths.js";
import { noteMovedBase } from "./base-moved.js";
import { createBudget } from "./budget.js";
import { commitAll, TamperedCheckoutError } from "./commit.js";
import { branchFor, WORKER_BRANCH_SLUG } from "./decisions.js";
import { Delivery, pushFault, UnansweredPushError } from "./delivery.js";
import { Runner } from "./exec.js";
import { WorktreeRef } from "./executor.js";
import { WorkerConfig } from "./config.js";
import { ignoredFiles } from "./hidden-files.js";
import {
  askOfBase,
  AtStop,
  EMPTY_RESULT,
  fitDetail,
  gateCapFor,
  faultOf,
  hitUsageLimit,
  keptNote,
  keptWorktree,
  mergeFaultOf,
  MIN_ENTRY_MS,
  noCommitAtStop,
  passOver,
  phaseFor,
  onlyEarlierAtStop,
  pushJudgedFrom,
  PipelineDeps,
  pullRequestAtStop,
  quietly,
  refuseWorktree,
  releaseIfAborted,
  resolveStatusIds,
  RunDisposition,
  shortFault,
  unfinishedWork,
  vetBeforeGate,
  whatLanded,
} from "./pipeline.js";
import { unexpectedHistory } from "./provenance.js";
import { filesAfterAQuestion, questionText, stoppedForAPerson } from "./question.js";
import { besideRefusal, redOnBaseDetail } from "./red-on-base.js";
import { createRunCost } from "./run-cost.js";
import { describedOnPushedCommit, onTheRemote, recordFor, toldOfTheRemote } from "./run-record.js";
import { StoppedByPerson } from "./run-stops.js";
import { scrub } from "./scrub.js";
import { changedNothing, earlierWork, failedToMerge, leftOut, newestCommit, onlyHere, RunState, STOPPED_IN_STEP } from "./steps.js";
import { StreamEvent } from "./stream.js";
import { PictureInChangeError } from "./picture-leak.js";
import { GivenPicture } from "./pictures.js";
import { SentTaskContext } from "./task-context.js";
import { OutcomeKind } from "./telemetry.js";
import { gitArgs, localGitEnv, requireGitPath } from "./git-safety.js";
import { pinGit } from "./worktree-pin.js";
import { BaseAccess, startOf, Workspace, Worktree } from "./workspace.js";
import { ClaimedTask, JudgedCheck, SnapshotEntry } from "./types.js";
import { StepOutcome } from "./steps.js";

/**
 * One repository of a project that lists several, as a run in all of them needs it: where it is
 * (`config.repoPath` and `config.worktreeRoot` are this checkout's own), and the pieces that were
 * built for it.
 */
export interface RepositoryRunDeps {
  /** The board's own id for it, which a record names it by. */
  id: string;
  /** What the board calls it. Server-supplied, so it is cleaned before it reaches a comment. */
  name: string;
  /** The server's address for it, which is what its visibility is asked of; never the checkout's own config. */
  remote: string;
  config: WorkerConfig;
  workspace: Workspace;
  base?: BaseAccess;
  /** What `PipelineDeps.startFrom` is, for this repository. */
  startFrom?: string;
  createDelivery: (runner: Runner, baseBranch?: string) => Delivery;
}

export interface SeveralRepositoriesDeps
  extends Omit<PipelineDeps, "workspace" | "base" | "startFrom" | "createDelivery" | "quarantineProject"> {
  /** Every repository of the project, the primary first. `config` above is the project's. */
  repositories: RepositoryRunDeps[];
  /**
   * Stops this machine claiming for the project, on the checkout that is the problem. The index is
   * the repository's place in `repositories`, which is what tells the caller which path to name.
   */
  quarantineCheckout: (projectId: string, repositoryIndex: number, reason: string, repair?: string) => void;
}

// What a run keeps for one repository. The state is the single-repository run's own, so the same
// steps, the same commit bookkeeping and the same words describe it.
interface Leg {
  repo: RepositoryRunDeps;
  label: string;
  worktree: Worktree;
  delivery: Delivery;
  state: RunState;
  /** The branch this run's work is on where the usual one was taken. */
  savedTo: string;
  /** Why this repository is not delivered with the others: see `leftOut`. */
  leftOut: string;
  /** What this run delivered here has since been replaced by somebody, and it has nothing newer. */
  overtaken: boolean;
  ignoredBeforeSteps: Awaited<ReturnType<typeof ignoredFiles>>;
}

const GENERIC_SUMMARY =
  "This is one part of a task that changed several repositories. Its description is limited to this repository's own part because not every repository of the task is known to be public.";

const MAX_LABEL = 100;
// A name is member-writable and ends up in a board comment: one line, no backtick to close a span
function labelFor(name: string): string {
  const clean = name.replace(/[\u0000-\u001f\u007f\u2028\u2029`]+/g, " ").replace(/\s+/g, " ").trim();
  return clean.slice(0, MAX_LABEL) || "repository";
}

function deliveryOf(repo: RepositoryRunDeps, worktree: Worktree, runner: Runner): Delivery {
  const delivery = repo.createDelivery(runner, repo.config.baseBranch);
  return worktree.continuedFrom === null ? delivery : delivery.continuing(worktree.continuedFrom);
}

function lastCommitOf(leg: Leg): string {
  return newestCommit(leg.state.commits, leg.worktree);
}

/** A repository with something to judge and deliver: this run's commits, or those it continued. */
function hasWork(leg: Leg): boolean {
  return leg.state.committed || (earlierWork(leg.worktree) !== null && !leg.leftOut);
}

type Ending = {
  outcome: OutcomeKind;
  detail?: string;
  reason?: string;
  keep?: boolean;
  report: () => Promise<void>;
  disposition?: RunDisposition;
};

/**
 * One run of one task across every repository of its project: a worktree in each, the agent may write
 * in all of them, and nothing is delivered unless every repository passed.
 *
 * Separate from `runTask` on purpose. That one is the single-repository run, proven over many
 * attempts, and it keeps its own words, outcomes and tests; this one reuses what it can (the failure
 * of a worktree, the vetting before a gate, the commit, the unfinished-work check) and is only
 * reached for a project that lists several repositories.
 *
 * What it holds to, from the review of the plan:
 * - after every write, the tamper, commit-scan, unfinished-work and ignored-file checks run on EVERY
 *   worktree, including the ones the agent did not mean to touch: a confined step can write in all
 *   of them, and a check that skipped one would be a hole in it;
 * - steps run entry by entry across the repositories, never repository by repository, so a gate
 *   failing in the second repository is known before anything of the first is pushed;
 * - nothing is pushed unless every repository's checks passed first, and a refused change is never
 *   pushed at all;
 * - a repository the agent did not change is checked for tampering and then left alone: it gets no
 *   gate, no push and no pull request.
 *
 * Not yet, and said so on the board when it matters: a refused change is not offered for a person's
 * decision (that marker is one worktree), and the review gate reads one repository's diff at a time.
 */
export async function runTaskInRepositories(
  deps: SeveralRepositoriesDeps,
  task: ClaimedTask,
): Promise<RunDisposition> {
  const { config, executor, telemetry } = deps;
  const now = deps.now ?? Date.now;
  const branch = branchFor(task.taskKey);

  const enter = (phase: ReturnType<typeof phaseFor>): void => telemetry?.emit({ phase, taskKey: task.taskKey });

  const startedAt = now();
  const cost = createRunCost();
  let reached = () => onTheRemote([]);
  let stoppedAtMerge = false;
  let taskContext: SentTaskContext | undefined;
  const onContext = (sent: SentTaskContext): void => {
    taskContext = sent;
  };
  const pictures = new Map<string, GivenPicture>();
  const onPictures = (given: GivenPicture[]): void => {
    for (const picture of given) pictures.set(picture.fileId, picture);
  };
  const settle = (outcome: OutcomeKind, detail?: string, reason?: string): void => {
    telemetry?.emit(
      detail === undefined
        ? { outcome, taskKey: task.taskKey }
        : { outcome, taskKey: task.taskKey, detail: fitDetail(scrub(detail)) },
    );
    deps.recordRun(
      task.projectId,
      recordFor(task, outcome, scrub(detail ?? ""), startedAt, now(), cost.usd, reason ? scrub(reason) : undefined, {
        costReported: cost.reported,
        ...reached(),
        stoppedAtMerge,
        taskContext,
        pictures: pictures.size || undefined,
      }),
    );
  };
  const onEvent = (event: StreamEvent): void => telemetry?.emitEvent(event);

  enter("claiming");

  let statusIds;
  try {
    statusIds = await resolveStatusIds(deps.api, deps.boardColumns, task.projectId);
  } catch (error) {
    await quietly(() =>
      deps.api.comment(task.projectId, task.taskId, scrub(`The worker stopped working on the task: ${String(error)}`)),
    );
    await quietly(() => deps.api.release(task.projectId, task.taskId, { refund: false }));
    settle("released", "the board could not route the outcome");
    return;
  }
  const reporter = deps.createReporter(deps.api, statusIds);

  const reportStop = async (by: string, work: string): Promise<void> => {
    settle("stopped", `stopped by ${by}`);
    await reporter.stopped(task, by, work);
  };

  // Every worktree, or none. A failure part of the way destroys what was made and is refused exactly
  // as the single-repository run refuses it, quarantining the checkout that failed.
  const made: { repo: RepositoryRunDeps; worktree: Worktree }[] = [];
  const destroyAll = async (): Promise<void> => {
    for (const repo of deps.repositories) await quietly(() => repo.workspace.destroy(task.taskKey));
  };
  try {
    enter("worktree");
    for (const repo of deps.repositories) {
      made.push({
        repo,
        worktree: await repo.workspace.create(task.taskKey, WORKER_BRANCH_SLUG, {
          startFrom: repo.startFrom,
          onKept: (kept) => reporter.noted(task, `${labelFor(repo.name)}: ${keptNote(kept)}`),
        }),
      });
    }
  } catch (error) {
    if (deps.signal?.aborted) {
      await destroyAll();
      if (await releaseIfAborted(deps, reporter, task, "", { onStop: (by) => reportStop(by, noCommitAtStop(deps.repositories.some((repo) => repo.startFrom !== undefined))) })) return;
    }
    const failing = made.length;
    return refuseWorktree(error, {
      task,
      reporter,
      settle,
      destroy: destroyAll,
      quarantine: (reason, repair) => deps.quarantineCheckout(task.projectId, failing, reason, repair),
      logError: deps.logError,
    });
  }

  // One runner holding every pin: each call is made with the worktree it is about as its cwd, which is
  // what selects the git dir it is pinned to (BP-794).
  const runner = pinGit(deps.runner, () => made.map((m) => m.worktree.pin));
  const legs: Leg[] = made.map(({ repo, worktree }) => ({
    repo,
    label: labelFor(repo.name),
    worktree,
    delivery: deliveryOf(repo, worktree, runner),
    state: {
      committed: false,
      uncommittedWork: false,
      commits: [],
      pushed: false,
      pushedCommit: "",
      prUrl: "",
      merged: false,
      mergeQueued: false,
      summary: "",
      checks: [],
      lastResult: EMPTY_RESULT,
    },
    savedTo: "",
    leftOut: "",
    overtaken: false,
    ignoredBeforeSteps: { kind: "listed", files: new Map<string, string>() },
  }));

  reached = () => onTheRemote(legs.map((leg) => ({ ...leg.state, repositoryId: leg.repo.id })));

  const pushedSoFar = () => toldOfTheRemote(reached(), branch, (id) => legs.find((leg) => leg.repo.id === id)?.label ?? "a repository");

  let keepWorktrees = false;
  const where = (): string =>
    legs.map((leg) => `${leg.label}: \`${leg.worktree.path}\``).join("; ");
  const kept = (): string => `\n\nThe worktrees are kept on the worker host, with what this run wrote, until the next attempt on this task rebuilds them: ${where()}`;
  const landed = (): string =>
    legs
      .map((leg) => whatLanded(leg.state, branch).replace(/^: /, ""))
      .map((text, index) => (text ? `${legs[index].label} ${text}` : ""))
      .filter(Boolean)
      .map((text, index) => (index === 0 ? `: ${text}` : text))
      .join("; ");
  const notPushed = (): string => {
    const stuck = legs.filter((leg) => leg.state.committed && !leg.state.pushed);
    return stuck.length ? `What the run committed in ${stuck.map((leg) => leg.label).join(", ")} is not pushed` : "";
  };
  const unpushed = (): string => (notPushed() ? `\n\n${notPushed()}${kept()}` : "");
  const atStop = (): AtStop => ({ settle: legs.some((leg) => leg.state.pushedCommit !== "") ? settle : undefined, onStop });
  const end = async (ending: Ending): Promise<RunDisposition> => {
    if (ending.keep) keepWorktrees = true;
    settle(ending.outcome, ending.detail, ending.reason);
    await ending.report();
    return ending.disposition;
  };

  // All of them or none, as the Push step: half of one change on the usual branches helps nobody
  let mergeFault = "";
  const onStop = async (by: string): Promise<void> => {
    let active = legs.filter(hasWork);
    const own = active.filter((leg) => leg.state.committed);
    const named = (some: Leg[]) => some.map((leg) => leg.label).join(", ");
    const onBranch = (what: string, some: Leg[]) => (some.length > 0 ? `${what} on the branch \`${branch}\` in ${named(some)}.` : "");
    const standing = pullRequestAtStop(legs.map((leg) => leg.state.prUrl).filter(Boolean), mergeFault);
    const pushedNone = active.every((leg) => leg.state.pushedCommit === "");
    const unsaved = own.length === 0 && pushedNone && (await Promise.all(active.map((leg) => onlyHere(leg.delivery, leg.worktree, branch)))).includes(true);
    const uncommitted = own.length === 0 && legs.some((leg) => leg.state.uncommittedWork);
    if (own.length === 0 && !unsaved && (pushedNone || active.every((leg) => leg.state.pushed))) {
      keepWorktrees = uncommitted;
      const keeping = keepWorktrees ? kept() : "";
      if (!pushedNone) await reportStop(by, onlyEarlierAtStop(`\`${branch}\` in ${named(active)}`, standing, keeping));
      else await reportStop(by, keeping ? `Nothing had been committed.${keeping}` : noCommitAtStop(legs.some((leg) => leg.worktree.continuedFrom !== null)));
      return;
    }
    let refusal: string | null;
    let tampered: string | null = null;
    try {
      tampered = await tamperingAnywhere();
      refusal = tampered ? `refusing to push: the checkout now has ${tampered}` : await pushAll(active, false);
    } catch (error) {
      refusal = shortFault(String(error));
    }
    active = active.filter(hasWork);
    const earlier = active.filter((leg) => !leg.state.committed);
    const left = legs.filter((leg) => leg.leftOut && !leg.state.committed).map((leg) => ` ${leftOutNote(leg)}`).join("");
    if (active.length === 0) {
      keepWorktrees = false;
      await reportStop(by, `It had committed nothing of its own.${left}${standing}`);
      return;
    }
    if (refusal === null) {
      keepWorktrees = uncommitted;
      await reportStop(
        by,
        `${[onBranch("What it had committed is", own), onBranch("The commits it continued from are", earlier)].filter(Boolean).join(" ")}${left}${standing}${uncommitted ? kept() : " Anything the step under way had not committed is gone."}`,
      );
      return;
    }
    keepWorktrees = uncommitted || tampered !== null || !active.every((leg) => leg.savedTo || leg.overtaken);
    const aside = active.filter((leg) => leg.savedTo);
    const told = aside.length > 0 && aside.every((leg) => refusal.includes(`${leg.label} \`${leg.savedTo}\``));
    const each = told ? "" : `\n\n${(await Promise.all(active.map(async (leg) => `- ${leg.label}: ${await whereAtStop(leg)}`))).join("\n")}`;
    await reportStop(
      by,
      `${own.length ? "What it had committed was" : "The commits it continued from were"} not all pushed to the usual branches: ${refusal.replace(/\.?$/, ".")}${left}${standing}${each}${keepWorktrees ? kept() : ""}`,
    );
  };
  const leftOutNote = (leg: Leg): string => `${leg.label} is left out: ${shortFault(leg.leftOut, 2)}.`;
  const whereAtStop = async (leg: Leg): Promise<string> => {
    if (leg.savedTo) return `on the branch \`${leg.savedTo}\``;
    if (leg.overtaken) return `an earlier step pushed it to \`${branch}\`, which somebody has changed since`;
    const { pushedCommit } = leg.state;
    if (pushedCommit === null) return `the worker could not confirm the push, so \`${branch}\` may or may not have it`;
    if (!pushedCommit) {
      const there = !leg.state.committed && (await leg.delivery.onRemote(leg.worktree.path, branch, lastCommitOf(leg)).catch(() => false));
      return there ? `the commits it continued from are on the branch \`${branch}\`` : "not pushed";
    }
    return pushedCommit === lastCommitOf(leg)
      ? `on the branch \`${branch}\``
      : `an earlier commit is on the branch \`${branch}\`, the last one is not pushed`;
  };

  // Whatever the agent could write in any worktree, in any of them: asked of all, every time
  const tamperingAnywhere = async (): Promise<string | null> => {
    for (const leg of legs) {
      const tampered = await leg.worktree.tampering();
      if (tampered) return `${leg.label}: ${tampered}`;
    }
    return null;
  };

  const budget = createBudget(config.runCeilingMs, now);
  const onOwnCommands = usesOwnCommands(gateCommandsOf(config));

  try {
    for (const leg of legs) leg.ignoredBeforeSteps = await ignoredFiles(runner, deps.gitPath, leg.worktree.path);
    const anyMerged = (): boolean => legs.some((leg) => leg.state.merged || leg.state.mergeQueued);

    // Every repository or none: a gate runs only where the agent changes something, so a `./gradlew` one
    // of them lacks says nothing about this task
    const configFaults = legs.map((leg) => gateConfigFault(task.agent.sequence, gateCommandsOf(config), leg.worktree.path));
    const configFault = configFaults.every(Boolean) ? configFaults[0] : null;
    if (configFault) {
      settle("failed", configFault);
      await reporter.settingsFault(task, configFault);
      return "settings-fault";
    }

    for (const [position, entry] of task.agent.sequence.entries()) {
      if (await releaseIfAborted(deps, reporter, task, landed(), atStop())) return;

      if (budget.exhausted() || budget.remaining() < MIN_ENTRY_MS) {
        settle("requeued", "the run hit its ceiling");
        await reporter.requeued(
          task,
          `the run hit its ceiling of ${config.runCeilingMs}ms before reaching ${entry.name}`,
        );
        return;
      }

      enter(phaseFor(entry));

      if (entry.kind === "step") {
        const outcome = entry.deterministic
          ? await deliver(entry)
          : await modelStep(entry, position);
        stoppedAtMerge = failedToMerge(entry, outcome) && legs.some((leg) => leg.state.prUrl);

        mergeFault = mergeFaultOf(entry, outcome);
        if (outcome.kind !== "ok" && legs.some((leg) => leg.state.committed || leg.state.uncommittedWork)) {
          keepWorktrees = true;
        }
        if (!anyMerged() && (await releaseIfAborted(deps, reporter, task, landed(), atStop()))) return;

        const ended = await settleStep(outcome, entry);
        if (ended !== undefined) return ended.disposition;
      } else {
        const ended = await gateEntry(entry, position);
        if (ended !== undefined) return ended.disposition;
      }

      // After every step that could write, and in every worktree: an unclean tree poisons everything
      // after it, and the agent could have written in any of them
      if (entry.kind !== "step" || entry.capability !== "edit") continue;
      for (const leg of legs) {
        const leftover = await unfinishedWork(runner, deps.gitPath, leg.worktree.path, leg.worktree.baseSha, onOwnCommands ? leg.ignoredBeforeSteps : undefined);
        if (leftover) {
          return (
            await end({
              outcome: "failed",
              detail: `${entry.name} left a worktree unclean`,
              keep: true,
              report: () =>
                reporter.failed(
                  task,
                  `${entry.name} left the ${leg.label} worktree unclean, so anything after it would judge a tree that is not what was committed:\n\n${leftover}\n\n${pushedSoFar()}${kept()}`,
                ),
            })
          );
        }
      }
    }

    if (!anyMerged() && (await releaseIfAborted(deps, reporter, task, landed(), atStop()))) return;

    const delivered = legs.filter((leg) => leg.state.prUrl);
    const urls = delivered.map((leg) => leg.state.prUrl).join(", ");
    const summary = legs.find((leg) => leg.state.summary)?.state.summary ?? "";
    if (delivered.length > 0 && delivered.every((leg) => leg.state.merged)) {
      settle("merged");
      await reporter.merged(task, urls, summary);
    } else {
      settle("delivered", urls);
      const queued = delivered.length > 0 && delivered.every((leg) => leg.state.merged || leg.state.mergeQueued);
      await reporter.delivered(task, urls, summary, queued);
    }
  } catch (error) {
    if (
      !legs.some((leg) => leg.state.merged || leg.state.mergeQueued) &&
      deps.signal?.reason instanceof StoppedByPerson &&
      (await releaseIfAborted(deps, reporter, task, "", atStop()))
    ) {
      return;
    }
    const keeping = legs.some((leg) => leg.state.committed || leg.state.uncommittedWork);
    if (keeping) keepWorktrees = true;
    settle("requeued", "the worker hit an unexpected error");
    await reporter.requeued(
      task,
      `the worker hit an unexpected error: ${String(error)}${keeping ? keptWorktree(where()) : ""}`,
    );
  } finally {
    if (!keepWorktrees) await destroyAll();
  }

  // A step the agent runs in every worktree at once: confined to all of them, told where each is
  async function modelStep(entry: SnapshotEntry, position: number): Promise<StepOutcome> {
    const tampered = await tamperingAnywhere();
    if (tampered) {
      return { kind: "tampered", finding: tampered, message: `refusing to run ${entry.name}: the checkout now has ${tampered}` };
    }
    const repositories: WorktreeRef[] = legs.map((leg) => ({
      name: leg.label,
      path: leg.worktree.path,
      dir: leg.worktree.dir,
    }));
    const sequence = task.agent.sequence;
    const later = sequence
      .slice(position + 1)
      .filter((next) => next.kind === "gate")
      .map((next) => next.gateKind ?? "");

    const outcome = await executor.execute({
      task,
      worktreePath: legs[0].worktree.path,
      worktreeDir: legs[0].worktree.dir,
      repositories,
      checkoutGitDirs: legs.map((leg) => dirname(dirname(leg.worktree.pin.gitDir))),
      signal: deps.signal,
      onEvent,
      onCost: cost.add,
      onContext,
      onPictures,
      brief: {
        provider: entry.provider,
        prompt: entry.prompt ?? "",
        capability: entry.capability ?? "read-only",
        model: entry.model ?? "",
        fallbackModel: entry.fallbackModel ?? "",
        timeoutMs: budget.forEntry(config.taskTimeoutMs),
        laterChecks: later,
      },
    });

    if (outcome.kind === "usage_limit") return { kind: "usage_limit" };
    if (outcome.kind === "timeout") return { kind: "timeout" };
    if (outcome.kind === "machine_fault") return { kind: "machine_fault", message: outcome.message };
    if (outcome.kind === "tampered") {
      return { kind: "tampered", finding: outcome.finding, message: `refusing to run ${entry.name}: the checkout now has ${outcome.finding}` };
    }
    if (outcome.kind === "error") return { kind: "error", message: outcome.message };
    const stopped = stoppedForAPerson(outcome.result, entry, position);
    if (stopped) return stopped;
    if (deps.signal?.reason instanceof StoppedByPerson) return STOPPED_IN_STEP;

    for (const leg of legs) {
      leg.state.summary = outcome.result.summary || leg.state.summary;
      leg.state.lastResult = outcome.result;
    }

    if (entry.capability === "edit") {
      // Every repository is committed, or the step fails: what the agent wrote is in the trees and in
      // no history until each commit has happened
      const changed: Leg[] = [];
      for (const leg of legs) {
        try {
          const tamperedNow = await leg.worktree.tampering();
          if (tamperedNow) throw new TamperedCheckoutError(tamperedNow);
          const sha = await commitAll(
            runner,
            deps.gitPath,
            leg.worktree.path,
            `${task.taskKey}: ${entry.name.toLowerCase()}`,
            leg.worktree.commitIdentity,
            leg.worktree.baseSha,
            onOwnCommands ? leg.ignoredBeforeSteps : undefined,
            [...pictures.values()],
            startOf(leg.worktree),
          );
          if (sha) {
            await leg.worktree.recordCommit(sha);
            leg.state.commits.push(sha);
            changed.push(leg);
          }
          leg.state.committed = leg.state.committed || sha !== "";
        } catch (error) {
          for (const each of legs) each.state.uncommittedWork = true;
          if (error instanceof TamperedCheckoutError || error instanceof PictureInChangeError) {
            return { kind: "tampered", finding: error.finding, message: `${leg.label}: ${error.message}` };
          }
          return { kind: "error", message: `${leg.label}: ${String(error)}` };
        }
      }
      // After every commit has happened, so that what throws here cannot read as one having failed
      if (onOwnCommands) {
        for (const leg of changed) {
          try {
            leg.worktree.emptyGateHome();
          } catch (error) {
            return { kind: "error", message: `${leg.label}: ${String(error)}` };
          }
        }
      }
    }
    return { kind: "ok" };
  }

  // The worker's own steps. Each looks at every repository first and acts after, so a refusal in the
  // last one leaves the first untouched.
  async function deliver(entry: SnapshotEntry): Promise<StepOutcome> {
    try {
      const active = legs.filter(hasWork);
      const tampered = await tamperingAnywhere();
      if (tampered) {
        const act = entry.key === "pull-request" ? "open a pull request" : entry.key;
        return { kind: "error", message: `refusing to ${act}: the checkout now has ${tampered}` };
      }

      switch (entry.key) {
        case "push": {
          if (active.length === 0) return { kind: "error", message: "refusing to push: the agent changed no repository" };
          const refusal = await pushAll(active);
          return refusal === null ? { kind: "ok" } : { kind: "error", message: refusal };
        }

        case "pull-request": {
          if (active.length === 0) return { kind: "error", message: "refusing to open a pull request: the agent changed no repository" };
          const privacy = await visibilityOf();
          for (const leg of active) {
            // The agent writes one summary about all of its work, and it has read every repository of
            // the run, whether or not it changed one. A description is as public as its repository, so
            // one that is not known to be private carries the summary only when every other repository
            // of the run is known to be public: otherwise there may be prose about a private one in it.
            const mayCarryProse = privacy.get(leg) === true || legs.every((other) => other === leg || privacy.get(other) === false);
            const summary = mayCarryProse ? leg.state.summary : GENERIC_SUMMARY;
            try {
              leg.state.prUrl = await leg.delivery.openPr(leg.worktree.path, branch, task, summary, describedOnPushedCommit(leg.state));
            } catch (error) {
              return { kind: "error", message: `${leg.label}: ${String(error)}` };
            }
          }
          await listRelated(active, privacy);
          for (const leg of active) {
            await noteMovedBase({
              base: leg.repo.base,
              baseBranch: leg.repo.config.baseBranch,
              baseSha: leg.worktree.baseSha,
              changedFiles: async () => (await deps.collectDiff(runner, leg.worktree.path, leg.worktree.baseSha)).changedFiles,
              delivery: leg.delivery,
              worktreePath: leg.worktree.path,
              prUrl: leg.state.prUrl,
              failed: async (message) => {
                if (!deps.signal?.aborted) await quietly(() => reporter.noted(task, message));
              },
            });
          }
          return { kind: "ok" };
        }

        case "merge": {
          const open = active.filter((leg) => leg.state.prUrl);
          if (open.length === 0) {
            return { kind: "error", message: "the merge step ran with no pull request to merge" };
          }
          for (const leg of open) {
            // Once one is merged the rest follow: a stop there would leave half of one change on the base
            const landing = open.some((each) => each.state.merged || each.state.mergeQueued);
            try {
              if ((await leg.delivery.merge(leg.worktree.path, leg.state.prUrl, lastCommitOf(leg), landing ? undefined : deps.signal)) === "queued") {
                leg.state.mergeQueued = true;
                continue;
              }
            } catch (error) {
              const done = open.filter((each) => each.state.merged).map((each) => each.label);
              const queued = open.filter((each) => each.state.mergeQueued).map((each) => each.label);
              const left = open.filter((each) => !each.state.merged && !each.state.mergeQueued).map((each) => each.label);
              const armed = queued.length > 0 ? ` Auto-merge armed: ${queued.join(", ")}.` : "";
              return {
                kind: "error",
                message: `${leg.label}: ${String(error)}\n\nMerged: ${done.join(", ") || "none"}.${armed} Not merged: ${left.join(", ")}. Merging stopped at the first refusal and nothing was rolled back.`,
              };
            }
            leg.state.merged = true;
          }
          return { kind: "ok" };
        }

        default:
          return { kind: "error", message: `this worker implements no action named ${entry.key}` };
      }
    } catch (error) {
      return { kind: "error", message: String(error) };
    }
  }

  // Only when it is so in every repository: one that changed still has its others to deliver beside it
  async function nothingToAdd(active: Leg[]): Promise<string> {
    const reasons: string[] = [];
    for (const leg of active) {
      const { continuedFrom } = leg.worktree;
      if (continuedFrom === null || leg.state.commits.length > 0) return "";
      if (!(await leg.delivery.onRemote(leg.worktree.path, branch, continuedFrom))) return "";
      reasons.push(`${leg.label}: ${changedNothing(continuedFrom)}`);
    }
    return reasons.join("; ");
  }

  /** Why the changes were not all pushed to the usual branches, or null once they are. */
  async function pushAll(working: Leg[], inPushStep = true): Promise<string | null> {
    const refusals: [leg: Leg, reason: string][] = [];
    const listed = (all: typeof refusals) => all.map(([leg, reason]) => `${leg.label}: ${shortFault(reason, all.length)}`).join("; ");
    const overtaken: typeof refusals = [];
    for (const leg of working) {
      try {
        const left = await leftOut(leg.delivery, leg.worktree, branch, leg.state);
        leg.leftOut = left && !left.delivered ? left.why : "";
        leg.overtaken = left?.delivered ?? false;
        if (left?.delivered) overtaken.push([leg, left.why]);
      } catch (error) {
        return `refusing to push anything: ${listed([[leg, String(error)]])}`;
      }
    }
    const active = working.filter((leg) => hasWork(leg) && !leg.overtaken);
    const left = working.filter((leg) => leg.leftOut);
    if (active.length === 0) return `the agent changed nothing: ${listed([...left.map((leg): [Leg, string] => [leg, leg.leftOut]), ...overtaken])}`;
    if (inPushStep && left.length > 0 && !deps.signal?.aborted) await quietly(() => reporter.noted(task, left.map(leftOutNote).join("\n\n")));
    for (const leg of active) {
      const wrong = await unexpectedHistory(runner, deps.gitPath, leg.worktree.path, startOf(leg.worktree), leg.state.commits, leg.worktree.continuedFrom !== null);
      if (wrong) refusals.push([leg, wrong]);
      const refused = wrong ? null : refusedAtPush(await deps.collectDiff(runner, leg.worktree.path, await pushJudgedFrom(leg.delivery, leg.worktree, branch)));
      if (refused) refusals.push([leg, refused]);
    }
    if (refusals.length > 0) return `refusing to push anything: ${listed(refusals)}`;
    const unchanged = inPushStep ? await nothingToAdd(active) : "";
    if (unchanged) return unchanged;

    const taken = [...overtaken];
    for (const leg of active) {
      try {
        const why = await leg.delivery.takenBy(leg.worktree.path, branch, lastCommitOf(leg), leg.worktree.baseSha);
        if (why) taken.push([leg, why]);
      } catch (error) {
        return `refusing to push anything: ${listed([[leg, String(error)]])}`;
      }
    }
    if (taken.length > 0) return `${await saveAside(active, inPushStep)} ${listed(taken)}.`;

    for (const leg of active) {
      const commit = lastCommitOf(leg);
      try {
        await leg.delivery.push(leg.worktree.path, branch, commit, leg.worktree.baseSha);
      } catch (error) {
        if (error instanceof UnansweredPushError) leg.state.pushedCommit = null;
        return listed([[leg, pushFault(error)]]);
      }
      leg.state.pushed = true;
      leg.state.pushedCommit = commit;
    }
    return null;
  }

  // All of them aside, or the run would leave half of one change on the usual branches
  async function saveAside(active: Leg[], inPushStep: boolean): Promise<string> {
    const saved: string[] = [];
    const lost: string[] = [];
    for (const leg of active) {
      try {
        leg.savedTo = await leg.delivery.pushAside(leg.worktree.path, branch, lastCommitOf(leg), leg.worktree.baseSha);
        saved.push(`${leg.label} \`${leg.savedTo}\``);
      } catch (error) {
        lost.push(`${leg.label} (${String(error).slice(0, 200)})`);
      }
    }
    return [
      saved.length > 0 ? `This run's work is on other branches, with no pull request opened from them: ${saved.join(", ")}. Delete a branch once nobody needs it; without \`${branch}\` a later run uses that name again.` : "",
      lost.length > 0 ? `It could not be pushed under another name in ${lost.join(", ")}.` : "",
      inPushStep ? `This step pushed nothing to \`${branch}\` in any repository.` : "",
    ]
      .filter(Boolean)
      .join(" ");
  }

  // Asked of every repository of the run, the unchanged ones included, and before any pull request
  // exists. The remote is the one the server named and this machine reported; the pull request goes
  // where the checkout's origin is NOW, so a verdict is used only while the two are still the same
  // address.
  async function visibilityOf(): Promise<Map<Leg, boolean | null>> {
    const answers = await Promise.all(
      legs.map(async (leg): Promise<boolean | null> => {
        try {
          if ((await liveOrigin(leg)) !== leg.repo.remote) return null;
          return await leg.delivery.isPrivate(leg.worktree.path, leg.repo.remote);
        } catch {
          return null;
        }
      }),
    );
    return new Map(legs.map((leg, index) => [leg, answers[index]]));
  }

  async function liveOrigin(leg: Leg): Promise<string | null> {
    const result = await runner.run(requireGitPath(deps.gitPath), gitArgs(["remote", "get-url", "origin"]), {
      cwd: leg.worktree.path,
      timeoutMs: 30_000,
      env: localGitEnv(),
    });
    return result.code === 0 && !result.timedOut ? result.stdout.trim() : null;
  }

  // Each pull request lists the others, unless that would put a repository that is not known to be
  // public into the description of one that is not known to be private: the description of a public
  // pull request is public.
  async function listRelated(active: Leg[], privacy: Map<Leg, boolean | null>): Promise<void> {
    if (active.length < 2) return;
    for (const leg of active) {
      const related = active
        .filter((other) => other !== leg && (privacy.get(leg) === true || privacy.get(other) === false))
        .map((other) => other.state.prUrl);
      if (related.length === 0) continue;
      try {
        await leg.delivery.linkRelated(leg.worktree.path, leg.state.prUrl, related);
      } catch (error) {
        await quietly(() =>
          reporter.noted(task, `Could not list the other pull requests in ${leg.state.prUrl}: ${String(error)}`),
        );
      }
    }
  }

  async function settleStep(outcome: StepOutcome, entry: SnapshotEntry): Promise<Ending | undefined> {
    if (outcome.kind === "ok") return undefined;
    const done = async (ending: Ending): Promise<Ending> => {
      await end(ending);
      return ending;
    };
    if (outcome.kind === "usage_limit") {
      return done({ outcome: "released", detail: "usage limit reached", report: () => reporter.released(task, `usage limit reached${unpushed()}`) });
    }
    if (outcome.kind === "machine_fault") {
      return done({
        outcome: "machineFault",
        detail: outcome.message,
        disposition: faultOf(outcome.message),
        report: () => reporter.released(task, `${outcome.message}${unpushed()}`),
      });
    }
    if (outcome.kind === "timeout") {
      return done({ outcome: "requeued", detail: `${entry.name} timed out`, report: () => reporter.requeued(task, `${entry.name} timed out`) });
    }
    if (outcome.kind === "blocked") {
      return done({ outcome: "blocked", detail: outcome.reason, report: () => reporter.blocked(task, `${outcome.reason}${unpushed()}`) });
    }
    if (outcome.kind === "asked") {
      const files = filesAfterAQuestion({ keptAt: keepWorktrees ? where() : "", unpushed: notPushed() && `${notPushed()}.` });
      return done({ outcome: "blocked", detail: questionText(outcome.question), report: () => reporter.asked(task, outcome.question, files) });
    }
    if (outcome.kind === "tampered") {
      return done({
        outcome: "failed",
        detail: outcome.message,
        keep: true,
        report: () => reporter.failed(task, `${outcome.message}\n\nNothing was pushed by this step${kept()}`),
      });
    }
    // error
    if (entry.deterministic) {
      return done({
        outcome: "failed",
        detail: outcome.message,
        keep: true,
        report: () => reporter.failed(task, `${entry.name} failed${landed()}: ${outcome.message}${kept()}`),
      });
    }
    return done({
      outcome: "requeued",
      detail: outcome.message,
      report: () =>
        reporter.requeued(
          task,
          `${entry.name} failed: ${outcome.message}${legs.some((leg) => leg.state.committed || leg.state.uncommittedWork) ? kept() : ""}`,
        ),
    });
  }

  async function gateEntry(entry: SnapshotEntry, position: number): Promise<Ending | undefined> {
    const done = async (ending: Ending): Promise<Ending> => {
      await end(ending);
      return ending;
    };
    const gateOptions = {
      maxDiffLines: config.maxDiffLines,
      maxDiffFiles: config.maxDiffFiles,
      reviewModel: config.reviewModel ?? "",
    };
    const gate = deps.gateFor(entry, runner, budget.forEntry(gateCapFor(config)), gateOptions);
    if (!gate) {
      return done({
        outcome: "failed",
        detail: `no gate named ${entry.key}`,
        keep: true,
        report: () =>
          reporter.failed(
            task,
            `this worker implements no gate of kind ${JSON.stringify(entry.gateKind ?? "")} (${entry.key}), so the agent could not be run as it was composed. ${pushedSoFar()}${kept()}`,
          ),
      });
    }

    // Every worktree is vetted, the ones with nothing committed too: the gate is about to run code
    // somewhere, and the agent could have written anywhere it was confined to
    for (const leg of legs) {
      const refused = await vetBeforeGate(
        runner,
        deps.gitPath,
        leg.worktree,
        leg.ignoredBeforeSteps,
        gate.name,
        (note) => reporter.noted(task, `${leg.label}: ${note}`),
        onOwnCommands ? leg.ignoredBeforeSteps : undefined,
      );
      if (refused) {
        return done({
          outcome: "failed",
          detail: `refused to run the ${gate.name} gate over ${refused.over}`,
          keep: true,
          report: () =>
            reporter.failed(
              task,
              `refusing to run the ${gate.name} gate over the ${leg.label} worktree: ${refused.detail}\n\n${pushedSoFar()}${kept()}`,
            ),
        });
      }
    }

    const active = legs.filter(hasWork);
    if (active.length === 0) {
      return done({
        outcome: "gateRejected",
        detail: gate.name,
        reason: "the agent changed no repository",
        keep: true,
        report: () =>
          reporter.gateRejected(
            task,
            gate.name,
            `the agent changed no repository, so there is nothing for this gate to check.\n\n**Nothing was pushed.**${kept()}`,
            "",
          ),
      });
    }

    for (const [index, leg] of active.entries()) {
      // A gate takes its time limit when it is made, so one shared by every repository would give
      // each of them the whole of what was left
      if (index > 0 && (budget.exhausted() || budget.remaining() < MIN_ENTRY_MS)) {
        return done({
          outcome: "requeued",
          detail: "the run hit its ceiling",
          keep: true,
          report: () =>
            reporter.requeued(
              task,
              `the run hit its ceiling of ${config.runCeilingMs}ms before the ${gate.name} gate reached ${leg.label}. ${pushedSoFar()}${kept()}`,
            ),
        });
      }
      const legGate = index === 0 ? gate : (deps.gateFor(entry, runner, budget.forEntry(gateCapFor(config)), gateOptions) ?? gate);
      const diff = await deps.collectDiff(runner, leg.worktree.path, leg.worktree.baseSha);
      const pass = await passOver(runner, deps.gitPath, entry, leg.worktree.path, (message) =>
        deps.logError?.(`${task.taskKey}, ${leg.label}: ${message}`),
      );
      const startedGate = now();
      const verdict = await legGate.run({
        worktreePath: leg.worktree.path,
        worktreeDir: leg.worktree.dir,
        gateHome: leg.worktree.gateHome,
        checkoutGitDir: dirname(dirname(leg.worktree.pin.gitDir)),
        task,
        result: leg.state.lastResult,
        diff,
        signal: deps.signal,
        onCost: cost.add,
      });
      const judged = (result: JudgedCheck["result"]): JudgedCheck => ({
        name: gate.name,
        result,
        commit: diff.headSha,
        commands: verdict.commands ?? [],
        durationMs: Math.max(0, now() - startedGate),
      });
      if (await releaseIfAborted(deps, reporter, task, "", atStop())) return { outcome: "released", report: async () => {}, disposition: undefined };
      if (verdict.ok) {
        leg.ignoredBeforeSteps = await ignoredFiles(runner, deps.gitPath, leg.worktree.path);
        leg.state.checks.push(judged(pass));
        if (entry.gateKind === "test-run" && leg.repo.base) deps.baseTests?.passed(leg.repo.base.remote, gateCommandsOf(config));
        continue;
      }

      if (verdict.tampered) {
        const message = `refusing to run the ${gate.name} gate: the ${leg.label} checkout now has ${verdict.tampered}`;
        return done({ outcome: "failed", detail: message, keep: true, report: () => reporter.failed(task, `${message}\n\n${pushedSoFar()}${kept()}`) });
      }
      if (verdict.machineFault) {
        return done({
          outcome: "machineFault",
          detail: `the ${gate.name} gate could not run: ${verdict.reason}`,
          keep: true,
          disposition: faultOf(verdict.reason),
          report: () => reporter.released(task, `the ${gate.name} gate could not run in ${leg.label}: ${verdict.reason}${unpushed()}`),
        });
      }
      if (hitUsageLimit(verdict)) {
        return done({
          outcome: "released",
          detail: `the ${gate.name} gate could not run`,
          report: () => reporter.released(task, `the ${gate.name} gate could not run: ${verdict.reason}`),
        });
      }

      leg.state.checks.push(judged("refused"));

      const onBase = await askOfBase(deps, {
        task,
        position,
        verdict,
        base: leg.repo.base,
        baseSha: leg.worktree.baseSha,
        runner,
        fallbacks: gateOptions,
        budget,
      });
      if (onBase && (await releaseIfAborted(deps, reporter, task, "", atStop()))) return { outcome: "released", report: async () => {}, disposition: undefined };
      if (onBase?.kind === "red-on-base") {
        return done({
          outcome: "machineFault",
          detail: `in ${leg.label}, ${redOnBaseDetail(onBase)}`,
          keep: true,
          report: () =>
            reporter.redOnBase(
              task,
              onBase,
              leg.repo.config.baseBranch,
              `This is the ${leg.label} repository. ${pushedSoFar()} The work is in the worktrees on the worker host, until the next attempt rebuilds them: ${where()}`,
            ),
        });
      }

      // Refused: nothing more is pushed in any repository. A branch carrying what a gate refused is not
      // offered for a person's decision here yet, since that marker is one worktree; the change is in
      // the worktrees, and the patch is in this comment.
      const repeats = task.previousRejectionReason !== "" && verdict.reason === task.previousRejectionReason;
      const reason = repeats
        ? `A previous attempt at this task was already rejected for this same reason, which was in this attempt's brief; it made no difference:\n\n${verdict.reason}`
        : verdict.reason;
      return done({
        outcome: "gateRejected",
        detail: gate.name,
        reason: verdict.reason,
        keep: true,
        report: () =>
          reporter.gateRejected(
            task,
            gate.name,
            `In ${leg.label}: ${reason}`,
            "",
            diff.patch,
            // Not in the reason, whose end is cut off where a suite printed much
            [`${pushedSoFar()} The work is in the worktrees on the worker host, until the next attempt on this task rebuilds them: ${where()}`, besideRefusal(onBase)].filter(Boolean).join("\n\n"),
          ),
      });
    }
    return undefined;
  }
}
