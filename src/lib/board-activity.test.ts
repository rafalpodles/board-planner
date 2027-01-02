import { describe, expect, it, vi } from "vitest";
import { boardActivity } from "./board-activity";
import { memoryDb } from "./memory-db-test-store";
import type { ScopedDb } from "./db-scope";

const { PM } = vi.hoisted(() => ({ PM: "65a000000000000000000013" }));
vi.mock("@/lib/pm/pm-user", () => ({ PM_USERNAME: "pm", pmUserId: async () => PM }));

const PROJECT = "65a000000000000000000001";
const MAYA = "65a000000000000000000011";
const OWEN = "65a000000000000000000012";
const AGENT = "65a000000000000000000021";

const columns = [
  { id: "c1", label: "Ideas", role: "backlog", order: 0 },
  { id: "c2", label: "Ready", role: "approved", order: 1 },
  { id: "c3", label: "Building", role: "active", order: 2 },
  { id: "c4", label: "Code Review", role: "review", order: 3 },
  { id: "c5", label: "Needs You", role: "review", order: 4, triggersPmReview: true },
  { id: "c6", label: "On Hold", role: "blocked", order: 5 },
  { id: "c7", label: "Shipped", role: "done", order: 6 },
];
const at = (day: number) => new Date(Date.UTC(2026, 11, day, 9));
let rows = 0;
const row = (task: string, newValue: string, day: number, action = "status_changed") => ({
  _id: `65b0000000000000000${String(++rows).padStart(5, "0")}`, task, action, field: "status", newValue, createdAt: at(day),
});

async function read(tasks: Record<string, unknown>[], history: Record<string, unknown>[] = [], worker: object = { enabled: true }) {
  const memory = memoryDb({
    Project: [{ _id: PROJECT, columns, worker }],
    ActivityLog: history,
  });
  const activity = await boardActivity(memory.db as unknown as ScopedDb, PROJECT, tasks as never);
  return { activity: Object.fromEntries(activity), calls: memory.calls };
}

describe("what a board's row says a task waits for", () => {
  it("is an answer to a refused change, since it was offered, until a person gives one", async () => {
    const decision = (state: string) => ({ state, createdAt: at(3) });
    const { activity } = await read([
      { _id: "t1", status: "c4", decision: decision("pending") },
      { _id: "t2", status: "c4", decision: decision("refused") },
      { _id: "t3", status: "c4", decision: decision("failed") },
      { _id: "t4", status: "c4", decision: decision("landed") },
      { _id: "t5", status: "c4", decision: decision("accepted") },
      { _id: "t6", status: "c7", decision: decision("pending") },
    ]);
    expect(activity).toEqual({
      t1: { waitingFor: { reason: "verdict", since: at(3).toISOString() } },
      t2: { waitingFor: { reason: "verdict" } },
      t3: { waitingFor: { reason: "verdict" } },
    });
  });

  it("is the blocked column and the escalation column, by role, since the task entered it; ordinary review is nothing", async () => {
    const { activity } = await read(
      [{ _id: "t1", status: "c6" }, { _id: "t2", status: "c5" }, { _id: "t3", status: "c4" }],
      [row("t1", "c6", 1), row("t1", "c3", 2), row("t1", "c6", 4), row("t2", "c5", 5), row("t3", "c4", 5)]
    );
    expect(activity).toEqual({
      t1: { waitingFor: { reason: "blocked", since: at(4).toISOString() } },
      t2: { waitingFor: { reason: "escalated", since: at(5).toISOString() } },
    });
  });

  const handed = { _id: "t1", status: "c2", agent: AGENT, assignee: { _id: MAYA }, assignedBy: OWEN };

  it("is the assignee's acceptance of what somebody else handed over", async () => {
    expect((await read([handed], [row("t1", "c2", 2)])).activity).toEqual({
      t1: { waitingFor: { reason: "handover", since: at(2).toISOString() } },
    });
    expect((await read([{ ...handed, assignedBy: null }])).activity).toEqual({ t1: { waitingFor: { reason: "handover" } } });
  });

  it.each([
    ["the assignee handed it to themselves", { assignedBy: MAYA }, { enabled: true }],
    ["the PM assigned it because the assignee asked", { assignedBy: PM, pmAssignedFor: MAYA }, { enabled: true }],
    ["no agent is chosen", { agent: null }, { enabled: true }],
    ["nobody is assigned", { assignee: null }, { enabled: true }],
    ["the attempts are spent", { execution: { attempts: 99 } }, { enabled: true }],
    ["it is not in an approved column", { status: "c1" }, { enabled: true }],
    ["the board runs no workers", {}, { enabled: false }],
    ["the instance locked its workers", {}, { enabled: true, lockedByInstance: true }],
  ])("is no acceptance when %s", async (_why, over, worker) => {
    expect((await read([{ ...handed, ...over }], [], worker)).activity).toEqual({});
  });

  it("is the assignee's acceptance when the PM assigned it for somebody else", async () => {
    expect((await read([{ ...handed, assignedBy: PM, pmAssignedFor: OWEN }])).activity.t1.waitingFor?.reason).toBe("handover");
  });

  const asked = (kind: string, over: object = {}) => ({
    _id: "q1", kind: "question", state: "open", askedBy: { kind, runId: "r1" }, askedIn: kind === "worker" ? "c5" : "c3", askedAt: at(4), ...over,
  });

  it.each([
    ["a session's, while its hold waits on it", { status: "c3", assignee: MAYA, hold: { question: "q1" }, question: asked("session") }],
    ["a worker's, in the column it was left in", { status: "c5", execution: { lastRunId: "r1" }, question: asked("worker") }],
  ])("is an answer to an agent's question: %s", async (_name, task) => {
    const { activity } = await read([{ _id: "t1", ...task }]);
    expect(activity).toEqual({ t1: { waitingFor: { reason: "question", since: at(4).toISOString() } } });
  });

  it("is the approval of a run's plan", async () => {
    const { activity } = await read([{ _id: "t1", status: "c5", execution: { lastRunId: "r1" }, question: asked("worker", { kind: "plan" }) }]);
    expect(activity).toEqual({ t1: { waitingFor: { reason: "plan", since: at(4).toISOString() } } });
  });

  it.each([
    ["was answered", { hold: {}, question: asked("session", { state: "answered" }) }],
    ["lost its hold", { question: asked("session") }],
  ])("is not a question that %s", async (_name, task) => {
    const { activity } = await read([{ _id: "t1", status: "c3", assignee: MAYA, ...task }]);
    expect(activity.t1?.waitingFor).toBeUndefined();
  });

  it("publishes neither who handed the task over nor anything of the refused change", async () => {
    const { activity } = await read([handed, { _id: "t2", status: "c4", decision: { state: "pending", createdAt: at(1), worker: "w-secret" } }]);
    expect(JSON.stringify(activity)).not.toMatch(new RegExp(`${OWEN}|w-secret|pending`));
  });
});

describe("since when a person has a task", () => {
  const working = { _id: "t1", status: "c3", assignee: MAYA };

  it("is when it entered the column it is in, also when it was made there", async () => {
    expect((await read([working], [row("t1", "c2", 1, "created"), row("t1", "c3", 4)])).activity).toEqual({ t1: { activeSince: at(4).toISOString() } });
    expect((await read([working], [row("t1", "c3", 1, "created")])).activity).toEqual({ t1: { activeSince: at(1).toISOString() } });
  });

  it.each([
    ["there is no history", []],
    ["the last move in it leads to another column", [row("t1", "c3", 1), row("t1", "c4", 2)]],
    ["the task was made before its column was recorded", [row("t1", "", 1, "created")]],
  ])("is not said when %s", async (_why, history) => {
    expect((await read([working], history)).activity).toEqual({});
  });

  it("is not said, and the board still answers, when a row of the history has no date", async () => {
    const dateless = { ...row("t1", "c3", 1), createdAt: undefined };
    for (const history of [[dateless], [dateless, row("t1", "c3", 4)], [row("t1", "c3", 4), dateless]]) {
      expect((await read([working], history)).activity).toEqual({});
    }
    expect((await read([{ _id: "t1", status: "c4", decision: { state: "pending" } }])).activity).toEqual({ t1: { waitingFor: { reason: "verdict" } } });
  });

  it("takes the later of two rows written in one instant", async () => {
    expect((await read([working], [row("t1", "c4", 4), row("t1", "c3", 4)])).activity).toHaveProperty("t1");
    expect((await read([working], [row("t1", "c3", 4), row("t1", "c4", 4)])).activity).toEqual({});
  });

  it("is left to the run and the session, which know it themselves", async () => {
    const { activity, calls } = await read(
      [{ ...working, hold: { client: "x" } }, { ...working, _id: "t2", execution: { runId: "r" } }],
      [row("t1", "c3", 1), row("t2", "c3", 1)]
    );
    expect(activity).toEqual({});
    expect(calls.filter((call) => call.model === "ActivityLog")).toEqual([]);
  });

  it("reads the history of the few tasks that need it, and of no other", async () => {
    const idle = Array.from({ length: 50 }, (_, i) => ({ _id: `i${i}`, status: "c1", assignee: MAYA }));
    const { calls } = await read([...idle, working, { _id: "d", status: "c7", assignee: MAYA }, { _id: "a", status: "c3", assignee: MAYA, archivedAt: at(1) }]);
    expect(calls.filter((call) => call.model === "ActivityLog").map((call) => (call.filter.task as { $in: string[] }).$in)).toEqual([["t1"]]);
  });
});
