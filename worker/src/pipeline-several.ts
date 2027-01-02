import { dirname } from "path";
import { gateCommandsOf, gateConfigFault, usesOwnCommands } from "./gates/gate-commands.js";
import { refusedAtPush } from "./gates/protected-paths.js";
import { noteMovedBase } from "./base-moved.js";
import { createBudget } from "./budget.js";
import { commitAll, TamperedCheckoutError } from "./commit.js";
import { branchFor, WORKER_BRANCH_SLUG } from "./decisions.js";
import { Delivery, KeptHereError, pushFault, toGoOnFrom, UnansweredPushError } from "./delivery.js";
import { Runner } from "./exec.js";
import { WorkerConfig } from "./config.js";
import { ignoredFiles } from "./hidden-files.js";
import {
  above,
  askOfBase,
  asksAModel,
  AtStop,
  EMPTY_RESULT,
  fitDetail,
  gateCapFor,
  faultOf,
  keptNote,
  mergeFaultOf,
  MIN_ENTRY_MS,
  noCommitAtStop,
  noWorktreeAtStop,
  passOver,
  phaseFor,
  onlyEarlierAtStop,
  pushJudgedFrom,
  PipelineDeps,
  pullRequestAtStop,
  quietly,
  REFUSED_THE_SAME_WAY,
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
import { startedOver } from "./kept-work.js";
import { skillsForRun } from "./repository-skills.js";
import { createGivenSkills, notedOnce, Skill } from "./skills.js";
import { endedWith, endedWithoutText, planIsApproved } from "./plan.js";
import { filesAfterAQuestion } from "./question.js";
import { askedInRepair, inOneLine } from "./repair.js";
import { createRepairLoop, GateRefused, LeftBehind, PUT_BACK, RepairLoop } from "./repair-loop.js";
import { besideRefusal, redOnBaseDetail } from "./red-on-base.js";
import { MAX_BESIDE_CHARS, safeText } from "./reporter.js";
import { createRunCost } from "./run-cost.js";
import { describedOnPushedCommit, onTheRemote, recordFor, toldOfTheRemote } from "./run-record.js";
import { StoppedByPerson } from "./run-stops.js";
import { scrub } from "./scrub.js";
import { callModel, changedNothing, earlierWork, failedToMerge, leftOut, newestCommit, onlyHere, refusedOver, RunState } from "./steps.js";
import { StreamEvent } from "./stream.js";
import { PictureInChangeError } from "./picture-leak.js";
import { GivenPicture } from "./pictures.js";
import { SentTaskContext } from "./task-context.js";
import { OutcomeKind } from "./telemetry.js";
import { NO_JOURNAL } from "./journal.js";
import { hitUsageLimit } from "./usage-limit.js";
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
  /** What `PipelineDeps.startBranch` is, for this repository. */
  startBranch?: string;
  createDelivery: (runner: Runner, baseBranch?: string) => Delivery;
}

export interface SeveralRepositoriesDeps
  extends Omit<PipelineDeps, "workspace" | "base" | "startFrom" | "startBranch" | "createDelivery" | "quarantineProject"> {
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
  return worktree.continuedFrom === null ? delivery : delivery.continuing(worktree.continuedFrom, { startBranch: repo.startBranch });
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
  onSocket?: string;
  keep?: boolean;
  report: () => Promise<void>;
  disposition?: RunDisposition;
};
/** The run is over and reported. */
type Ended = Pick<Ending, "disposition">;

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
 * - nothing is delivered unless every repository's checks passed first; a refused change is pushed
 *   for inspection only, to every repository it touched or, where that cannot be, to none;
 * - a repair may change any of the repositories, every check then runs again in each one that carries
 *   a change, and a repair that did not help is taken back in all of them (BP-1294);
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
  const { config, executor, telemetry, journal = NO_JOURNAL } = deps;
  const now = deps.now ?? Date.now;
  const branch = branchFor(task.taskKey);

  const enter = (phase: ReturnType<typeof phaseFor>): void => telemetry?.emit({ phase, taskKey: task.taskKey });

  const startedAt = now();
  const cost = createRunCost();
  let reached = () => onTheRemote([]);
  let stoppedAtMerge = false;
  let repairs: RepairLoop | undefined;
  let taskContext: SentTaskContext | undefined;
  const onContext = (sent: SentTaskContext): void => {
    taskContext = sent;
  };
  const pictures = new Map<string, GivenPicture>();
  const onPictures = (given: GivenPicture[]): void => {
    for (const picture of given) pictures.set(picture.fileId, picture);
  };
  const skillsGiven = createGivenSkills();
  const settle = (outcome: OutcomeKind, detail?: string, reason?: string, onSocket = detail): void => {
    telemetry?.emit(
      onSocket === undefined
        ? { outcome, taskKey: task.taskKey }
        : { outcome, taskKey: task.taskKey, detail: fitDetail(scrub(onSocket)) },
    );
    deps.recordRun(
      task.projectId,
      recordFor(task, outcome, scrub(detail ?? ""), startedAt, now(), cost.usd, reason ? scrub(reason) : undefined, {
        costReported: cost.reported,
        ...reached(),
        stoppedAtMerge,
        repairs: repairs?.count() ?? 0,
        ...(repairs?.count() ? { repairCostUsd: repairs.costUsd() } : {}),
        taskContext,
        pictures: pictures.size || undefined,
        skills: skillsGiven.list(),
      }),
    );
  };
  const onEvent = (event: StreamEvent): void => {
    telemetry?.emitEvent(event);
    journal.event(event);
  };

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

  if (task.sentBack) {
    const why = `This task was sent back to have ${task.sentBack.pullRequest || "its pull request"} corrected, and a correction runs in a project of one repository. This one now has several.`;
    settle("failed", why);
    await reporter.startUnavailable(task, why);
    return "start-unavailable";
  }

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
      if (await releaseIfAborted(deps, reporter, task, "", { onStop: async (by) => reportStop(by, await noWorktreeAtStop(task.taskKey, deps.repositories.map((repo) => ({ label: `${labelFor(repo.name)} `, workspace: repo.workspace, startFrom: repo.startFrom })))) })) return;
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

  const journalTrees = legs.map((leg) => ({ path: leg.worktree.path, repositoryId: leg.repo.id }));
  reached = () => onTheRemote(legs.map((leg) => ({ ...leg.state, repositoryId: leg.repo.id })));

  const pushedSoFar = () => toldOfTheRemote(reached(), branch, (id) => legs.find((leg) => leg.repo.id === id)?.label ?? "a repository");

  let keepWorktrees = false;
  const where = (): string =>
    legs.map((leg) => `${leg.label}: \`${leg.worktree.path}\``).join("; ");
  const kept = (): string => `\n\nThe worktrees are kept on the worker host, with what this run wrote, until the next attempt on this task rebuilds them: ${where()}`;
  const anyMerged = (): boolean => legs.some((leg) => leg.state.merged || leg.state.mergeQueued);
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
    settle(ending.outcome, ending.detail, ending.reason, ending.onSocket);
    await ending.report();
    return ending.disposition;
  };

  // All of them or none, as the Push step: half of one change on the usual branches helps nobody
  let mergeFault = "";
  /** What a person has to know of worktrees a repair was not taken back out of, which are then kept. */
  let unclean = "";
  const onStop = async (by: string): Promise<void> => {
    const stop = (await repairs?.atStop()) ?? { note: "", ...PUT_BACK };
    unclean = stop.unclean;
    const report = (work: string) => reportStop(by, [work, unclean, stop.note].filter(Boolean).join("\n\n"));
    if (!stop.atRefused) {
      keepWorktrees = true;
      await report("Nothing was pushed.");
      return;
    }
    const active = legs.filter(hasWork);
    const own = active.filter((leg) => leg.state.committed);
    const named = (some: Leg[]) => some.map((leg) => leg.label).join(", ");
    const onBranch = (what: string, some: Leg[]) => (some.length > 0 ? `${what} on the branch \`${branch}\` in ${named(some)}.` : "");
    const standing = pullRequestAtStop(legs.map((leg) => leg.state.prUrl).filter(Boolean), mergeFault);
    const pushedNone = active.every((leg) => leg.state.pushedCommit === "");
    const unsaved = own.length === 0 && pushedNone && (await Promise.all(active.map((leg) => onlyHere(leg.delivery, leg.worktree, branch)))).includes(true);
    const uncommitted = own.length === 0 && legs.some((leg) => leg.state.uncommittedWork);
    const keep = unclean !== "" || uncommitted;
    if (own.length === 0 && !unsaved && (pushedNone || active.every((leg) => leg.state.pushed))) {
      keepWorktrees = keep;
      const keeping = keepWorktrees ? kept() : "";
      if (!pushedNone) await report(onlyEarlierAtStop(`\`${branch}\` in ${named(active)}`, standing, keeping));
      else await report(keeping ? `Nothing had been committed.${keeping}` : noCommitAtStop(legs.some((leg) => leg.worktree.continuedFrom !== null)));
      return;
    }
    const { working, left, unpushed } = await pushOrTell(active, keep);
    if (working.length === 0) {
      await report(`It had committed nothing of its own.${left}${standing}${keepWorktrees ? kept() : ""}`);
      return;
    }
    if (!unpushed) {
      const earlier = working.filter((leg) => !leg.state.committed);
      await report(
        `${[onBranch("What it had committed is", own), onBranch("The commits it continued from are", earlier)].filter(Boolean).join(" ")}${left}${standing}${uncommitted ? kept() : unclean ? "" : " Anything the step under way had not committed is gone."}`,
      );
      return;
    }
    await report(
      `${own.length ? "What it had committed was" : "The commits it continued from were"} not all pushed to the usual branches: ${unpushed.why}${left}${standing}${unpushed.where}`,
    );
  };
  /**
   * Pushes what the run has, in every repository or in none. `working` are those left to push, `left` says
   * which were left out, and `unpushed` why it failed and where the work of each is. With `keep` the worktrees
   * stay whatever the push did.
   */
  const pushOrTell = async (active: Leg[], keep: boolean): Promise<{ working: Leg[]; left: string; unpushed: { why: string; where: string } | null }> => {
    let refusal: string | null;
    let tampered: string | null = null;
    try {
      tampered = await tamperingAnywhere();
      refusal = tampered ? `refusing to push: the checkout now has ${tampered}` : await pushAll(active, false);
    } catch (error) {
      refusal = shortFault(String(error));
    }
    const working = active.filter(hasWork);
    const left = legs.filter((leg) => leg.leftOut && !leg.state.committed).map((leg) => ` ${leftOutNote(leg)}`).join("");
    if (working.length === 0) {
      keepWorktrees = keep;
      return { working, left, unpushed: null };
    }
    if (refusal === null) {
      keepWorktrees = keep;
      return { working, left, unpushed: null };
    }
    keepWorktrees = keep || tampered !== null || !working.every((leg) => leg.savedTo || leg.overtaken);
    const aside = working.filter((leg) => leg.savedTo);
    const told = aside.length > 0 && aside.every((leg) => refusal.includes(`${leg.label} \`${leg.savedTo}\``));
    const each = told ? "" : `\n\n${(await Promise.all(working.map(async (leg) => `- ${leg.label}: ${await whereAtStop(leg)}`))).join("\n")}`;
    return { working, left, unpushed: { why: refusal.replace(/\.?$/, "."), where: `${each}${keepWorktrees ? kept() : ""}` } };
  };
  const leftOutNote = (leg: Leg): string => `${leg.label} is left out: ${shortFault(leg.leftOut, 2)}.`;
  const whereAtStop = async (leg: Leg): Promise<string> => {
    if (leg.savedTo) return `on the branch \`${leg.savedTo}\``;
    if (leg.overtaken || leg.state.overtaken) return `an earlier step pushed it to \`${branch}\`, which somebody has changed since`;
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
  let skills: Skill[] = [];
  const noted = notedOnce((note) => reporter.noted(task, note));

  try {
    for (const leg of legs) leg.ignoredBeforeSteps = await ignoredFiles(runner, deps.gitPath, leg.worktree.path);

    // Every repository or none: a gate runs only where the agent changes something, so a `./gradlew` one
    // of them lacks says nothing about this task
    const configFaults = legs.map((leg) => gateConfigFault(task.agent.sequence, gateCommandsOf(config), leg.worktree.path));
    const configFault = configFaults.every(Boolean) ? configFaults[0] : null;
    if (configFault) {
      settle("failed", configFault);
      await reporter.settingsFault(task, configFault);
      return "settings-fault";
    }

    if (asksAModel(task.agent.sequence)) {
      const checkouts = legs.map((leg) => ({ path: leg.worktree.path, baseSha: leg.worktree.baseSha, repository: leg.label, address: leg.repo.remote }));
      skills = await skillsForRun(runner, deps.gitPath, checkouts, noted, task.agent.skills);
    }

    const loop = createRepairLoop({
      runner,
      gitPath: deps.gitPath,
      trees: legs,
      sequence: task.agent.sequence,
      onOwnCommands,
      remainingMs: () => budget.remaining(),
      log: (message) => deps.logError?.(`${task.taskKey}: ${scrub(message)}`),
      write: (entry, position, refused, onCost) => {
        enter(phaseFor(entry));
        return journal.step(entry.key, journalTrees, () => modelStep(entry, position, { refused, onCost }), true);
      },
      onCost: cost.add,
      unfinishedWork: leftIn,
      ends: {
        stopped: () => {
          if (deps.signal?.aborted) keepWorktrees = true;
          return releaseIfAborted(deps, reporter, task, kept(), atStop());
        },
        refused: endRefused,
        tampered: endTampered,
        asked: async (question, refused) => {
          keepWorktrees = true;
          settle("blocked", endedWith(question), undefined, endedWithoutText(question));
          const files = filesAfterAQuestion({ keptAt: where(), unpushed: legs.some((leg) => leg.state.commits.length > 0) ? "The refused change is not pushed." : "" });
          await reporter.asked(task, question, [askedInRepair(refused), files].join("\n\n"));
        },
      },
    });
    repairs = loop;

    if (task.lastQuestion?.workKept && !task.lastQuestion.refused) {
      await reporter.noted(task, startedOver("it now works in several repositories"));
    }

    for (let position = 0; position < task.agent.sequence.length; position += 1) {
      const entry = task.agent.sequence[position];
      const rechecking = loop.rechecking(position);
      if (rechecking && entry.kind === "step") continue;

      if (await stopped()) return;

      if (budget.exhausted() || budget.remaining() < MIN_ENTRY_MS) {
        if (rechecking) return await loop.endOutOfRunTime(rechecking);
        settle("requeued", "the run hit its ceiling");
        await reporter.requeued(
          task,
          `the run hit its ceiling of ${config.runCeilingMs}ms before reaching ${entry.name}${keptRepair()}`,
        );
        return;
      }

      enter(phaseFor(entry));

      if (entry.kind === "step") {
        const outcome = await (planIsApproved(entry, task) ? NO_JOURNAL : journal).step(entry.key, journalTrees, () => (entry.deterministic ? deliver(entry) : modelStep(entry, position)));
        stoppedAtMerge = failedToMerge(entry, outcome) && legs.some((leg) => leg.state.prUrl);

        mergeFault = mergeFaultOf(entry, outcome);
        if (outcome.kind !== "ok" && legs.some((leg) => leg.state.committed || leg.state.uncommittedWork)) {
          keepWorktrees = true;
        }
        if (!anyMerged() && (await stopped())) return;

        const ended = await settleStep(outcome, entry);
        if (ended !== undefined) return ended.disposition;
      } else {
        const ended = await gateEntry(entry, position, loop, rechecking);
        if (ended === "repaired") position = -1;
        else if (ended !== undefined) return ended.disposition;
      }

      // After every step that could write, and in every worktree: an unclean tree poisons everything
      // after it, and the agent could have written in any of them
      if (entry.kind !== "step" || entry.capability !== "edit") continue;
      for (const leg of legs) {
        const leftover = await leftIn(leg);
        if (leftover) {
          return (
            await end({
              outcome: "failed",
              detail: `${entry.name} left a worktree unclean`,
              keep: true,
              report: () =>
                reporter.failed(
                  task,
                  `${entry.name} left the ${leg.label} worktree unclean, so anything after it would judge a tree that is not what was committed:\n\n${shortFault(leftover)}\n\n${pushedSoFar()}${kept()}`,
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
      await reporter.merged(task, urls, summary, loop.answered.map(inOneLine));
    } else {
      settle("delivered", urls);
      const queued = delivered.length > 0 && delivered.every((leg) => leg.state.merged || leg.state.mergeQueued);
      await reporter.delivered(task, urls, summary, queued, loop.answered.map(inOneLine));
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
      above(`the worker hit an unexpected error: ${String(error)}`, keeping ? kept() : ""),
    );
  } finally {
    if (!keepWorktrees) await destroyAll();
  }

  function leftIn({ worktree, ignoredBeforeSteps }: Pick<Leg, "worktree" | "ignoredBeforeSteps">): Promise<string | null> {
    return unfinishedWork(runner, deps.gitPath, worktree.path, worktree.baseSha, onOwnCommands ? ignoredBeforeSteps : undefined);
  }

  /** Keeps and names the worktrees where a repaired change is in them alone. */
  function keptRepair(): string {
    if (!repairs?.answered.length || legs.some((leg) => leg.state.pushedCommit !== "")) return "";
    keepWorktrees = true;
    return kept();
  }

  async function stopped(): Promise<boolean> {
    return Boolean(deps.signal?.aborted) && (await releaseIfAborted(deps, reporter, task, `${landed()}${keptRepair()}`, atStop()));
  }

  async function endTampered(message: string): Promise<void> {
    await end({ outcome: "failed", detail: message, keep: true, report: () => reporter.failed(task, `${message}\n\n${pushedSoFar()}${kept()}`) });
  }

  // The refused change is pushed for a person to look at, by the rules of every other push. What the
  // Protected files gate refused is not: a pushed branch can run with the repository's secrets
  async function endRefused(refused: GateRefused, sentBack = "", by: LeftBehind = PUT_BACK): Promise<void> {
    const { gate, entry, verdict, onBase, diff } = refused;
    const leg = legs[refused.tree];
    const withheld = entry.gateKind === "protected-paths";
    unclean = by.unclean;
    // A branch that is merged may be gone, and a push would bring it back
    const merged = anyMerged();
    const before = withheld || merged ? pushedSoFar() : "";
    const standing = pullRequestAtStop(legs.map((each) => each.state.prUrl).filter(Boolean), "");
    const { working, left, unpushed } = withheld || merged || !by.atRefused ? { working: [], left: "", unpushed: null } : await pushOrTell(legs.filter(hasWork), unclean !== "");
    if (working.length === 0) keepWorktrees = true;
    const branches = `\`${branch}\` in ${working.map((each) => each.label).join(", ")}`;
    const nothing = !by.atRefused ? "**The change was not pushed**: not every worktree could be confirmed to be at the commit that was refused." : merged ? `${before}${kept()}` : `Nothing was pushed: this run committed nothing of its own.${left}${kept()}`;

    if (onBase?.kind === "red-on-base") {
      const work = unpushed
        ? `The work was not all pushed to the usual branches: ${unpushed.why}${left}${standing}${unpushed.where}`
        : working.length === 0
          ? nothing
          : `The work is kept: it is pushed to ${branches}.${left}${standing}`;
      settle("machineFault", `in ${leg.label}, ${redOnBaseDetail(onBase)}`);
      await reporter.redOnBase(task, onBase, leg.repo.config.baseBranch, [safeText(`This is the ${leg.label} repository. ${work}`), sentBack].filter(Boolean).join("\n\n"));
      return;
    }

    const repeats = task.previousRejectionReason !== "" && verdict.reason === task.previousRejectionReason;
    const work = withheld
      ? `**The change was not pushed**, on purpose: what it carries is exactly what this gate refused. ${before}${kept()}`
      : unpushed
        ? `**The change was not all pushed to the usual branches**: ${unpushed.why}${left}${standing}${unpushed.where}`
        : working.length === 0
          ? nothing
          : `The work is pushed to ${branches}, for inspection.${left}${standing}`;
    settle("gateRejected", gate, verdict.reason);
    await reporter.gateRejected(
      task,
      gate,
      verdict.reason,
      "",
      keepWorktrees ? diff.patch : undefined,
      // Not in the reason, whose end is cut off where a suite printed much
      [safeText(work, MAX_BESIDE_CHARS), sentBack, besideRefusal(onBase)].filter(Boolean).join("\n\n"),
      repeats ? `In ${leg.label}. ${REFUSED_THE_SAME_WAY}` : `In ${leg.label}:`,
    );
  }

  // A step the agent runs in every worktree at once: confined to all of them, told where each is
  async function modelStep(entry: SnapshotEntry, position: number, repair?: { refused: string; onCost: (usd: number | undefined) => void }): Promise<StepOutcome> {
    if (planIsApproved(entry, task)) return { kind: "ok" };
    const tampered = await tamperingAnywhere();
    if (tampered) return refusedOver(entry, tampered);
    const stopped = await callModel(
      entry,
      {
        task,
        executor,
        worktreePath: legs[0].worktree.path,
        worktreeDir: legs[0].worktree.dir,
        repositories: legs.map((leg) => ({ name: leg.label, path: leg.worktree.path, dir: leg.worktree.dir })),
        checkoutGitDirs: legs.map((leg) => dirname(dirname(leg.worktree.pin.gitDir))),
        skills,
        noted,
        timeoutMs: budget.forEntry(config.taskTimeoutMs),
        position,
        signal: deps.signal,
        onEvent,
        onCost: cost.add,
        onContext,
        onPictures,
        onSkills: skillsGiven.add,
        ...repair,
      },
      legs.map((leg) => leg.state),
    );
    if (stopped) return stopped;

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
            return { kind: "tampered", finding: error.finding, repository: leg.label, message: `${leg.label}: ${error.message}`, ...(error instanceof PictureInChangeError ? { picture: true } : {}) };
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
              return { kind: "error", message: `${leg.label}: ${shortFault(String(error))}` };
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
            const refused = refusedAtPush(await deps.collectDiff(runner, leg.worktree.path, leg.worktree.baseSha));
            if (refused) return { kind: "error", message: `refusing to merge: ${leg.label}: ${refused}` };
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
                message: `${leg.label}: ${shortFault(String(error))}\n\nMerged: ${done.join(", ") || "none"}.${armed} Not merged: ${left.join(", ")}. Merging stopped at the first refusal and nothing was rolled back.`,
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
      return { kind: "error", message: shortFault(String(error)) };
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
    const here: string[] = [];
    for (const leg of active) {
      try {
        leg.savedTo = await leg.delivery.pushAside(leg.worktree.path, branch, lastCommitOf(leg), leg.worktree.baseSha);
        saved.push(`${leg.label} \`${leg.savedTo}\``);
      } catch (error) {
        if (error instanceof KeptHereError) {
          here.push(`${leg.label} \`${error.keptOn}\``);
          leg.state.overtaken = leg.state.pushed;
        } else lost.push(`${leg.label} (${fitDetail(scrub(String(error)))})`);
      }
    }
    return [
      saved.length > 0 ? `This run's work is on other branches, with no pull request opened from them: ${saved.join(", ")}. Delete a branch once nobody needs it; without \`${branch}\` a later run uses that name again.` : "",
      here.length > 0 ? `Work that was not pushed is kept in the clone on this worker's machine: ${here.join(", ")}. ${toGoOnFrom(branch)}.` : "",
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
        report: () => reporter.released(task, above(outcome.message, unpushed())),
      });
    }
    if (outcome.kind === "timeout") {
      return done({ outcome: "requeued", detail: `${entry.name} timed out`, report: () => reporter.requeued(task, `${entry.name} timed out${keepWorktrees ? kept() : ""}`) });
    }
    if (outcome.kind === "blocked") {
      return done({ outcome: "blocked", detail: outcome.reason, report: () => reporter.blocked(task, outcome.reason, unpushed()) });
    }
    if (outcome.kind === "asked") {
      const files = filesAfterAQuestion({ keptAt: keepWorktrees ? where() : "", unpushed: notPushed() && `${notPushed()}.` });
      return done({ outcome: "blocked", detail: endedWith(outcome.question), onSocket: endedWithoutText(outcome.question), report: () => reporter.asked(task, outcome.question, files) });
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
        report: () =>
          reporter.failed(
            task,
            `${entry.name} failed${landed()}: ${outcome.message}${kept()}`,
            ...(repairs?.answered.length ? [repairs.answered.map(inOneLine)] : []),
          ),
      });
    }
    return done({
      outcome: "requeued",
      detail: outcome.message,
      report: () =>
        reporter.requeued(
          task,
          above(`${entry.name} failed: ${outcome.message}`, legs.some((leg) => leg.state.committed || leg.state.uncommittedWork) ? kept() : ""),
        ),
    });
  }

  async function gateEntry(entry: SnapshotEntry, position: number, loop: RepairLoop, rechecking: GateRefused | undefined): Promise<Ended | "repaired" | undefined> {
    const done = async (ending: Ending): Promise<Ending> => {
      await end(ending);
      return ending;
    };
    const gateOptions = {
      maxDiffLines: config.maxDiffLines,
      maxDiffFiles: config.maxDiffFiles,
      reviewModel: config.reviewModel ?? "",
    };
    let allowedMs = budget.forEntry(gateCapFor(config));
    const gate = deps.gateFor(entry, runner, allowedMs, gateOptions);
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
      if (refused && rechecking && !refused.tampered) {
        await loop.endUnjudged(rechecking, gate.name, refused.detail, leg.label);
        return {};
      }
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
            "",
            "",
            undefined,
            safeText(`**Nothing was pushed.**${kept()}`),
            "The agent changed no repository, so there is nothing for this gate to check.",
          ),
      });
    }

    for (const [index, leg] of active.entries()) {
      // A gate takes its time limit when it is made, so one shared by every repository would give
      // each of them the whole of what was left
      if (index > 0 && (budget.exhausted() || budget.remaining() < MIN_ENTRY_MS)) {
        if (rechecking) {
          await loop.endOutOfRunTime(rechecking);
          return {};
        }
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
      if (index > 0) allowedMs = budget.forEntry(gateCapFor(config));
      const legGate = index === 0 ? gate : (deps.gateFor(entry, runner, allowedMs, gateOptions) ?? gate);
      const diff = await deps.collectDiff(runner, leg.worktree.path, leg.worktree.baseSha);
      const pass = await passOver(runner, deps.gitPath, entry, leg.worktree.path, (message) =>
        deps.logError?.(`${task.taskKey}, ${leg.label}: ${message}`),
      );
      const startedGate = now();
      const verdict = await journal.check(
        entry.key,
        () =>
          legGate.run({
            worktreePath: leg.worktree.path,
            worktreeDir: leg.worktree.dir,
            gateHome: leg.worktree.gateHome,
            checkoutGitDir: dirname(dirname(leg.worktree.pin.gitDir)),
            task,
            result: leg.state.lastResult,
            diff,
            signal: deps.signal,
            onCost: cost.add,
          }),
        leg.repo.id,
      );
      const judged = (result: JudgedCheck["result"]): JudgedCheck => ({
        name: gate.name,
        result,
        commit: diff.headSha,
        commands: verdict.commands ?? [],
        durationMs: Math.max(0, now() - startedGate),
      });
      if (await stopped()) return {};
      if (verdict.ok) {
        leg.ignoredBeforeSteps = await ignoredFiles(runner, deps.gitPath, leg.worktree.path);
        leg.state.checks.push(judged(pass));
        if (entry.gateKind === "test-run" && leg.repo.base) deps.baseTests?.passed(leg.repo.base.remote, gateCommandsOf(config));
        continue;
      }

      if (verdict.tampered) {
        const message = `refusing to run the ${gate.name} gate: the ${leg.label} checkout now has ${verdict.tampered}`;
        await endTampered(message);
        return {};
      }
      if (rechecking && (verdict.machineFault || hitUsageLimit(verdict))) {
        await loop.endUnjudged(rechecking, gate.name, verdict.reason, leg.label);
        return { disposition: verdict.machineFault ? faultOf(verdict.reason) : undefined };
      }
      if (verdict.machineFault) {
        return done({
          outcome: "machineFault",
          detail: `the ${gate.name} gate could not run: ${verdict.reason}`,
          keep: true,
          disposition: faultOf(verdict.reason),
          report: () => reporter.released(task, above(`the ${gate.name} gate could not run in ${leg.label}: ${verdict.reason}`, unpushed())),
        });
      }
      if (hitUsageLimit(verdict)) {
        return done({
          outcome: "released",
          detail: `the ${gate.name} gate could not run`,
          report: () => reporter.released(task, `the ${gate.name} gate could not run: ${verdict.reason}`),
        });
      }

      if (rechecking && verdict.outOfTime && allowedMs < gateCapFor(config)) {
        await loop.endHurried(rechecking, gate.name, verdict.reason, leg.label);
        return {};
      }

      leg.state.checks.push(judged("refused"));
      loop.refusedBy(gate.name, verdict, leg.label);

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
      if (onBase && (await stopped())) return {};
      const touched: { repository: string; files: string[] }[] = [];
      for (const each of active) {
        const { changedFiles } = each === leg ? diff : await deps.collectDiff(runner, each.worktree.path, each.worktree.baseSha).catch(() => ({ changedFiles: null }));
        if (changedFiles) touched.push({ repository: each.label, files: changedFiles });
      }
      const refusal: GateRefused = { gate: gate.name, entry, verdict, onBase, diff, repository: leg.label, touched, tree: legs.indexOf(leg), commits: legs.map(lastCommitOf) };
      const next = await loop.repair(refusal, position);
      if (next.kind === "repaired") return "repaired";
      if (next.kind === "refused") await endRefused(refusal, next.sentBack);
      return { disposition: next.kind === "ended" && next.machineFault !== undefined ? faultOf(next.machineFault) : undefined };
    }
    return undefined;
  }
}
