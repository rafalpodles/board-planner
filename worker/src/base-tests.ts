import type { GateCommands } from "./gates/gate-commands.js";
import { commandNotFound, COMPARED_AT_MOST, countOf, packageNotFound } from "./gates/suite-failure.js";
import type { SuiteFailure } from "./gates/suite-failure.js";
import type { BaseAccess, BaseCheckout } from "./workspace.js";
import { ClaimedTask, DiffStats, Gate, SnapshotEntry } from "./types.js";

export type UndecidedReason =
  | "no-time"
  | "stopped"
  /** The checkout, the gate or the confinement failed, and the repository said nothing. */
  | "could-not-run"
  | "base-does-not-build"
  | "tests-did-not-finish"
  /** The same program is missing with the change and without it, and no gate of the agent installs any: its or the board's settings. */
  | "command-not-found"
  /** As above for a package. */
  | "not-installed"
  /** Both runs failed, and what they printed does not show that it is for the same reason. */
  | "cannot-compare";

/** Whether the tests a change failed were already red on the commit it started from. "red-on-base" only where nothing they print speaks against it. */
export type BaseTestsAnswer =
  | {
      kind: "red-on-base";
      remote: string;
      baseSha: string;
      /** Every test that fails with the change, as often without it. Empty where the runner names none. */
      tests: string[];
      /** What the suite printed last, for a person where no test is named. */
      lastLines: string[];
      /** How many runs they ended since this worker last saw them pass on base, this one included. */
      sincePassed: number;
      /** The gates that ran on base, for asking it again. */
      entries: SnapshotEntry[];
    }
  | { kind: "only-with-change"; newlyRed: string[]; alreadyRed: string[] }
  | {
      kind: "undecided";
      reason: UndecidedReason;
      why: string;
      /** What was printed, where that is the rest of why. */
      output?: string;
    };

export interface BaseTestsQuestion {
  task: ClaimedTask;
  base: BaseAccess;
  baseSha: string;
  /** What the gate said of the suite with the change in it. */
  failure: SuiteFailure;
  commands: GateCommands;
  /** The gates to run on base, in order, the test gate last: a build before it is what installs the dependencies. */
  entries: SnapshotEntry[];
  gateFor: (entry: SnapshotEntry, timeoutMs: number) => Gate | null;
  /** What the run has left for the next of them, 0 where that is not worth starting. */
  timeoutFor: () => number;
  signal?: AbortSignal;
}

export type RunOnBase = Omit<BaseTestsQuestion, "failure">;

export interface BaseTests {
  ask(question: BaseTestsQuestion): Promise<BaseTestsAnswer>;
  /** Runs them on base whatever is remembered of it, and compares them with nothing. */
  runOnBase(question: RunOnBase): Promise<"green" | "red" | Undecided>;
  /** The suite passed with a change in it: base may pass by now, or the change may be what repairs it. */
  passed(remote: string, commands: GateCommands): void;
}

export type Undecided = Extract<BaseTestsAnswer, { kind: "undecided" }>;
const undecided = (reason: UndecidedReason, why: string, output?: string): Undecided => ({ kind: "undecided", reason, why, ...(output ? { output } : {}) });

/** For a log, which has no use for the two apart. */
export const inFull = ({ why, output }: Undecided): string => (output ? `${why}: ${output}` : why);

type OnBase = { kind: "green" } | { kind: "red"; failure: SuiteFailure };

// Only ever a red one. A green one that is remembered while the database the tests need goes down
// would charge every run to its agent
const REMEMBER_MS = 6 * 60 * 60_000;
const MAX_REMEMBERED = 50;
const MAX_LINES_REMEMBERED = 200_000;
// Runs that pass do not ask base, so a count that is older than this may have a repair in the middle of it
const COUNTED_MS = 24 * 60 * 60_000;
const MAX_TESTS_REMEMBERED = 20_000;

const NOTHING_CHANGED: Omit<DiffStats, "headSha"> = {
  changedLines: 0,
  changedFiles: [],
  patch: "",
  truncated: false,
  symlinks: [],
  unchangedLinks: [],
  faultyLinks: [],
  suppressedDiffs: [],
  gitlinks: [],
};

export function createBaseTests(
  log: (message: string) => void = () => {},
  now: () => number = Date.now,
  on: {
    /** The suite passed on base. */
    green?: (base: Pick<BaseAccess, "remote" | "branch">, commands: GateCommands, entries: SnapshotEntry[]) => void;
    /** It passed with a change in it, which says nothing certain of base. */
    passedWithChange?: (remote: string, commands: GateCommands) => void;
  } = {},
): BaseTests {
  const remembered = new Map<string, { failure: SuiteFailure; suite: string; at: number }>();
  const redRuns = new Map<string, { count: number; at: number }>();

  const suiteOf = (remote: string, commands: GateCommands) =>
    JSON.stringify([remote, commands.installCommand, commands.buildCommand, commands.testCommand, commands.workingDirectory]);
  const gatesOf = ({ base, commands, entries }: RunOnBase) => JSON.stringify([suiteOf(base.remote, commands), base.branch, gateKindsOf(entries)]);
  const keyOf = (question: RunOnBase) => JSON.stringify([gatesOf(question), question.baseSha]);

  function recall(key: string): SuiteFailure | null {
    const entry = remembered.get(key);
    if (!entry) return null;
    if (now() - entry.at < REMEMBER_MS) return entry.failure;
    remembered.delete(key);
    return null;
  }

  function remember(key: string, suite: string, failure: SuiteFailure): void {
    remembered.delete(key);
    remembered.set(key, { failure, suite, at: now() });
    let lines = [...remembered.values()].reduce((sum, entry) => sum + (entry.failure.lines?.size ?? 0), 0);
    for (const [oldest, entry] of remembered) {
      if (remembered.size <= MAX_REMEMBERED && (lines <= MAX_LINES_REMEMBERED || oldest === key)) break;
      remembered.delete(oldest);
      lines -= entry.failure.lines?.size ?? 0;
    }
  }

  function countedOf(question: RunOnBase): { count: number; at: number } | null {
    const counted = redRuns.get(gatesOf(question));
    return counted && now() - counted.at < COUNTED_MS ? counted : null;
  }

  function forget(suite: string): void {
    for (const [key, entry] of remembered) if (entry.suite === suite) remembered.delete(key);
  }

  async function run(question: RunOnBase): Promise<OnBase | Undecided> {
    const ran = await runOnBase(question, log);
    const suite = suiteOf(question.base.remote, question.commands);
    if (ran.kind === "green") {
      forget(suite);
      redRuns.delete(gatesOf(question));
      on.green?.(question.base, question.commands, question.entries);
    }
    if (ran.kind === "red") {
      remember(keyOf(question), suite, ran.failure);
      const counted = countedOf(question);
      if (counted) counted.at = now();
    }
    return ran;
  }

  return {
    async ask(question) {
      const { base, baseSha, commands, entries, failure } = question;
      const counted = countedOf(question)?.count ?? 0;
      let onBase = recall(keyOf(question));
      if (onBase) {
        log(`${question.task.taskKey}: the tests were run on base ${baseSha.slice(0, 10)} earlier, and were red`);
      } else {
        const ran = await run(question);
        if (ran.kind === "undecided") return ran;
        if (ran.kind === "green") return { kind: "only-with-change", newlyRed: failure.tests, alreadyRed: [] };
        onBase = ran.failure;
      }

      const installs = entries.some((entry) => entry.gateKind === "build") || commands.installCommand !== "";
      const compared = compare(failure, onBase, installs);
      if (compared.kind !== "same") return compared;
      const sincePassed = counted + 1;
      redRuns.set(gatesOf(question), { count: sincePassed, at: now() });
      return { kind: "red-on-base", remote: base.remote, baseSha, tests: failure.tests, lastLines: failure.lastLines, sincePassed, entries };
    },

    async runOnBase(question) {
      const ran = await run(question);
      return ran.kind === "undecided" ? ran : ran.kind;
    },

    passed(remote, commands) {
      forget(suiteOf(remote, commands));
      on.passedWithChange?.(remote, commands);
    },
  };
}

// A shell's 128 and a signal's number, and what Node gives a process that left no code
const crashed = ({ code }: SuiteFailure) => code < 0 || code > 128;

/** What is in `counts` more often than in `than`, by as many as it is more. */
function beyond(counts: Map<string, number>, than: Map<string, number>): string[] {
  return [...counts].flatMap(([text, count]) => Array<string>(Math.max(0, count - (than.get(text) ?? 0))).fill(text));
}

/** Same where nothing fails with the change that does not fail without it; fixing some of them is not another failure. */
function compare(
  withChange: SuiteFailure,
  onBase: SuiteFailure,
  installs: boolean,
): { kind: "same" } | Exclude<BaseTestsAnswer, { kind: "red-on-base" }> {
  const unlike = (why: string, output?: string) => undecided("cannot-compare", `the tests fail on base too, ${why}`, output);
  if (withChange.code !== onBase.code && (crashed(withChange) || crashed(onBase))) {
    return unlike("and one of the two runs crashed before it could name them all");
  }
  const named = withChange.tests.length > 0 && onBase.tests.length > 0;
  if (named) {
    const newlyRed = beyond(countOf(withChange.tests), countOf(onBase.tests));
    if (newlyRed.length > 0) {
      return { kind: "only-with-change", newlyRed, alreadyRed: beyond(countOf(withChange.tests), countOf(newlyRed)) };
    }
  }
  if (!withChange.lines || !onBase.lines) return unlike(`and print more than can be compared, which is ${COMPARED_AT_MOST}`);
  if (!installs && commandNotFound(withChange) && commandNotFound(onBase)) {
    return undecided("command-not-found", "a program the test command runs was not found, with this change and without it, and no gate of this agent installs anything before the tests");
  }
  if (!installs && packageNotFound(withChange) && packageNotFound(onBase)) {
    return undecided("not-installed", "a package was not found, with this change and without it, and no gate of this agent installs any before the tests");
  }
  if (withChange.tests.length > 0 !== onBase.tests.length > 0) return unlike("and only one of the two runs says which");
  if (withChange.code !== onBase.code) return unlike(`with exit code ${onBase.code} and not ${withChange.code}`);
  if (!named && (!withChange.fingerprint || withChange.fingerprint !== onBase.fingerprint)) return unlike("and the output names no test to compare");
  for (const [line, times] of withChange.lines) {
    if (times > (onBase.lines.get(line) ?? 0)) return unlike("and this is printed only with the change, or more often", line);
  }
  return { kind: "same" };
}

export const gateKindsOf = (entries: SnapshotEntry[]): string => entries.map((entry) => entry.gateKind).join();

export const buildBefore = (sequence: SnapshotEntry[], position: number): SnapshotEntry | undefined =>
  sequence.slice(0, position).filter((entry) => entry.kind === "gate" && entry.gateKind === "build").at(-1);

/** The gates that say what the tests need before they run on base: the last build before them, and the tests. */
export function entriesForBase(sequence: SnapshotEntry[], position: number): SnapshotEntry[] {
  const build = buildBefore(sequence, position);
  return build ? [build, sequence[position]] : [sequence[position]];
}

async function runOnBase(question: RunOnBase, log: (message: string) => void): Promise<OnBase | Undecided> {
  const { task, base, baseSha, entries, gateFor, timeoutFor, signal } = question;
  let checkout: BaseCheckout | null = null;
  try {
    for (const [index, entry] of entries.entries()) {
      const timeoutMs = timeoutFor();
      if (timeoutMs <= 0) return undecided("no-time", `the run had no time left for ${entry.name} on base`);
      const gate = gateFor(entry, timeoutMs);
      if (!gate) return undecided("could-not-run", `this worker implements no gate of kind ${JSON.stringify(entry.gateKind ?? "")}`);
      checkout ??= await base.checkoutBase(task.taskKey, baseSha);
      if (signal?.aborted) return undecided("stopped", "the run was stopped");
      const verdict = await gate.run({
        worktreePath: checkout.path,
        worktreeDir: checkout.dir,
        gateHome: checkout.gateHome,
        checkoutGitDir: checkout.checkoutGitDir,
        task,
        result: { status: "completed", summary: "", filesChanged: [], testsAdded: [], blockedReason: "" },
        diff: { ...NOTHING_CHANGED, headSha: baseSha },
        signal,
      });
      // A suite the stop killed exits like one that failed
      if (signal?.aborted) return undecided("stopped", "the run was stopped");
      if (verdict.ok) continue;
      const last = index === entries.length - 1;
      if (last && verdict.suite) return { kind: "red", failure: { ...verdict.suite, tests: verdict.suite.tests.slice(0, MAX_TESTS_REMEMBERED) } };
      const reason = verdict.machineFault ? "could-not-run" : timeoutFor() <= 0 ? "no-time" : last ? "tests-did-not-finish" : "base-does-not-build";
      return undecided(reason, `${entry.name} did not pass on base`, verdict.reason);
    }
    return { kind: "green" };
  } catch (error) {
    return undecided("could-not-run", "base could not be tested", String(error));
  } finally {
    try {
      checkout?.discard();
    } catch (error) {
      log(`${task.taskKey}: the checkout of base could not be removed: ${String(error)}`);
    }
  }
}
