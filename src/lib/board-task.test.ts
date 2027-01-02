import { Types } from "mongoose";
import { describe, expect, it, vi } from "vitest";
import { Task } from "@/models/task";
import type { ScopedDb } from "@/lib/db-scope";
import { ciVerdict, type CiResult } from "./ci-verdict";
import { BOARD_TASK_SELECT, holdersOf, linkedTaskIds, toBoardTask } from "./board-task";

const id = () => new Types.ObjectId();
const json = (value: unknown) => JSON.parse(JSON.stringify(value));

describe("toBoardTask", () => {
  // What a task written before most fields existed looks like in the database
  const bare = { _id: id(), project: id(), organisation: id(), taskNumber: 3, title: "Old", createdBy: id() };

  it.each([
    ["with none of the later fields", bare],
    [
      "with bare subdocuments",
      {
        ...bare,
        linkedPRs: [{ number: 1, title: "PR", url: "https://example.test/1" }],
        recurrence: { frequency: "weekly", interval: 2 },
        checklist: [{ text: "one" }, { text: "two", done: true }],
      },
    ],
    ["with nulls where a value may be", { ...bare, priority: null, category: null, order: null, customFieldValues: null }],
  ])("reads a stored row %s as the model does", (_name, row) => {
    const document = Task.hydrate(row).toObject() as unknown as Record<string, unknown>;

    expect(json(toBoardTask(row, new Set()))).toEqual(json({ ...toBoardTask(document, new Set()), execution: undefined }));
  });

  it("tells a card that a required check has not reported, which its badge says in words", () => {
    const row = { ...bare, linkedPRs: [{ number: 1, title: "PR", url: "https://example.test/1", ci: "running", ciLabel: "gate", ciNotReported: true }] };

    expect(toBoardTask(row, new Set()).linkedPRs).toMatchObject([{ ci: "running", ciLabel: "gate", ciNotReported: true }]);
  });

  it("tells a card whether anything passed, which its badge needs to call a skipped build one", () => {
    const ciReadAt = new Date("2027-01-02T08:00:00Z");
    const row = { ...bare, linkedPRs: [{ number: 1, title: "PR", url: "https://example.test/1", ci: "success", ciPassed: false, ciReadAt }] };

    expect(toBoardTask(row, new Set()).linkedPRs).toMatchObject([{ ci: "success", ciPassed: false, ciRead: true }]);
    expect(ciVerdict((toBoardTask(row, new Set()).linkedPRs as CiResult[])[0])).toBe("nothingRan");
  });

  it("leaves the failed check's page to the task itself, since a card links nowhere but to the task", () => {
    const row = { ...bare, linkedPRs: [{ number: 1, title: "PR", url: "https://example.test/1", ciLabel: "e2e", ciUrl: "https://ci.test/7" }] };
    const [link] = toBoardTask(row, new Set()).linkedPRs as object[];
    expect(link).toMatchObject({ ciLabel: "e2e" });
    expect(link).not.toHaveProperty("ciUrl");
  });

  it("drops a blocker that is gone and empties a relation to one", () => {
    const [here, gone] = [id(), id()];
    const row = { ...bare, blockedBy: [here, gone], relations: [{ type: "relates", task: gone }, { type: "parent_of", task: here }] };

    expect(json(toBoardTask(row, new Set([String(here)])))).toMatchObject({
      blockedBy: [{ _id: String(here) }],
      relations: [{ type: "relates", task: null }, { type: "parent_of", task: { _id: String(here) } }],
    });
  });

  it("asks the database for every stored field it copies, and for no text", () => {
    const asked = BOARD_TASK_SELECT.split(" ");
    const copied = Object.keys(toBoardTask(bare, new Set())).filter((field) => !["parent", "progress", "waitingFor", "activeSince"].includes(field));

    for (const field of copied) expect(asked.map((path) => path.split(".")[0])).toContain(field);
    for (const field of ["agent", "assignedBy", "pmAssignedFor", "decision.state", "decision.createdAt"]) expect(asked).toContain(field);
    for (const field of ["description", "checklist", "checklist.text", "watchers"]) expect(asked).not.toContain(field);
  });
});

describe("who holds a task, in a row", () => {
  const maya = id();
  const held = (silentMinutes: number) => ({
    user: maya,
    client: "Claude Code",
    sessionHash: "4f2a".padEnd(64, "9"),
    credentialHash: "c".repeat(64),
    takenAt: new Date("2027-01-02T10:00:00.000Z"),
    renewedAt: new Date(Date.now() - silentMinutes * 60_000),
  });
  const row = (silentMinutes: number) =>
    json(toBoardTask({ _id: id(), hold: held(silentMinutes) }, new Set(), new Map([[String(maya), { username: "maya", fullName: "Maya Stone" }]]))).hold;

  it("names the person, the client and a short label of the session, and no key", () => {
    expect(row(1)).toEqual({ user: { username: "maya", fullName: "Maya Stone" }, client: "Claude Code", session: "4f2a", since: "2027-01-02T10:00:00.000Z", quiet: false });
  });

  it("asks the database for all it needs to say so, and not for what it must not", () => {
    const asked = BOARD_TASK_SELECT.split(" ").filter((path) => path.startsWith("hold"));
    expect(asked).toEqual(["hold.user", "hold.client", "hold.takenAt", "hold.renewedAt", "hold.question", "hold.sessionHash"]);
  });

  it("asks for what tells an open question from one nobody waits on, and not for its words", () => {
    const asked = BOARD_TASK_SELECT.split(" ").filter((path) => path.startsWith("question"));
    expect(asked).toEqual(["question._id", "question.kind", "question.state", "question.askedBy", "question.askedIn", "question.askedAt"]);
  });

  it("calls a session quiet after half an hour, not after a run's five minutes", () => {
    expect([row(20).quiet, row(40).quiet]).toEqual([false, true]);
  });

  it("says when a quiet session was last heard from, and nothing of it while the session works", () => {
    const { lastHeardAt } = row(40);
    expect(Date.now() - Date.parse(lastHeardAt)).toBeGreaterThanOrEqual(40 * 60_000);
    expect(row(20)).not.toHaveProperty("lastHeardAt");
  });

  it("answers none of the fields it reads only to work out what the task waits for", () => {
    const answered = toBoardTask({ _id: id(), agent: id(), assignedBy: id(), pmAssignedFor: id(), decision: { state: "pending" }, question: { state: "open" } }, new Set());
    for (const field of ["agent", "assignedBy", "pmAssignedFor", "decision", "question"]) expect(answered).not.toHaveProperty(field);
  });

  it("reads the same while the session goes on working, or every call it makes would resend the board", () => {
    expect(row(3)).toEqual(row(0));
  });

  it("asks for each holder once, and for nobody when nothing is held", async () => {
    const find = vi.fn((..._args: unknown[]) => ({ lean: async () => [{ _id: maya, username: "maya" }] }));
    const db = { User: { find } } as unknown as ScopedDb;
    expect((await holdersOf(db, [{}, { hold: null }])).size).toBe(0);
    expect(find).not.toHaveBeenCalled();
    await holdersOf(db, [{ hold: held(1) as never }, { hold: held(2) as never }]);
    expect(find).toHaveBeenCalledExactlyOnceWith({ _id: { $in: [String(maya)] } }, "username fullName");
  });
});

describe("linkedTaskIds", () => {
  const dbWith = (rows: { _id: unknown }[]) => {
    const find = vi.fn((..._args: unknown[]) => ({ lean: async () => rows }));
    return { db: { Task: { find } } as unknown as ScopedDb, find };
  };

  it("looks up only the links the list does not hold itself", async () => {
    const [a, b, elsewhere, gone] = [id(), id(), id(), id()];
    const { db, find } = dbWith([{ _id: elsewhere }]);

    const linked = await linkedTaskIds(db, [
      { _id: a, blockedBy: [b, elsewhere], relations: [{ type: "relates", task: gone }] },
      { _id: b },
    ]);

    expect(find).toHaveBeenCalledExactlyOnceWith({ _id: { $in: [String(elsewhere), String(gone)] } }, "_id");
    expect([...linked].sort()).toEqual([a, b, elsewhere].map(String).sort());
  });

  it("asks nothing when every link is on the list", async () => {
    const [a, b] = [id(), id()];
    const { db, find } = dbWith([]);

    await linkedTaskIds(db, [{ _id: a, blockedBy: [b] }, { _id: b }]);

    expect(find).not.toHaveBeenCalled();
  });
});
