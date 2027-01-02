import { describe, expect, it, vi } from "vitest";
import { claimedTask } from "./__fixtures__/task.js";
import { BaseTestsQuestion, createBaseTests, entriesForBase, RunOnBase } from "./base-tests.js";
import { NPM_GATES } from "./gates/gate-commands.js";
import { suiteFailure } from "./gates/suite-failure.js";
import type { SuiteFailure } from "./gates/suite-failure.js";
import type { Gate, GateContext, GateResult, SnapshotEntry } from "./types.js";

const SHA = "a".repeat(40);
const entry = (gateKind: string, kind: "gate" | "step" = "gate"): SnapshotEntry => ({
  key: gateKind, kind, name: gateKind, prompt: "", capability: "read-only", model: "", fallbackModel: "", deterministic: false, gateKind, params: {},
});
const failing = (...tests: string[]): SuiteFailure => ({ code: 1, tests, lines: new Map(), fingerprint: `of ${tests.join()}`, lastLines: ["last"] });
const unnamed = (fingerprint: string, code = 1): SuiteFailure => ({ code, tests: [], lines: new Map(), fingerprint, lastLines: ["last"] });
const red = (suite: SuiteFailure): GateResult => ({ ok: false, reason: "the test suite failed", suite });
const GREEN: GateResult = { ok: true, reason: "" };

function rig(onBase: Record<string, GateResult | (() => Promise<GateResult>)> = {}) {
  const discard = vi.fn();
  const contexts: GateContext[] = [];
  const checkout = { path: "/w/base", dir: { path: "/w/base" }, gateHome: { path: "/w/base.home" }, checkoutGitDir: "/repo/.git", discard };
  const base = {
    remote: "git@github.com:acme/api.git",
    branch: "main",
    checkoutBase: vi.fn(async () => checkout as never),
    changedOnBase: vi.fn(),
    baseHead: vi.fn(),
    fetchBase: vi.fn(),
  };
  const gateFor = vi.fn(
    (asked: SnapshotEntry): Gate | null => ({
      name: asked.key,
      run: async (context) => {
        contexts.push(context);
        const answer = onBase[asked.gateKind ?? ""] ?? GREEN;
        return typeof answer === "function" ? answer() : answer;
      },
    }),
  );
  let clock = 0;
  const log = vi.fn();
  const on = { green: vi.fn(), passedWithChange: vi.fn() };
  const tests = createBaseTests(log, () => clock, on);
  const ask = (failure: SuiteFailure, over: Partial<BaseTestsQuestion> = {}) =>
    tests.ask({ task: claimedTask(), base, baseSha: SHA, failure, commands: NPM_GATES, entries: [entry("build"), entry("test-run")], gateFor, timeoutFor: () => 60_000, ...over });
  return { ask, tests, log, on, base, gateFor, discard, contexts, checkout, pass: (ms: number) => (clock += ms) };
}

describe("whether the tests were red before the change", () => {
  it("is yes when every test that fails with it fails without it, and names them", async () => {
    const r = rig({ "test-run": red(failing("a", "b", "c")) });
    expect(await r.ask(failing("a", "b"))).toEqual({
      kind: "red-on-base", remote: r.base.remote, baseSha: SHA, tests: ["a", "b"], lastLines: ["last"], sincePassed: 1, entries: [entry("build"), entry("test-run")],
    });
  });

  it("is no when one of them passes without it, and says which", async () => {
    const r = rig({ "test-run": red(failing("a")) });
    expect(await r.ask(failing("a", "b"))).toEqual({ kind: "only-with-change", newlyRed: ["b"], alreadyRed: ["a"] });
  });

  it("is no when one name fails more often with it, since two tests can have one name", async () => {
    const r = rig({ "test-run": red(failing("adds", "takes")) });
    expect(await r.ask(failing("adds", "adds", "takes"))).toEqual({ kind: "only-with-change", newlyRed: ["adds"], alreadyRed: ["adds", "takes"] });
    expect(await rig({ "test-run": red(failing("adds", "adds")) }).ask(failing("adds", "adds"))).toMatchObject({ kind: "red-on-base", tests: ["adds", "adds"] });
  });

  it.each<[string, Partial<SuiteFailure>, Partial<SuiteFailure>, string, string?]>([
    ["the exit codes differ", { code: 2 }, {}, "with exit code 1 and not 2"],
    ["the change prints a line base does not", { lines: new Map([["old", 1], ["f.go", 1]]) }, { lines: new Map([["old", 1]]) }, "only with the change", "f.go"],
    ["the change prints one line more often", { lines: new Map([["error TS2322", 2]]) }, { lines: new Map([["error TS2322", 1]]) }, "only with the change", "error TS2322"],
    ["the change prints too many lines to compare", { lines: null }, {}, "50,000 lines or 5 million characters"],
    ["base prints too many lines to compare", {}, { lines: null }, "50,000 lines or 5 million characters"],
  ])("is undecided when the old tests fail on both and %s", async (_what, withChange, onBase, why, output) => {
    const answer = await rig({ "test-run": red({ ...failing("a"), ...onBase }) }).ask({ ...failing("a"), ...withChange });
    expect(answer).toEqual({ kind: "undecided", reason: "cannot-compare", why: expect.stringContaining(why), ...(output ? { output } : {}) });
  });

  it("is no, and names the test, when a test fails only with the change however much is printed", async () => {
    const answer = await rig({ "test-run": red({ ...failing("a"), lines: null }) }).ask({ ...failing("a", "b"), lines: null });
    expect(answer).toEqual({ kind: "only-with-change", newlyRed: ["b"], alreadyRed: ["a"] });
  });

  // Each check after the tests says nothing that sounds like an error, and is why the suite fails now
  it.each([
    ["go test and gofmt", "--- FAIL: TestOld (0.00s)\n    a_test.go:3: x\nFAIL\nFAIL\tex.com/m\t0.2s\nFAIL\n", "run gofmt on:\nf.go\n"],
    ["node --test and a generated file", "✖ old (0.4ms)\nℹ tests 1\nℹ fail 1\n\ntest at a.test.mjs:2:1\n✖ old (0.4ms)\n  Error: y\n", "diff --git a/gen.ts b/gen.ts\n-export const a = 1;\n+export const a = 2;\n"],
    ["node --test and a check drawn over its own ticks", "✖ old (0.4ms)\n\ntest at a.test.mjs:2:1\n✖ old (0.4ms)\n", "✓ a.go\rf.go\r"],
  ])("is undecided when %s is the command and only the second fails because of the change", async (_what, tests, check) => {
    const ran = (stdout: string) => suiteFailure({ code: 1, stdout, stderr: "" }, []);
    const r = rig({ "test-run": red(ran(tests)) });
    expect(await r.ask(ran(tests + check))).toMatchObject({ kind: "undecided", reason: "cannot-compare" });
    expect(await r.ask(ran(tests))).toMatchObject({ kind: "red-on-base" });
  });

  it.each([["Coverage: 85% (required: 80%)", "Coverage: 12% (required: 80%)"], ["render: 190ms (budget 200ms)", "render: 900ms (budget 200ms)"], ["dist/app.js:400000 (limit 500000)", "dist/app.js:900000 (limit 500000)"], ["3 skipped (at most 10)", "12 skipped (at most 10)"]])(
    "is undecided when a check prints its value both times and it went from %s to %s",
    async (before, after) => {
      const ran = (check: string) => suiteFailure({ code: 1, stdout: ` FAIL  a.test.ts > adds\n${check}\n`, stderr: "" }, []);
      const r = rig({ "test-run": red(ran(before)) });
      expect(await r.ask(ran(after))).toMatchObject({ kind: "undecided", reason: "cannot-compare", output: after });
      expect(await r.ask(ran(before))).toMatchObject({ kind: "red-on-base" });
    },
  );

  it("is yes when base prints lines the change does not, which is a change that put some right", async () => {
    const onBase = { ...failing("a", "b"), lines: new Map([["old", 2], ["older", 1]]) };
    expect(await rig({ "test-run": red(onBase) }).ask({ ...failing("a"), lines: new Map([["old", 1]]) })).toMatchObject({ kind: "red-on-base", tests: ["a"] });
  });

  it("is undecided when a program is missing on both and no gate installed any, and base's fault when one did", async () => {
    const missing = { ...unnamed("x", 127), lines: new Map([["sh: vitest: command not found", 1]]) };
    const ask = (over: Partial<BaseTestsQuestion>) => rig({ "test-run": red(missing) }).ask(missing, over);
    expect(await ask({ entries: [entry("test-run")] })).toEqual({ kind: "undecided", reason: "command-not-found", why: expect.stringContaining("no gate of this agent installs") });
    expect(await ask({})).toMatchObject({ kind: "red-on-base" });
    expect(await ask({ entries: [entry("test-run")], commands: { ...NPM_GATES, installCommand: "make deps", testCommand: "make test" } })).toMatchObject({ kind: "red-on-base" });
    expect(await rig({ "test-run": red(failing("a")) }).ask({ ...failing("a"), code: 127 })).toMatchObject({ reason: "cannot-compare" });
  });

  it("is undecided when a package is missing on both and no gate installed any", async () => {
    const missing = { ...failing("a.test.js"), lines: new Map([["Error: Cannot find package 'left-pad' imported from a.test.js", 1]]) };
    const ask = (over: Partial<BaseTestsQuestion>) => rig({ "test-run": red(missing) }).ask(missing, over);
    expect(await ask({ entries: [entry("test-run")] })).toMatchObject({ kind: "undecided", reason: "not-installed" });
    expect(await ask({})).toMatchObject({ kind: "red-on-base" });
    expect(await ask({ entries: [entry("test-run")], commands: { ...NPM_GATES, installCommand: "make deps", testCommand: "make test" } })).toMatchObject({ kind: "red-on-base" });
  });

  it("is no when base is green, a test that fails now and then included", async () => {
    expect(await rig().ask(failing("a"))).toEqual({ kind: "only-with-change", newlyRed: ["a"], alreadyRed: [] });
  });

  it("is yes for a runner that names no test only when it printed the same", async () => {
    expect(await rig({ "test-run": red(unnamed("x")) }).ask(unnamed("x"))).toMatchObject({ kind: "red-on-base", tests: [], lastLines: ["last"] });
    expect(await rig({ "test-run": red(unnamed("x")) }).ask(unnamed("y"))).toMatchObject({ kind: "undecided" });
    expect(await rig({ "test-run": red(unnamed("x", 2)) }).ask(unnamed("x"))).toMatchObject({ kind: "undecided" });
    expect(await rig({ "test-run": red(unnamed("")) }).ask(unnamed(""))).toMatchObject({ kind: "undecided" });
  });

  it("is undecided when only one of the two names its tests", async () => {
    expect(await rig({ "test-run": red(unnamed("x")) }).ask(failing("a"))).toMatchObject({ kind: "undecided" });
    expect(await rig({ "test-run": red(failing("a")) }).ask(unnamed("x"))).toMatchObject({ kind: "undecided" });
  });

  it("is undecided when a run was killed, since it may have named only the first of its tests", async () => {
    expect(await rig({ "test-run": red(failing("a", "b")) }).ask({ ...failing("a"), code: 137 })).toMatchObject({ kind: "undecided" });
  });

  it.each<[string, Record<string, GateResult | (() => Promise<GateResult>)>, string, string]>([
    ["the build fails there", { build: { ok: false, reason: "build failed" } }, "base-does-not-build", "build failed"],
    ["the tests time out there", { "test-run": { ok: false, reason: "the test suite timed out after 5ms" } }, "tests-did-not-finish", "timed out"],
    ["this machine cannot confine it", { "test-run": { ok: false, reason: "no sandbox", machineFault: true } }, "could-not-run", "no sandbox"],
    ["this machine cannot confine the build", { build: { ok: false, reason: "no sandbox", machineFault: true } }, "could-not-run", "no sandbox"],
    ["a gate throws", { "test-run": async () => { throw new Error("spawn failed"); } }, "could-not-run", "spawn failed"],
  ])("is undecided when %s, and is asked again next time", async (_why, onBase, reason, why) => {
    const r = rig(onBase);
    const answer = await r.ask(failing("a"));
    expect(answer).toMatchObject({ kind: "undecided", reason, output: expect.stringContaining(why) });
    await r.ask(failing("a"));
    expect(r.base.checkoutBase).toHaveBeenCalledTimes(2);
    expect(r.discard).toHaveBeenCalledTimes(2);
  });

  it("is undecided when the checkout cannot be made", async () => {
    const r = rig();
    r.base.checkoutBase.mockRejectedValue(new Error("disk full"));
    expect(await r.ask(failing("a"))).toEqual({ kind: "undecided", reason: "could-not-run", why: "base could not be tested", output: "Error: disk full" });
  });

  it("is undecided once the run has no time, without a checkout", async () => {
    const r = rig();
    expect(await r.ask(failing("a"), { timeoutFor: () => 0 })).toMatchObject({ kind: "undecided", reason: "no-time" });
    expect(r.base.checkoutBase).not.toHaveBeenCalled();
  });

  it("is undecided for want of time, and not of a build, when the build used up what the run had", async () => {
    const left = [40_000, 0];
    const r = rig({ build: { ok: false, reason: "the build timed out after 40000ms" } });
    expect(await r.ask(failing("a"), { timeoutFor: () => left.shift() ?? 0 })).toMatchObject({ reason: "no-time" });
  });

  it("is undecided when the run is stopped while base is running, which the gate hears of", async () => {
    const stop = new AbortController();
    const r = rig({ "test-run": async () => { stop.abort(); return red(failing("a")); } });
    expect(await r.ask(failing("a"), { signal: stop.signal })).toEqual({ kind: "undecided", reason: "stopped", why: "the run was stopped" });
    expect(r.contexts.map(({ signal }) => signal)).toEqual([stop.signal, stop.signal]);
  });

  it("is undecided when the run is stopped while the checkout is made, without a gate", async () => {
    const stop = new AbortController();
    const r = rig();
    r.base.checkoutBase.mockImplementation(async () => { stop.abort(); return r.checkout as never; });
    expect(await r.ask(failing("a"), { signal: stop.signal })).toMatchObject({ kind: "undecided", reason: "stopped" });
    expect(r.contexts).toEqual([]);
    expect(r.discard).toHaveBeenCalledOnce();
  });

  it("is what the tests said, when the checkout cannot be removed after them", async () => {
    const r = rig({ "test-run": red(failing("a")) });
    r.discard.mockImplementation(() => { throw new Error("busy"); });
    expect(await r.ask(failing("a"))).toMatchObject({ kind: "red-on-base" });
    expect(r.log).toHaveBeenCalledWith(expect.stringContaining("busy"));
  });
});

describe("the run on base", () => {
  it("is the run's own gates, in order, over the base checkout and nothing of the run's", async () => {
    const r = rig({ "test-run": red(failing("a")) });
    await r.ask(failing("a"));
    expect(r.gateFor.mock.calls.map(([asked]) => asked.gateKind)).toEqual(["build", "test-run"]);
    for (const context of r.contexts) {
      expect(context).toMatchObject({ worktreePath: "/w/base", worktreeDir: r.checkout.dir, gateHome: r.checkout.gateHome, checkoutGitDir: "/repo/.git", diff: { headSha: SHA, changedFiles: [] } });
    }
    expect(r.discard).toHaveBeenCalledOnce();
  });

  it("gives each gate what the run has left then", async () => {
    const left = [50_000, 20_000];
    const r = rig();
    await r.ask(failing("a"), { timeoutFor: () => left.shift() ?? 0 });
    expect(r.gateFor.mock.calls.map((call) => (call as unknown[])[1])).toEqual([50_000, 20_000]);
  });

  it("takes the last build before the tests, which is the one that installed what they need", () => {
    const sequence = [entry("", "step"), entry("build"), entry("review"), { ...entry("build"), key: "second" }, entry("test-run"), { ...entry("build"), key: "after" }];
    expect(entriesForBase(sequence, 4).map(({ key }) => key)).toEqual(["second", "test-run"]);
    expect(entriesForBase([entry("", "step"), entry("test-run")], 1).map(({ key }) => key)).toEqual(["test-run"]);
  });
});

describe("what is remembered of a base commit", () => {
  it("is that it was red, for the next task", async () => {
    const r = rig({ "test-run": red(failing("a")) });
    const first = await r.ask(failing("a"));
    const second = await r.ask(failing("a"), { task: { ...claimedTask(), taskKey: "BP-2" } });
    expect(second.kind).toBe(first.kind);
    expect(r.base.checkoutBase).toHaveBeenCalledOnce();
  });

  it.each<[string, Partial<BaseTestsQuestion>]>([
    ["commit", { baseSha: "b".repeat(40) }],
    ["test command", { commands: { ...NPM_GATES, testCommand: "make test" } }],
    ["install command", { commands: { ...NPM_GATES, installCommand: "make deps" } }],
    ["working directory", { commands: { ...NPM_GATES, workingDirectory: "web" } }],
    ["repository", { base: { ...rig().base, remote: "git@github.com:acme/web.git" } }],
    ["build before the tests", { entries: [entry("test-run")] }],
  ])("is not what another %s is answered with", async (_what, over) => {
    const r = rig({ "test-run": red(failing("a")) });
    await r.ask(failing("a"));
    await r.ask(failing("a"), over);
    expect(r.gateFor.mock.calls.filter(([asked]) => asked.gateKind === "test-run")).toHaveLength(2);
  });

  it("is never that it was green, since a database that goes down later would be every change's fault", async () => {
    let result = GREEN;
    const r = rig({ "test-run": async () => result });
    expect(await r.ask(failing("a"))).toMatchObject({ kind: "only-with-change" });
    result = red(failing("a"));
    expect(await r.ask(failing("a"))).toMatchObject({ kind: "red-on-base" });
  });

  it("is dropped once the suite passes, for every commit of that repository and no other's", async () => {
    const r = rig({ "test-run": red(failing("a")) });
    const web = { ...r.base, remote: "git@github.com:acme/web.git" };
    const all = [{ baseSha: "1" }, { baseSha: "2" }, { baseSha: "1", base: web }];
    for (const over of all) await r.ask(failing("a"), over);
    r.tests.passed(r.base.remote, NPM_GATES);
    r.base.checkoutBase.mockClear();
    for (const over of all) await r.ask(failing("a"), over);
    expect(r.base.checkoutBase.mock.calls.map((call) => (call as unknown[])[1])).toEqual(["1", "2"]);
  });

  it("is of fewer commits where each of them printed a great deal, and always of the last", async () => {
    const much = { ...failing("a"), lines: new Map(Array.from({ length: 90_000 }, (_, n): [string, number] => [`${n}`, 1])) };
    const r = rig({ "test-run": red(much) });
    for (const baseSha of ["1", "2", "3"]) await r.ask(failing("a"), { baseSha });
    r.base.checkoutBase.mockClear();
    for (const baseSha of ["3", "2"]) await r.ask(failing("a"), { baseSha });
    expect(r.base.checkoutBase).not.toHaveBeenCalled();
    await r.ask(failing("a"), { baseSha: "1" });
    expect(r.base.checkoutBase).toHaveBeenCalledOnce();

    const huge = rig({ "test-run": red({ ...failing("a"), lines: new Map(Array.from({ length: 200_001 }, (_, n): [string, number] => [`${n}`, 1])) }) });
    for (let n = 0; n < 2; n++) await huge.ask(failing("a"));
    expect(huge.base.checkoutBase).toHaveBeenCalledOnce();
  });

  it("is compared with each change for itself", async () => {
    const r = rig({ "test-run": red(failing("a")) });
    await r.ask(failing("a"));
    expect(await r.ask(failing("b"))).toMatchObject({ kind: "only-with-change", newlyRed: ["b"] });
  });

  it("is forgotten after six hours, since a suite can be red for a reason no commit holds", async () => {
    const r = rig({ "test-run": red(failing("a")) });
    await r.ask(failing("a"));
    r.pass(6 * 60 * 60_000 - 1);
    await r.ask(failing("a"));
    expect(r.base.checkoutBase).toHaveBeenCalledTimes(1);
    r.pass(1);
    await r.ask(failing("a"));
    expect(r.base.checkoutBase).toHaveBeenCalledTimes(2);
  });

  it("is of the last fifty", async () => {
    const r = rig({ "test-run": red(failing("a")) });
    for (let commit = 0; commit <= 50; commit++) await r.ask(failing("a"), { baseSha: `${commit}` });
    r.base.checkoutBase.mockClear();
    await r.ask(failing("a"), { baseSha: "50" });
    expect(r.base.checkoutBase).not.toHaveBeenCalled();
    await r.ask(failing("a"), { baseSha: "0" });
    expect(r.base.checkoutBase).toHaveBeenCalledOnce();
  });
});

describe("how many runs base was the reason of since it was last seen to pass", () => {
  const ABOUT = { remote: "git@github.com:acme/api.git" };

  it("counts across base commits, and past a run whose own change put the tests right", async () => {
    const r = rig({ "test-run": red(failing("a")) });
    const sincePassed = async (baseSha: string) => {
      const answer = await r.ask(failing("a"), { baseSha });
      return answer.kind === "red-on-base" ? answer.sincePassed : null;
    };
    expect([await sincePassed("1"), await sincePassed("1"), await sincePassed("2")]).toEqual([1, 2, 3]);
    r.tests.passed(ABOUT.remote, NPM_GATES);
    expect(await sincePassed("2")).toBe(4);
  });

  it("starts over a day after the last red one, since runs that pass ask nothing of base", async () => {
    const r = rig({ "test-run": red(failing("a")) });
    const DAY = 24 * 60 * 60_000;
    await r.ask(failing("a"));
    r.pass(DAY - 1);
    expect(await r.ask(failing("a"))).toMatchObject({ sincePassed: 2 });
    r.pass(DAY);
    expect(await r.ask(failing("a"))).toMatchObject({ sincePassed: 1 });
  });

  it("goes on for as long as base is seen to be red in between", async () => {
    const r = rig({ "test-run": red(failing("a")) });
    const again = { task: claimedTask(), base: r.base, baseSha: SHA, commands: NPM_GATES, entries: [entry("build"), entry("test-run")], gateFor: r.gateFor, timeoutFor: () => 60_000 };
    await r.ask(failing("a"));
    r.pass(20 * 60 * 60_000);
    await r.tests.runOnBase(again);
    r.pass(20 * 60 * 60_000);
    expect(await r.ask(failing("a"))).toMatchObject({ sincePassed: 2 });
  });

  it("is counted for each set of gates, since one can pass on base where another does not", async () => {
    const r = rig({ "test-run": red(failing("a")) });
    await r.ask(failing("a"));
    expect(await r.ask(failing("a"), { entries: [entry("test-run")] })).toMatchObject({ sincePassed: 1 });
    expect(await r.ask(failing("a"))).toMatchObject({ sincePassed: 2 });
  });

  it("is counted for each base branch, where two boards have one repository", async () => {
    const r = rig({ "test-run": red(failing("a")) });
    await r.ask(failing("a"));
    expect(await r.ask(failing("a"), { base: { ...r.base, branch: "develop" } })).toMatchObject({ sincePassed: 1 });
    expect(await r.ask(failing("a"))).toMatchObject({ sincePassed: 2 });
  });

  it("starts over when base turns green, and not for another repository's tests", async () => {
    let result = red(failing("a"));
    const r = rig({ "test-run": async () => result });
    await r.ask(failing("a"), { baseSha: "1" });
    r.tests.passed("git@github.com:acme/web.git", NPM_GATES);
    expect(await r.ask(failing("a"), { baseSha: "1" })).toMatchObject({ sincePassed: 2 });
    result = GREEN;
    await r.ask(failing("a"), { baseSha: "2" });
    result = red(failing("a"));
    expect(await r.ask(failing("a"), { baseSha: "3" })).toMatchObject({ sincePassed: 1 });
  });
});

describe("running them on base again while they hold an agent", () => {
  const question = (r: ReturnType<typeof rig>): RunOnBase => ({
    task: claimedTask(), base: r.base, baseSha: SHA, commands: NPM_GATES, entries: [entry("build"), entry("test-run")], gateFor: r.gateFor, timeoutFor: () => 60_000,
  });

  it("is a real run each time, and a red one answers the next task", async () => {
    const r = rig({ "test-run": red(failing("a")) });
    expect([await r.tests.runOnBase(question(r)), await r.tests.runOnBase(question(r))]).toEqual(["red", "red"]);
    expect(r.base.checkoutBase).toHaveBeenCalledTimes(2);
    expect(await r.ask(failing("a"))).toMatchObject({ kind: "red-on-base", sincePassed: 1 });
    expect(r.base.checkoutBase).toHaveBeenCalledTimes(2);
    expect(r.on.green).not.toHaveBeenCalled();
  });

  it("is told to whoever holds the agent when they pass there, and apart from that when they pass with a change", async () => {
    const r = rig();
    expect(await r.tests.runOnBase(question(r))).toBe("green");
    await r.ask(failing("a"));
    expect(r.on.green.mock.calls).toEqual(Array(2).fill([r.base, NPM_GATES, [entry("build"), entry("test-run")]]));
    expect(r.on.passedWithChange).not.toHaveBeenCalled();
    r.tests.passed(r.base.remote, NPM_GATES);
    expect(r.on.passedWithChange.mock.calls).toEqual([[r.base.remote, NPM_GATES]]);
    expect(r.on.green).toHaveBeenCalledTimes(2);
  });

  it("is neither where it cannot be told", async () => {
    const r = rig({ build: { ok: false, reason: "build failed" } });
    expect(await r.tests.runOnBase(question(r))).toMatchObject({ kind: "undecided", reason: "base-does-not-build" });
    expect(r.on.green).not.toHaveBeenCalled();
  });
});
