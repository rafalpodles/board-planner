import { describe, expect, it, vi } from "vitest";
import { agentHash, createKeptWorks, KeptWork, withKeptWork, workFor } from "./kept-work.js";
import { claimedTask } from "./__fixtures__/task.js";
import { ClaimedTask } from "./types.js";

const NOW = Date.UTC(2027, 0, 10);
const DAY = 24 * 60 * 60_000;
const agent = {
  agentId: "a1",
  name: "Builder",
  sequence: [{ key: "implement", kind: "step", name: "Implement", prompt: "make the change", capability: "edit" }],
} as ClaimedTask["agent"];

const work = (over: Partial<KeptWork> = {}): KeptWork => ({
  taskId: "t1",
  runId: "run-0",
  agent: agentHash(agent),
  position: 1,
  commit: "c1",
  pushedCommit: "",
  prUrl: "",
  summary: "",
  checks: [],
  repaired: [],
  keptAt: NOW - DAY,
  ...over,
});

function works(stored = "", writes = true) {
  const log = vi.fn();
  const store = {
    read: () => stored,
    write: (text: string) => {
      if (!writes) throw new Error("disk full");
      stored = text;
    },
  };
  return { kept: createKeptWorks(store, log), log };
}

describe("the record of a run that asked (BP-1268)", () => {
  it("keeps one per task, the newest", () => {
    const { kept } = works();
    expect(kept.keep(work())).toBe(true);
    kept.keep(work({ taskId: "t2" }));
    kept.keep(work({ runId: "run-1" }));

    expect(kept.of("t1")).toEqual(work({ runId: "run-1" }));
    expect(kept.of("t2")).toEqual(work({ taskId: "t2" }));
    expect(kept.of("t3")).toBeNull();
  });

  it("drops what nobody may use any more when it is written to", () => {
    const { kept } = works(JSON.stringify([work({ keptAt: NOW - 7 * DAY - 1 }), work({ taskId: "t2", keptAt: NOW - 7 * DAY })]));
    kept.keep(work({ taskId: "t3", keptAt: NOW }));

    expect(kept.of("t1")).toBeNull();
    expect(kept.of("t2")).not.toBeNull();
  });

  it("promises nothing where it could not be written, and says so", () => {
    const { kept, log } = works("", false);
    expect(kept.keep(work())).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("disk full"));
  });

  it.each(["not json", "{}", JSON.stringify([{ ...work(), position: "1" }]), JSON.stringify([{ ...work(), checks: null }]), "[null]"])(
    "reads nothing from a damaged record: %s",
    (stored) => {
      expect(works(stored).kept.of("t1")).toBeNull();
    }
  );

  it("gives up what an earlier run of the task kept, and neither this run's nor another task's", () => {
    const { kept } = works(JSON.stringify([work(), work({ taskId: "t2", runId: "run-2" })]));
    kept.giveUpEarlier({ taskId: "t1", runId: "run-0" }, "pushed");
    expect(kept.of("t1")).not.toBeNull();
    expect(kept.whyGivenUp("run-0")).toBe("");
    kept.giveUpEarlier({ taskId: "t1", runId: "run-1" }, "pushed");
    kept.giveUpEarlier({ taskId: "t1", runId: "run-3" }, "refused");
    expect(kept.of("t1")).toBeNull();
    expect(kept.of("t2")).not.toBeNull();
    expect(["run-0", "run-2", "run-9", undefined].map(kept.whyGivenUp)).toEqual(["pushed", "", "", ""]);
    kept.keep(work({ runId: "run-4" }));
    expect(kept.of("t1")?.runId).toBe("run-4");
  });
});

describe("whether a run goes on from a question (BP-1268)", () => {
  const question = { refused: false, askedAt: "2027-01-01T10:00:00.000Z", text: "Which?", answers: [], olderLeftOut: false, runId: "run-0", workKept: true };
  const claimed = (lastQuestion: ClaimedTask["lastQuestion"], over: Partial<ClaimedTask["agent"]> = {}) =>
    ({ taskId: "t1", agent: { ...agent, ...over }, lastQuestion }) as ClaimedTask;
  const prompted = [{ ...agent.sequence[0], prompt: "make another change" }];

  it("does when the run that asked left its work here, up to seven days", () => {
    expect(workFor(claimed(question), work(), NOW)).toEqual({ work: work(), why: "" });
    expect(workFor(claimed(question, { name: "Renamed" }), work({ keptAt: NOW - 7 * DAY }), NOW).work).not.toBeNull();
  });

  it.each([
    ["the work is on another machine", claimed(question), null, "this machine has no record of that work any more"],
    ["only an earlier run's work is here", claimed(question), work({ runId: "run-9" }), "this machine has no record of that work any more"],
    ["the agent was edited", claimed(question, { sequence: prompted }), work(), "its agent was changed after the question was asked"],
    ["the task names another agent", claimed(question, { agentId: "a2" }), work(), "its agent was changed after the question was asked"],
    ["seven days have passed", claimed(question), work({ keptAt: NOW - 7 * DAY - 1 }), "the question was asked more than 7 days ago"],
  ])("starts over and says why when %s", (_when, task, kept, why) => {
    expect(workFor(task, kept, NOW)).toEqual({ work: null, why });
  });

  it.each([
    ["nothing was asked", claimed(null)],
    ["the board names no run", claimed({ ...question, runId: undefined })],
    ["the last run was refused", claimed({ ...question, refused: true })],
  ])("starts over without a word when %s", (_when, task) => {
    expect(workFor(task, work(), NOW)).toEqual({ work: null, why: "" });
  });

  it("goes on past a Plan step only while its plan is approved (BP-1276)", () => {
    const planned = [{ ...agent.sequence[0], key: "plan", capability: "plan" as const }, ...agent.sequence];
    const task = (approved: boolean) => ({
      ...claimed(question, { sequence: planned }),
      plan: { basis: "", approved: approved ? { text: "1. a", remarks: "", by: "Anna", username: "anna", at: "" } : null, previous: null },
    });
    const kept = (position: number) => work({ position, agent: agentHash(task(true).agent) });

    expect(workFor(task(true), kept(1), NOW).work).not.toBeNull();
    expect(workFor(task(false), kept(1), NOW)).toEqual({ work: null, why: "the plan it followed is no longer approved" });
    expect(workFor(task(false), kept(0), NOW).work).not.toBeNull();
  });

  it.each([
    ["was told remarks", { afterSendBack: true }, true],
    ["says nothing of them", {}, true],
    ["was told none", { afterSendBack: false }, undefined],
    ["was told remarks, but is not gone on from", { afterSendBack: true, runId: "run-9" }, undefined],
  ])("judges a run that goes on from work of one that %s as such", (_, over, expected) => {
    const task = claimedTask({ agent, lastQuestion: { refused: false, text: "", askedAt: "", answers: [], olderLeftOut: false, runId: "run-0" } });
    expect(withKeptWork(task, work(over), NOW).goesOnFromSentBack).toBe(expected);
  });

  it("starts over without a word when nobody was promised the work", () => {
    expect(workFor(claimed({ ...question, workKept: false }), null, NOW)).toEqual({ work: null, why: "" });
  });
});
