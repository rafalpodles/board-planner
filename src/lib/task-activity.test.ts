import { describe, expect, it } from "vitest";
import { type ApiBoardTask, DEFAULT_PROJECT_COLUMNS } from "@/types";
import { activityNeedsReading, activityReader, columnWaits, isActivityFilter, withoutOldActivity } from "./task-activity";

// Ids that say nothing of the role, and one that lies about it
const columns = [
  { id: "c1", label: "Ideas", color: "#111", role: "backlog", order: 0 },
  { id: "c2", label: "Ready", color: "#111", role: "approved", order: 1 },
  { id: "c3", label: "Building", color: "#111", role: "active", order: 2 },
  { id: "c4", label: "Code Review", color: "#111", role: "review", order: 3 },
  { id: "c5", label: "Needs You", color: "#111", role: "review", order: 4, triggersPmReview: true },
  { id: "c6", label: "On Hold", color: "#111", role: "blocked", order: 5 },
  { id: "in_progress", label: "Shipped", color: "#111", role: "done", order: 6 },
] as unknown as typeof DEFAULT_PROJECT_COLUMNS;

const maya = { _id: "u1", username: "maya", fullName: "Maya Stone" } as ApiBoardTask["assignee"];
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
type Over = Omit<Partial<ApiBoardTask>, "status"> & { status?: string };
const task = (over: Over) => ({ _id: "t", status: "c1", assignee: null, ...over }) as ApiBoardTask;
const run = (silent: number) => ({ workerId: "w", workerName: "mac", phase: "agent", startedAt: ago(90), phaseAt: ago(silent), asOf: ago(0) }) as unknown as ApiBoardTask["execution"];
const hold = (quiet: boolean) => ({ user: null, client: "Claude Code", session: "4f2a", since: ago(60), quiet }) as ApiBoardTask["hold"];
const groupOf = (over: Over) => activityReader(columns)(task(over))?.group ?? null;

describe("the group a task is in", () => {
  it("is being worked on by a run, by a session, or by a person in an active column", () => {
    expect(groupOf({ status: "c3", execution: run(1) })).toBe("working");
    expect(groupOf({ status: "c3", hold: hold(false) })).toBe("working");
    expect(groupOf({ status: "c3", assignee: maya })).toBe("working");
  });

  it("is none for a task nobody has, and for a person's task in any other column", () => {
    expect(groupOf({ status: "c3" })).toBeNull();
    for (const status of ["c1", "c2", "c4", "gone"]) expect(groupOf({ status, assignee: maya })).toBeNull();
  });

  it("has gone quiet when the run or the session says nothing, and never for a person", () => {
    expect(groupOf({ status: "c3", assignee: maya, execution: run(30) })).toBe("quiet");
    expect(groupOf({ status: "c3", assignee: maya, hold: hold(true) })).toBe("quiet");
    expect(groupOf({ status: "c3", assignee: maya, updatedAt: ago(60 * 24 * 90) })).toBe("working");
  });

  it("waits for a person in a blocked column and in the one chosen for escalations, and not in ordinary review", () => {
    expect(groupOf({ status: "c6" })).toBe("waiting");
    expect(groupOf({ status: "c5" })).toBe("waiting");
    expect(groupOf({ status: "c4" })).toBeNull();
  });

  it("does not take the first review column for an escalation one on a board that chose none", () => {
    const plain = columns.map((column) => ({ ...column, triggersPmReview: false }));
    expect(columnWaits(plain, "c4")).toBeUndefined();
    expect(columnWaits(plain, "c5")).toBeUndefined();
  });

  it("waits wherever the server says so, and waiting wins over quiet and over work", () => {
    const waitingFor = { reason: "verdict" as const };
    for (const holder of [{ execution: run(30) }, { execution: run(1) }, { hold: hold(true) }, { assignee: maya }]) {
      expect(activityReader(columns)(task({ status: "c3", waitingFor, ...holder }))).toEqual({ group: "waiting", waitingFor });
    }
    expect(groupOf({ status: "c6", hold: hold(true) })).toBe("waiting");
  });

  it("is none once the task is done or archived, whatever is left on it", () => {
    const left = { assignee: maya, hold: hold(true), waitingFor: { reason: "verdict" as const } };
    expect(groupOf({ status: "in_progress", ...left })).toBeNull();
    expect(groupOf({ status: "c3", archivedAt: ago(1), ...left })).toBeNull();
  });
});

describe("a row changed in the browser", () => {
  const handed = task({ status: "c2", activeSince: ago(5), waitingFor: { reason: "handover", since: ago(5) } });

  it("drops what was worked out from the column it left, and keeps a refused change", () => {
    expect(withoutOldActivity(handed, task({ ...handed, status: "c3" }))).toMatchObject({ activeSince: undefined, waitingFor: undefined });
    const refused = task({ waitingFor: { reason: "verdict" } });
    expect(withoutOldActivity(refused, task({ ...refused, status: "c3" })).waitingFor).toEqual({ reason: "verdict" });
  });

  it("keeps everything while it stays in its column", () => {
    expect(withoutOldActivity(handed, { ...handed, order: 9 })).toEqual({ ...handed, order: 9 });
  });

  it("is read again only when another read can tell more", () => {
    const reads = (before: ReturnType<typeof task>, over: object) => activityNeedsReading(columns, before, { ...before, ...over });
    const idle = task({ status: "c2" });
    const mine = task({ status: "c3", assignee: maya, activeSince: ago(5) });

    expect(reads(handed, { assignee: maya })).toBe(true);
    expect(reads(handed, { status: "c1" })).toBe(true);
    expect(reads(task({ status: "c3", waitingFor: { reason: "question", since: ago(5) } }), { assignee: maya })).toBe(true);
    expect(reads(task({ status: "c3", waitingFor: { reason: "plan", since: ago(5) } }), { assignee: maya })).toBe(true);
    expect(reads(mine, { status: "c2" })).toBe(true);
    expect(reads(mine, { assignee: { ...maya, username: "ann" } })).toBe(false);

    expect(reads(task({ ...idle, assignee: maya }), { status: "c3" })).toBe(true);
    expect(reads(task({ status: "c3" }), { assignee: maya })).toBe(true);
    expect(reads(idle, { status: "c6" })).toBe(true);

    expect(reads(idle, { status: "c3" })).toBe(false);
    expect(reads(task({ ...idle, hold: hold(false) }), { status: "c3" })).toBe(false);
    expect(reads(task({ ...idle, assignee: maya, execution: run(1) }), { status: "c3" })).toBe(false);
    expect(reads(task({ ...idle, assignee: maya }), { status: "in_progress" })).toBe(false);
  });
});

it("takes only its own values for a filter", () => {
  expect(["any", "working", "waiting", "quiet"].every(isActivityFilter)).toBe(true);
  expect(["", "all", "constructor"].some(isActivityFilter)).toBe(false);
});
