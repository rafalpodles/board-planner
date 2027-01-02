import type { Runner } from "./exec.js";
import { ignoredFiles, type IgnoredFiles } from "./hidden-files.js";
import {
  failsAlike,
  inBrief,
  inItsWords,
  MAX_REPAIRS,
  mayBeRepaired,
  MIN_REPAIR_MS,
  Refused,
  refusedNote,
  sentBackBefore,
  stoppedInRepair,
  stoppedOverRefusal,
  notPutBack,
  unrepaired,
  writerBefore,
} from "./repair.js";
import { historyOf } from "./provenance.js";
import { putBack, PutBack, refusalOfRepair } from "./repaired-change.js";
import type { AskedByStep } from "./question.js";
import { newestCommit, RunState, StepOutcome } from "./steps.js";
import type { GateResult, JudgedCheck, SnapshotEntry } from "./types.js";
import { startOf, Worktree } from "./workspace.js";

/** A worktree of the run. A run in one repository has one, with no label. */
export interface RepairTree {
  worktree: Worktree;
  state: RunState;
  label: string;
  ignoredBeforeSteps: IgnoredFiles;
}

/** A refusal with the commits it was given over: one for each tree, empty where there is none. */
export interface GateRefused extends Refused {
  gate: string;
  tree: number;
  commits: string[];
}

/** How a repair that was given up left the worktrees: `unclean` is what a person has to know of them, if anything. */
export interface LeftBehind {
  unclean: string;
  /** Every branch is at the commit that was refused. */
  atRefused: boolean;
}
export const PUT_BACK: LeftBehind = { unclean: "", atRefused: true };

export type AfterRefusal = { kind: "repaired" } | { kind: "refused"; sentBack: string } | { kind: "ended"; machineFault?: string };

export interface RepairLoopDeps {
  runner: Runner;
  gitPath: string;
  trees: RepairTree[];
  sequence: SnapshotEntry[];
  onOwnCommands: boolean;
  remainingMs: () => number;
  log: (message: string) => void;
  write: (entry: SnapshotEntry, position: number, refused: string, onCost: (usd: number | undefined) => void) => Promise<StepOutcome>;
  onCost: (usd: number | undefined) => void;
  unfinishedWork: (tree: RepairTree) => Promise<string | null>;
  ends: {
    /** True where somebody or something stopped the run, which is then over. */
    stopped: () => Promise<boolean>;
    refused: (refused: GateRefused, sentBack: string, left: LeftBehind) => Promise<void>;
    tampered: (message: string) => Promise<void>;
    asked: (question: AskedByStep, refused: GateRefused) => Promise<void>;
  };
}

export type RepairLoop = ReturnType<typeof createRepairLoop>;

/** Sends a refused change back to the step that wrote it. Over several repositories, all of them are repaired, or put back, together. */
export function createRepairLoop({ runner, gitPath, trees, sequence, onOwnCommands, remainingMs, log, write, onCost, unfinishedWork, ends }: RepairLoopDeps) {
  /** The refusals a repair has answered with a commit, oldest first. */
  const answered: GateRefused[] = [];
  /** What the checks had said of each tree's commits when a repair was taken: a repaired change is judged anew, the trees the repair left alone too. */
  const saidBefore = new Map<GateRefused, JudgedCheck[][]>();
  /** As far as the sequence has got. After a repair every gate up to here judges again, and no step runs twice. */
  let recheckUntil = -1;
  /** `taken` once its commits have been looked through. */
  let underRepair: { refused: GateRefused; taken: boolean } | null = null;
  /** What a check has just refused, until a repair of it starts. */
  let justRefused: { gate: string; verdict: GateResult; repository?: string } | null = null;
  let repairs = 0;
  let costUsd = 0;

  const named = (tree: RepairTree, text: string): string => (tree.label ? `${tree.label}: ${text}` : text);
  const newestOf = ({ state, worktree }: RepairTree): string => newestCommit(state.commits, worktree);
  const unchangedSince = ({ commits }: GateRefused): boolean => trees.every((tree, at) => newestOf(tree) === commits[at]);

  async function backTo(commits: string[], clearIgnored: boolean): Promise<PutBack> {
    for (const tree of trees) {
      const finding = await tree.worktree.tampering();
      if (finding) return { kind: "tampered", finding: named(tree, finding) };
    }
    // A reset would delete a commit somebody else made in one of these worktrees
    for (const tree of trees) {
      const { worktree, state } = tree;
      const history = await historyOf(runner, gitPath, worktree.path, startOf(worktree), state.commits, worktree.continuedFrom !== null);
      if (history.kind !== "ours") return { kind: "failed", why: named(tree, history.why), atCommit: false, ...(history.kind === "changed" ? { foreign: true } : {}) };
    }
    const failed: string[] = [];
    let atCommit = true;
    for (const [at, tree] of trees.entries()) {
      const back = await putBack(runner, gitPath, tree.worktree, commits[at] || startOf(tree.worktree), onOwnCommands, clearIgnored ? tree.ignoredBeforeSteps : undefined);
      if (back.kind === "tampered") return { ...back, finding: named(tree, back.finding) };
      if (back.kind === "failed") {
        failed.push(named(tree, back.why));
        atCommit &&= back.atCommit;
      }
    }
    return failed.length > 0 ? { kind: "failed", why: failed.join("; "), atCommit } : { kind: "done" };
  }

  async function dropRepair(refused: GateRefused): Promise<PutBack> {
    const { commits } = refused;
    const back = await backTo(commits, false);
    if (back.kind === "failed") log(`the worktree could not be put back after a repair: ${back.why}`);
    for (const [at, { state }] of trees.entries()) {
      // Whatever became of the worktree: a repair that was not taken is no commit of this run's to push
      state.commits = state.commits.slice(0, state.commits.indexOf(commits[at]) + 1);
      state.checks = saidBefore.get(refused)?.[at] ?? state.checks;
      if (back.kind === "done") state.uncommittedWork = false;
      if (back.kind !== "tampered") state.committed = state.commits.length > 0;
    }
    return back;
  }

  const leftBy = (back: PutBack): LeftBehind => {
    if (back.kind !== "failed") return PUT_BACK;
    const places = trees.map((tree) => named(tree, `\`${tree.worktree.path}\``)).join("; ");
    return { unclean: notPutBack(places, back.why), atRefused: back.atCommit };
  };

  /** The repair of `refused` came to nothing, so the run ends as that refusal left it. */
  async function endUnrepaired(refused: GateRefused, how: string, quoted = ""): Promise<void> {
    const back = await dropRepair(refused);
    if (back.kind === "tampered") return ends.tampered(`refusing to go on after a repair: the checkout now has ${back.finding}`);
    const left = leftBy(back);
    await ends.refused(refused, unrepaired(answered.filter((earlier) => earlier !== refused), how, quoted, left.unclean || undefined), left);
  }

  async function notReadyFor(refused: GateRefused): Promise<PutBack> {
    const back = await backTo(refused.commits, true);
    if (back.kind !== "done") return back;
    const ignored: IgnoredFiles[] = [];
    for (const tree of trees) {
      const now = await ignoredFiles(runner, gitPath, tree.worktree.path);
      if (now.kind === "unreadable") return { kind: "failed", why: named(tree, now.detail), atCommit: true };
      ignored.push(now);
    }
    for (const [at, tree] of trees.entries()) tree.ignoredBeforeSteps = ignored[at];
    return back;
  }

  async function whyNotTaken({ commits }: GateRefused): Promise<string | null> {
    for (const tree of trees) {
      const leftover = await unfinishedWork(tree);
      if (leftover) return named(tree, leftover);
    }
    for (const [at, tree] of trees.entries()) {
      const commit = newestOf(tree);
      if (commit === commits[at]) continue;
      const why = await refusalOfRepair(runner, gitPath, tree.worktree.path, commits[at] || startOf(tree.worktree), commit, tree.ignoredBeforeSteps).catch(
        (error) => `it could not be looked through: ${String(error)}`,
      );
      if (why) return named(tree, why);
    }
    return null;
  }

  async function repair(refused: GateRefused, position: number): Promise<AfterRefusal> {
    const asRefused = (why = ""): AfterRefusal => ({ kind: "refused", sentBack: sentBackBefore(answered, why) });
    const unrepairedAs = async (how: string, quoted = ""): Promise<AfterRefusal> => {
      await endUnrepaired(refused, how, quoted);
      return { kind: "ended" };
    };
    const writer = writerBefore(sequence, position);
    if (writer === -1 || !refused.commits.some(Boolean) || !mayBeRepaired(refused.verdict, refused.onBase)) return asRefused();
    const last = position <= recheckUntil ? answered.at(-1) : undefined;
    if (last && failsAlike(last, refused)) {
      await endUnrepaired(last, "and the same check then failed in the same way");
      return { kind: "ended" };
    }
    if (answered.length >= MAX_REPAIRS) return asRefused("That is the most it does in one run.");
    if (trees.some(({ state }) => state.pushedCommit !== "")) return asRefused("The worker did not send this back to the agent, because an earlier step had already pushed.");
    if (remainingMs() < MIN_REPAIR_MS) return asRefused("The worker did not send this back to the agent: less than 5 minutes of the run were left.");

    const ready = await notReadyFor(refused);
    if (ready.kind === "tampered") {
      await ends.tampered(`refusing to start a repair: the checkout now has ${ready.finding}`);
      return { kind: "ended" };
    }
    if (ready.kind === "failed" && ready.foreign) return asRefused(`The worker did not send this back to the agent: ${inBrief(ready.why)}.`);
    if (ready.kind === "failed") return asRefused(`The worker did not send this back to the agent, because what the check left behind could not be cleared: ${inBrief(ready.why)}`);

    repairs += 1;
    underRepair = { refused, taken: false };
    justRefused = null;
    const outcome = await write(sequence[writer], writer, refusedNote(refused), (usd) => {
      onCost(usd);
      costUsd += usd ?? 0;
    });
    if (await ends.stopped()) return { kind: "ended" };

    switch (outcome.kind) {
      case "asked":
        await ends.asked(outcome.question, refused);
        return { kind: "ended" };
      case "tampered":
        if (outcome.picture) return unrepairedAs(`but what it did was not taken: it put ${inBrief(outcome.finding)} into the change${outcome.repository ? ` in ${outcome.repository}` : ""}`);
        await ends.tampered(outcome.message);
        return { kind: "ended" };
      case "usage_limit":
        return unrepairedAs("but it reached its usage limit");
      case "timeout":
        return unrepairedAs("but it ran out of time");
      case "machine_fault":
        await endUnrepaired(refused, `but this machine could not run it: ${inBrief(outcome.message)}`);
        return { kind: "ended", machineFault: outcome.message };
      case "error":
        return unrepairedAs(`but it failed: ${inBrief(outcome.message)}`);
      case "blocked":
        return unrepairedAs(outcome.notCaused ? "and it answered that this change did not cause it" : "and it answered that it could not repair it", inItsWords(outcome.reason));
    }

    if (unchangedSince(refused)) return unrepairedAs("and it changed nothing");
    const why = await whyNotTaken(refused);
    if (why) return unrepairedAs(`but what it did was not taken: ${inBrief(why)}`);

    answered.push(refused);
    saidBefore.set(refused, trees.map(({ state }) => state.checks));
    for (const { state } of trees) state.checks = [];
    underRepair = { refused, taken: true };
    recheckUntil = Math.max(recheckUntil, position);
    return { kind: "repaired" };
  }

  return {
    answered: answered as readonly GateRefused[],
    count: () => repairs,
    costUsd: () => costUsd,
    repair,
    endUnrepaired,
    refusedBy(gate: string, verdict: GateResult, repository?: string): void {
      justRefused = { gate, verdict, repository };
    },
    /** The refusal whose repair this position judges again. */
    rechecking(position: number): GateRefused | undefined {
      if (position <= recheckUntil) return answered.at(-1);
      underRepair = null;
      return undefined;
    },
    endUnjudged: (rechecking: GateRefused, gate: string, reason: string, repository = "") =>
      endUnrepaired(rechecking, `but the ${gate} gate could not judge ${repository || "it again"}: ${inBrief(reason)}`),
    endHurried: (rechecking: GateRefused, gate: string, reason: string, repository = "") =>
      endUnrepaired(rechecking, `but the ${gate} gate${repository ? ` in ${repository}` : ""}, with too little of the run left for its usual time, did not pass it: ${inBrief(reason)}`),
    endOutOfRunTime: (rechecking: GateRefused) => endUnrepaired(rechecking, "but the run reached its time limit before the change was checked again"),
    /** What a run that is being stopped says of a repair under way. One that nobody has looked through is taken back first. */
    async atStop(): Promise<{ note: string } & LeftBehind> {
      const note = justRefused ? stoppedOverRefusal(justRefused) : underRepair ? stoppedInRepair(underRepair.refused, underRepair.taken) : "";
      if (!underRepair || underRepair.taken) return { note, ...PUT_BACK };
      if (unchangedSince(underRepair.refused) && !trees.some(({ state }) => state.uncommittedWork)) return { note, ...PUT_BACK };
      return { note, ...leftBy(await dropRepair(underRepair.refused)) };
    },
  };
}
