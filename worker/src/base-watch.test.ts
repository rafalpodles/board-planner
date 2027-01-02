import { describe, expect, it, vi } from "vitest";
import { claimedTask } from "./__fixtures__/task.js";
import { createBaseWatch, HeldOnBase, RanOnBase } from "./base-watch.js";
import { NPM_GATES } from "./gates/gate-commands.js";
import type { BaseHold } from "./settings-hold.js";
import type { SnapshotEntry } from "./types.js";

const MINUTE = 60_000;
const hold = (projectId: string, remote: string, sha = "old", ...gateKinds: string[]): HeldOnBase => ({
  projectId, base: { remote, branch: "main", sha, task: claimedTask(), entries: gateKinds.map((gateKind) => ({ gateKind }) as SnapshotEntry) }, commands: NPM_GATES,
});
const UNDECIDED = { kind: "undecided", reason: "base-does-not-build", why: "the build fails" } as const;

function rig(...first: HeldOnBase[]) {
  let clock = 0;
  const world: { held: HeldOnBase[]; head: string; takes: number; answer: RanOnBase["answer"] } = { held: first, head: "old", takes: 0, answer: "red" };
  const ran: number[] = [];
  const signal = new AbortController().signal;
  const headOf = vi.fn(async (_project: string, _remote: string) => world.head);
  const runOnBase = vi.fn(async (_project: string, _base: BaseHold, _signal: AbortSignal): Promise<RanOnBase> => {
    ran.push(clock / MINUTE);
    clock += world.takes;
    return { sha: world.head, answer: world.answer };
  });
  const log = vi.fn();
  const watch = createBaseWatch({ held: () => world.held, headOf, runOnBase, log }, () => clock);
  const look = (given = signal) => watch.look(given);
  const until = async (minute: number) => {
    for (; clock < minute * MINUTE; clock += MINUTE) await look();
  };
  return { look, askSoon: watch.askSoon, until, world, ran, headOf, runOnBase, log, signal, clock: () => clock, pass: (ms: number) => (clock += ms) };
}

describe("running the tests on a base that holds an agent", () => {
  it("happens at growing intervals while base stands still, of an hour at most", async () => {
    const r = rig(hold("P1", "api"));
    await r.until(300);
    expect(r.ran).toEqual([10, 30, 70, 130, 190, 250]);
  });

  it("happens on the next look when base has moved, and starts the intervals over", async () => {
    const r = rig(hold("P1", "api"));
    await r.until(72);
    r.world.head = "new";
    await r.until(110);
    expect(r.ran).toEqual([10, 30, 70, 75, 85, 105]);
  });

  it("looks where base is every five minutes, not at every poll, and not at all with nobody held", async () => {
    const r = rig(hold("P1", "api"));
    await r.until(9);
    expect(r.headOf).toHaveBeenCalledTimes(2);
    r.world.held = [];
    await r.until(60);
    expect(r.headOf).toHaveBeenCalledTimes(2);
  });

  it("leaves as long for other work as the tests took, on a branch that moves all the time", async () => {
    const r = rig(hold("P1", "api"));
    r.world.takes = 20 * MINUTE;
    let commit = 0;
    r.headOf.mockImplementation(async () => `${commit++}`);
    await r.until(130);
    expect(r.ran).toEqual([0, 40, 80, 120]);
  });

  it("is one repository's in a pass, so that tasks are claimed between", async () => {
    const r = rig(hold("P1", "api", "a"), hold("P1", "web", "a"));
    await r.look();
    expect(r.runOnBase).toHaveBeenCalledTimes(1);
    await r.look();
    expect(r.runOnBase.mock.calls.map(([, base]) => base.remote)).toEqual(["api", "web"]);
  });

  it("leaves that time for other work whichever repository's turn is next, and takes the one that waited longest", async () => {
    const r = rig(hold("P1", "api", "a"), hold("P1", "web", "a"), hold("P2", "docs", "a"));
    r.world.takes = 10 * MINUTE;
    let commit = 0;
    r.headOf.mockImplementation(async () => `${commit++}`);
    await r.until(125);
    expect(r.ran).toEqual([0, 20, 40, 60, 80, 100, 120]);
    expect(r.runOnBase.mock.calls.map(([, base]) => base.remote)).toEqual(["api", "web", "docs", "api", "web", "docs", "api"]);
  });

  it("asks a commit that gave no answer again on the next look, and then at growing intervals too", async () => {
    const r = rig(hold("P1", "api", "a"));
    r.world.answer = UNDECIDED;
    await r.until(150);
    expect(r.ran).toEqual([0, 5, 15, 35, 75, 135]);
  });

  it("waits ten minutes with a commit that is known to be red", async () => {
    const r = rig(hold("P1", "api", "a"));
    await r.until(40);
    expect(r.ran).toEqual([0, 10, 30]);
  });

  it("runs them on the next look after one that was stopped, whether base had moved or not", async () => {
    for (const sha of ["a", "old"]) {
      const r = rig(hold("P1", "api", sha));
      r.world.answer = { kind: "undecided", reason: "stopped", why: "the worker was stopped" };
      await r.until(11);
      const stopped = r.ran.length;
      r.world.answer = "red";
      await r.look();
      expect(r.ran).toHaveLength(stopped + 1);
      await r.look();
      expect(r.ran).toHaveLength(stopped + 1);
    }
  });

  it("happens on the next look when the suite passed somewhere, for that repository and those commands alone", async () => {
    const r = rig(hold("P1", "api"), hold("P1", "web"));
    await r.look();
    r.askSoon("docs", NPM_GATES);
    r.askSoon("web", { ...NPM_GATES, testCommand: "make quick" });
    await r.look();
    expect(r.runOnBase).not.toHaveBeenCalled();
    r.askSoon("web", { ...NPM_GATES });
    await r.look();
    await r.look();
    expect(r.runOnBase.mock.calls.map(([, base]) => base.remote)).toEqual(["web"]);
  });

  it("hands the stop on, and starts nothing after one", async () => {
    const r = rig(hold("P1", "api", "a"), hold("P1", "web", "a"));
    const stop = new AbortController();
    r.headOf.mockImplementationOnce(async () => { stop.abort(); throw new Error("offline"); });
    await r.look(stop.signal);
    expect(r.headOf).toHaveBeenCalledOnce();
    await r.look();
    expect(r.runOnBase.mock.calls.map((call) => call[2])).toEqual([r.signal]);
  });

  it("runs the gates of each agent that is held, where two of them have others for one repository", async () => {
    const r = rig(hold("P1", "api", "a", "test-run"), hold("P1", "api", "a", "build", "test-run"));
    await r.look();
    await r.look();
    await r.look();
    expect(r.runOnBase.mock.calls.map(([, base]) => base.entries.map(({ gateKind }) => gateKind))).toEqual([["test-run"], ["build", "test-run"]]);
  });

  it("keeps the commit it knows when a run on base did not get as far as one", async () => {
    const r = rig(hold("P1", "api"));
    r.runOnBase.mockResolvedValueOnce({ answer: UNDECIDED });
    await r.until(31);
    expect(r.runOnBase).toHaveBeenCalledTimes(2);
    expect(r.ran).toEqual([30]);
  });

  it("leaves as long for other work as a repository that does not answer took", async () => {
    const r = rig(hold("P1", "api"), hold("P1", "web"), hold("P1", "docs"));
    const asked: number[] = [];
    r.headOf.mockImplementation(async () => { asked.push(r.clock()); r.pass(MINUTE); throw new Error("offline"); });
    await r.until(8);
    expect(asked).toEqual([0, 2, 4, 6].map((minute) => minute * MINUTE));
  });

  it("gets to a repository that answers, however many others do not", async () => {
    const r = rig(...["a", "b", "c", "d"].map((remote) => hold("P1", remote)), hold("P1", "api", "a"));
    r.headOf.mockImplementation(async (_project, remote) => {
      if (remote === "api") return "old";
      r.pass(MINUTE);
      throw new Error("offline");
    });
    await r.until(12);
    expect(r.ran).toEqual([8]);
  });

  it("goes on to the next when one cannot be reached, and says so", async () => {
    const r = rig(hold("P1", "api", "a"), hold("P2", "web", "a"));
    r.headOf.mockRejectedValueOnce(new Error("offline"));
    await r.look();
    expect(r.runOnBase.mock.calls.map(([project]) => project)).toEqual(["P2"]);
    expect(r.log).toHaveBeenCalledWith(expect.stringContaining("offline"));
  });

  it("starts over for an agent held again", async () => {
    const r = rig(hold("P1", "api"));
    await r.until(71);
    r.world.held = [];
    await r.look();
    r.world.held = [hold("P1", "api")];
    await r.until(90);
    expect(r.ran).toEqual([10, 30, 70, 81]);
  });
});
