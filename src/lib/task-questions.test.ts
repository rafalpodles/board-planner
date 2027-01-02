import { beforeEach, describe, expect, it, vi } from "vitest";
import sift from "sift";
import { Types } from "mongoose";

const logActivity = vi.fn();
const logActivities = vi.fn();
const announceStatusChange = vi.fn();
const createNotifications = vi.fn();
const raiseBoardVersion = vi.hoisted(() => vi.fn());
vi.mock("@/lib/board-version", () => ({ raiseBoardVersion }));

vi.mock("./db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/activity", () => ({ logActivity, logActivities }));
vi.mock("@/lib/in-app-notifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./in-app-notifications")>()),
  createNotifications,
}));
vi.mock("@/lib/task-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./task-service")>()),
  announceStatusChange,
}));
vi.mock("@/lib/grants", async (importOriginal) => ({ ...(await importOriginal<typeof import("./grants")>()), canBeAssigned: async () => true }));

const { askQuestion, answerQuestion, EARLIER_QUESTIONS_KEPT, NOT_HELD_BY_THE_RUN } = await import("./task-questions");
const { ALREADY_ANSWERED, ARCHIVED_SINCE, MOVED_SINCE, NO_SUCH_QUESTION, RUN_SINCE } = await import("./task-question-record");
const { CHANGED_MEANWHILE, FREE_QUESTIONS, HANDED_ON } = await import("./task-service");
const { HOLD_LEASE_MS, PERSON, UNATTENDED } = await import("./task-hold");

type Doc = Record<string, unknown>;

const TASK = "t1";
const PROJECT = "p1";
const ANNA = "69a52e3b399b27d3cbb2c5a1";
const BEN = "69a52e3b399b27d3cbb2c5a2";
const MACHINE = "69a52e3b399b27d3cbb2c5a3";
const COLUMNS = [
  { id: "todo", label: "To Do", role: "approved", order: 0 },
  { id: "next", label: "Next", role: "approved", order: 1 },
  { id: "doing", label: "Doing", role: "active", order: 2 },
  { id: "review", label: "Review", role: "review", order: 3 },
  { id: "done", label: "Done", role: "done", order: 4 },
];

const at = (doc: Doc, path: string) => path.split(".").reduce<unknown>((value, key) => (value as Doc | undefined)?.[key], doc);
function put(doc: Doc, path: string, value: unknown) {
  const keys = path.split(".");
  const last = keys.pop()!;
  const parent = keys.reduce<Doc>((value, key) => (value[key] ??= {}) as Doc, doc);
  if (value === undefined) delete parent[last];
  else parent[last] = value;
}

/** One task, its filters judged by MongoDB's semantics. `beforeWrite` lands between a read and the write that follows it. */
function board(task: Doc, { columns = COLUMNS, columnRules = [], beforeWrite }: { columns?: Doc[]; columnRules?: Doc[]; beforeWrite?: (doc: Doc) => void } = {}) {
  let doc: Doc | null = { _id: TASK, project: PROJECT, title: "Store it", taskNumber: 7, archivedAt: null, watchers: [], ...task };
  const copy = () => (doc ? structuredCloneWithIds(doc) : null);
  const query = (value: Doc | null) => {
    const chain = { select: () => chain, populate: async () => value, lean: async () => value, then: (ok: (v: unknown) => void) => ok(value) };
    return chain;
  };
  const db = {
    Task: {
      findOne: (filter: Doc) => query(doc && sift(filter as never)(doc) ? copy() : null),
      findOneAndUpdate: (filter: Doc, update: Record<string, Doc>) => {
        if (doc) beforeWrite?.(doc);
        if (!doc || !sift(filter as never)(doc)) return query(null);
        for (const [path, value] of Object.entries(update.$set ?? {})) put(doc, path, value);
        for (const path of Object.keys(update.$unset ?? {})) put(doc, path, undefined);
        for (const [path, by] of Object.entries(update.$inc ?? {})) put(doc, path, Number(at(doc, path) ?? 0) + Number(by));
        for (const [path, { $each, $slice }] of Object.entries(update.$push ?? {}) as [string, { $each: unknown[]; $slice: number }][]) {
          put(doc, path, [...((at(doc, path) as unknown[]) ?? []), ...$each].slice($slice));
        }
        return query(copy());
      },
    },
    Project: { findById: () => query({ _id: PROJECT, key: "AA", columns, columnRules }) },
    User: { findById: (id: unknown) => query(String(id) === BEN ? { _id: BEN, username: "ben", fullName: "Ben" } : { _id: id, username: "anna", fullName: "Anna" }) },
  };
  return { db: db as never, task: () => doc as Doc, remove: () => (doc = null) };
}

const structuredCloneWithIds = (value: unknown): Doc => {
  if (value instanceof Types.ObjectId || value instanceof Date || typeof value !== "object" || value === null) return value as never;
  if (Array.isArray(value)) return value.map(structuredCloneWithIds) as never;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, structuredCloneWithIds(item)]));
};

const running = (execution: Doc = {}): Doc => ({
  status: "doing",
  assignee: ANNA,
  assignedBy: ANNA,
  execution: { workerId: "w1", runId: "r1", lastRunId: "r1", statusBefore: "next", attempts: 1, phase: "Edit", ...execution },
});

const ASKED = {
  kind: "question" as const,
  text: "Which database?",
  reason: "The schema depends on it",
  options: ["Postgres", "Mongo"],
  recommended: "Postgres",
  step: "implement",
  stepName: "Implement",
  stepIndex: 1,
};

const ask = (db: never, runId = "r1", workerId = "w1") => askQuestion(db, { taskId: TASK, runId, workerId, actorId: MACHINE }, ASKED);

const QUESTION_ID = new Types.ObjectId("69a52e3b399b27d3cbb2c5f1");
const waiting = (over: Doc = {}, question: Doc = {}): Doc => ({
  status: "review",
  assignee: ANNA,
  assignedBy: BEN,
  execution: { workerId: "w1", lastRunId: "r1", attempts: 3, questions: 6 },
  question: {
    _id: QUESTION_ID,
    ...ASKED,
    askedBy: { kind: "worker", workerId: "w1", runId: "r1", step: "implement", stepName: "Implement", stepIndex: 1 },
    state: "open",
    askedIn: "review",
    returnTo: "next",
    askedAt: new Date("2027-01-01T10:00:00Z"),
    ...question,
  },
  ...over,
});

const answer = (db: never, actorId = ANNA, given = { option: "", text: "Postgres" }, options = {}) =>
  answerQuestion(db, { projectId: PROJECT, taskId: TASK, questionId: String(QUESTION_ID), actorId }, given, { holdActor: PERSON, ...options });

const heldByBen = (renewedAt = new Date()): Doc => ({
  user: new Types.ObjectId(BEN),
  client: "Claude Code",
  sessionHash: "s",
  credentialHash: "c",
  takenAt: renewedAt,
  renewedAt,
  from: { status: "review", assignee: new Types.ObjectId(ANNA), assignedBy: null, pmAssignedFor: null },
});
const silent = () => heldByBen(new Date(Date.now() - HOLD_LEASE_MS - 1_000));
const HELD = { ok: false, status: 409, error: expect.stringMatching(/^AA-7 is held by Ben \(@ben\) through Claude Code/), holdConflict: { client: "Claude Code" } };

beforeEach(() => vi.clearAllMocks());

describe("telling open boards of a question (BP-1284)", () => {
  it("does so once the history says when the task came to review, and not for a report delivered twice or refused", async () => {
    const { db } = board(running());
    await ask(db);
    expect(raiseBoardVersion.mock.calls).toEqual([[db, PROJECT]]);
    expect(logActivity.mock.invocationCallOrder[0]).toBeLessThan(raiseBoardVersion.mock.invocationCallOrder[0]);

    await ask(db);
    await ask(db, "r9");
    expect(raiseBoardVersion).toHaveBeenCalledTimes(1);
  });
});

describe("telling people an agent asks (BP-1285)", () => {
  it("sends the assignee and the watchers one notification, and no other for the move", async () => {
    const { db } = board({ ...running(), watchers: [BEN, ANNA] });
    await ask(db);

    expect(createNotifications).toHaveBeenCalledTimes(1);
    const [, sent] = createNotifications.mock.calls[0];
    expect(sent).toMatchObject({
      type: "agent_asks",
      taskId: TASK,
      projectId: PROJECT,
      actorId: MACHINE,
      title: "An agent needs an answer on AA-7",
      digestTitle: "An agent needs an answer",
      body: "Which database?",
      email: { kicker: "An agent asks", taskPills: [{ label: "Review" }], taskMeta: "asked during Implement", quote: { who: "The agent", text: "Which database?" } },
    });
    expect([...new Set(sent.recipientIds)].sort()).toEqual([ANNA, BEN]);
    expect(announceStatusChange.mock.calls[0][1]).toMatchObject({ tellFollowers: false });
  });

  it("puts a long question on one line and cuts it", async () => {
    const { db } = board(running());
    await askQuestion(db, { taskId: TASK, runId: "r1", workerId: "w1", actorId: MACHINE }, { ...ASKED, text: `One\n\n${"x".repeat(400)}` });
    const { body } = createNotifications.mock.calls[0][1];
    expect(body).toMatch(/^One x+…$/);
    expect(body).toHaveLength(300);
  });

  it("does not cut a long question through the middle of an emoji", async () => {
    const { db } = board(running());
    await askQuestion(db, { taskId: TASK, runId: "r1", workerId: "w1", actorId: MACHINE }, { ...ASKED, text: `${"x".repeat(298)}\u{1F600}${"y".repeat(50)}` });
    expect(createNotifications.mock.calls[0][1].body).toBe(`${"x".repeat(298)}…`);
  });

  it("says nothing when the run no longer holds the task", async () => {
    const { db } = board(running());
    await ask(db, "another");
    expect(createNotifications).not.toHaveBeenCalled();
  });
});

describe("a run that ends with a question", () => {
  it("leaves the record, moves the task to review and ends the run in one write", async () => {
    const { db, task } = board(running());

    expect(await ask(db)).toEqual({ ok: true });

    expect(task()).toMatchObject({
      status: "review",
      assignee: ANNA,
      assignedBy: ANNA,
      question: {
        kind: "question",
        text: "Which database?",
        reason: "The schema depends on it",
        options: ["Postgres", "Mongo"],
        recommended: "Postgres",
        askedBy: { kind: "worker", workerId: "w1", runId: "r1", step: "implement", stepName: "Implement", stepIndex: 1 },
        state: "open",
        askedIn: "review",
        returnTo: "next",
      },
    });
    expect(task().execution).not.toHaveProperty("runId");
    expect(task().execution).not.toHaveProperty("phase");
    expect(logActivity).toHaveBeenCalledWith(db, PROJECT, TASK, MACHINE, "status_changed", "status", "doing", "review");
    expect(announceStatusChange).toHaveBeenCalledTimes(1);
  });

  it("gives the attempt back for the first questions of a task and not after them", async () => {
    const first = board(running());
    await ask(first.db);
    expect(first.task().execution).toMatchObject({ attempts: 0, questions: 1 });

    const later = board(running({ questions: FREE_QUESTIONS }));
    await ask(later.db);
    expect(later.task().execution).toMatchObject({ attempts: 1, questions: FREE_QUESTIONS + 1 });
  });

  it("answers a repeated report the same and changes nothing", async () => {
    const { db, task } = board(running());
    await ask(db);
    const before = structuredCloneWithIds(task());

    expect(await ask(db)).toEqual({ ok: true });

    expect(task()).toEqual(before);
    expect(announceStatusChange).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["another machine", "r1", "w2"],
    ["an earlier run", "r0", "w1"],
  ])("refuses %s for good, with 412", async (_, runId, workerId) => {
    const { db, task } = board(running());

    expect(await ask(db, runId, workerId)).toEqual({ ok: false, error: NOT_HELD_BY_THE_RUN, status: 412 });
    expect(task().status).toBe("doing");
  });

  it("answers a late repeat the same after the question was answered and the task claimed again", async () => {
    const { db, task } = board({ ...running({ workerId: "w2", runId: "r2", lastRunId: "r2" }), question: { ...(waiting().question as Doc), state: "answered" } });
    const before = structuredCloneWithIds(task());

    expect(await ask(db)).toEqual({ ok: true });
    expect(await ask(db, "r1", "w3")).toMatchObject({ ok: false, status: 412 });
    expect(task()).toEqual(before);
  });

  it("answers a late repeat the same once a newer question took its place", async () => {
    const earlier = { ...(waiting().question as Doc), state: "answered" };
    const other = { ...earlier, askedBy: { kind: "worker", workerId: "w2", runId: "r2" } };
    const newer = { ...earlier, askedBy: { kind: "worker", workerId: "w4", runId: "r4" } };
    const { db, task } = board({ ...running({ workerId: "w3", runId: "r3", lastRunId: "r3" }), question: newer, earlierQuestions: [earlier, other] });
    const before = structuredCloneWithIds(task());

    expect(await ask(db)).toEqual({ ok: true });
    expect(await ask(db, "r2", "w2")).toEqual({ ok: true });
    expect(await ask(db, "r1", "w2")).toMatchObject({ ok: false, status: 412 });
    expect(await ask(db, "r2", "w1")).toMatchObject({ ok: false, status: 412 });
    expect(task()).toEqual(before);
  });

  it("does not undo where a person put the task while it ran", async () => {
    const { db, task } = board({ ...running({ runId: "" }), status: "done" });

    expect(await ask(db)).toMatchObject({ ok: false, status: 412 });
    expect(task().status).toBe("done");
  });

  it("writes nothing when the run loses the task between the read and the write", async () => {
    const { db, task } = board(running(), { beforeWrite: (doc) => put(doc, "execution.runId", "r2") });

    expect(await ask(db)).toMatchObject({ ok: false, status: 409 });
    expect(task()).not.toHaveProperty("question");
  });

  it("says so on a board with no review column, where the worker falls back to its move", async () => {
    const { db } = board(running(), { columns: COLUMNS.filter((c) => c.role !== "review") });

    expect(await ask(db)).toMatchObject({ ok: false, status: 422 });
  });

  it("keeps the answered question it replaces, and a bounded number of them", async () => {
    const answered: Doc = { ...(waiting().question as Doc), state: "answered", answer: { option: "", text: "Postgres", by: ANNA, at: new Date() } };
    (answered.askedBy as Doc).runId = "r0";
    const many = Array.from({ length: EARLIER_QUESTIONS_KEPT }, (_, n) => ({ n, askedBy: { kind: "worker", workerId: "w9", runId: `old${n}` } }));
    const { db, task } = board({ ...running(), question: answered, earlierQuestions: many });

    await ask(db);

    const kept = task().earlierQuestions as Doc[];
    expect(kept).toHaveLength(EARLIER_QUESTIONS_KEPT);
    expect(kept.at(-1)).toMatchObject({ text: "Which database?", answer: { text: "Postgres" } });
    expect(kept[0]).toMatchObject({ n: 1 });
  });

  it("keeps a session's question nobody answered, as closed", async () => {
    const { db, task } = board({ ...running(), question: { ...(waiting().question as Doc), askedBy: { kind: "session", runId: "" } } });

    await ask(db);

    expect(task().earlierQuestions).toMatchObject([{ text: "Which database?", state: "closed" }]);
  });

  it("does not keep a worker's question nobody answered", async () => {
    const { db, task } = board({ ...running(), question: { ...(waiting().question as Doc), state: "closed", askedBy: { kind: "worker", runId: "r0" } } });

    await ask(db);

    expect(task()).not.toHaveProperty("earlierQuestions");
  });

  it("is refused, naming the holder, on a task an agent session holds", async () => {
    const { db, task } = board({ ...running(), hold: heldByBen() });

    expect(await ask(db)).toMatchObject(HELD);
    expect(task()).toMatchObject({ status: "doing", hold: { client: "Claude Code" } });
    expect(task()).not.toHaveProperty("question");
  });

  it("changes nothing when a session takes the task between the read and the write", async () => {
    const { db, task } = board(running(), { beforeWrite: (doc) => put(doc, "hold", heldByBen()) });

    expect(await ask(db)).toMatchObject({ ok: false, status: 409 });
    expect(task()).not.toHaveProperty("question");
  });

  it("drops a hold that ran out", async () => {
    const { db, task } = board({ ...running(), hold: silent() });

    expect(await ask(db)).toEqual({ ok: true });
    expect(task()).not.toHaveProperty("hold");
  });
});

describe("a done column with rules (BP-1253)", () => {
  const columnRules = COLUMNS.flatMap(({ id }) => ["merged", "ci", "checklist"].map((rule) => ({ column: id, rule, categories: ["bug"] })));
  const unmet: Doc = { category: "bug", linkedPRs: [], checklist: [{ done: false }] };
  const nowDone = (id: string) => COLUMNS.map((column) => (column.id === id ? { ...column, role: "done" } : column));

  it("is no column an answer sends a task back to, though the task came from it", async () => {
    const { db, task } = board({ ...waiting(), ...unmet }, { columns: nowDone("next"), columnRules });

    expect(await answer(db)).toMatchObject({ ok: true });
    expect(task().status).toBe("todo");
  });

  it("is no column a question is left in, though it was the only one for review", async () => {
    const { db, task } = board({ ...running(), ...unmet }, { columns: nowDone("review"), columnRules });

    expect(await ask(db)).toMatchObject({ ok: false, status: 422 });
    expect(task()).toMatchObject({ status: "doing", execution: { runId: "r1" } });
    expect(task().question).toBeUndefined();
  });
});

describe("an answer", () => {
  it("is stored, returns the task to the column it came from and gives back every attempt, in one write", async () => {
    const { db, task } = board(waiting());

    const result = await answer(db, BEN, { option: "Mongo", text: "the cluster is there" });

    expect(result).toMatchObject({ ok: true, question: { state: "answered", answer: { option: "Mongo", text: "the cluster is there" } } });
    expect(task()).toMatchObject({
      status: "next",
      assignee: ANNA,
      assignedBy: BEN,
      execution: { attempts: 0, questions: 6 },
      question: { state: "answered", answer: { option: "Mongo", text: "the cluster is there" } },
    });
    expect(String(((task().question as Doc).answer as Doc).by)).toBe(BEN);
  });

  it("names who answered in the history, beside the move", async () => {
    const { db } = board(waiting());

    await answer(db, BEN);

    const row = { projectId: PROJECT, taskId: TASK, userId: BEN };
    expect(logActivities).toHaveBeenCalledWith(db, [
      { ...row, action: "question_answered" },
      { ...row, action: "status_changed", field: "status", oldValue: "review", newValue: "next" },
    ]);
    expect(announceStatusChange).toHaveBeenCalledWith(db, expect.objectContaining({ actorId: BEN }));
  });

  it("goes to the first approved column when the one it came from is approved no more", async () => {
    const { db, task } = board(waiting({}, { returnTo: "gone" }));

    await answer(db);

    expect(task().status).toBe("todo");
  });

  it("lets one of two people through and tells the other with 409", async () => {
    const { db, task } = board(waiting());

    const results = await Promise.all([answer(db, ANNA, { option: "", text: "A" }), answer(db, BEN, { option: "", text: "B" })]);

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toEqual({ ok: false, error: ALREADY_ANSWERED, status: 409 });
    expect(logActivities).toHaveBeenCalledTimes(1);
    expect(((task().question as Doc).answer as Doc).text).toBe("A");
  });

  const between: [string, (doc: Doc) => void, string][] = [
    ["a run took the task up again", (doc) => Object.assign(doc, { status: "doing", execution: { runId: "r2", lastRunId: "r2" } }), RUN_SINCE],
    ["a deploy from before the record claimed it and parked it again", (doc) => put(doc, "execution.lastRunId", "r2"), RUN_SINCE],
    ["a claim closed the question", (doc) => put(doc, "question.state", "closed"), RUN_SINCE],
    ["somebody moved it", (doc) => put(doc, "status", "done"), MOVED_SINCE],
    ["somebody archived it", (doc) => put(doc, "archivedAt", new Date()), ARCHIVED_SINCE],
    ["a newer question took its place", (doc) => put(doc, "question._id", new Types.ObjectId()), NO_SUCH_QUESTION],
  ];

  it.each(between)("is refused and changes nothing once %s", async (_, change, error) => {
    const { db, task } = board(waiting());
    change(task());
    const before = structuredCloneWithIds(task());

    expect(await answer(db)).toEqual({ ok: false, error, status: 409 });
    expect(task()).toEqual(before);
  });

  it.each(between)("is refused when %s between the read and the write", async (_, change, error) => {
    const { db, task } = board(waiting(), { beforeWrite: change });

    expect(await answer(db)).toEqual({ ok: false, error, status: 409 });
    expect(task().question).not.toHaveProperty("answer");
    expect(logActivities).not.toHaveBeenCalled();
  });

  it("is refused to a session's question while a run holds the task", async () => {
    const held = { workerId: "w1", runId: "r2", lastRunId: "r2", attempts: 1 };
    const { db, task } = board(waiting({ status: "doing", hold: { ...heldByBen(), question: QUESTION_ID } }, { askedBy: { kind: "session" }, askedIn: "doing" }), { beforeWrite: (doc) => put(doc, "execution", held) });

    expect(await answer(db)).toEqual({ ok: false, error: CHANGED_MEANWHILE, status: 409 });
    expect(task().execution).toEqual(held);
  });

  it("is refused on a task that was deleted", async () => {
    const gone = board(waiting());
    gone.remove();

    expect(await answer(gone.db)).toMatchObject({ ok: false, status: 404 });
  });

  it("keeps whoever the task was given to meanwhile", async () => {
    const { db, task } = board(waiting(), { beforeWrite: (doc) => put(doc, "assignee", BEN) });

    expect(await answer(db)).toMatchObject({ ok: true });
    expect(task()).toMatchObject({ assignee: BEN, status: "next" });
  });

  it("is refused to somebody who may act only on their own tasks once it went to another person", async () => {
    const { db, task } = board(waiting(), { beforeWrite: (doc) => put(doc, "assignee", BEN) });

    expect(await answer(db, ANNA, { option: "", text: "yes" }, { whileAssignedTo: ANNA })).toEqual({ ok: false, error: HANDED_ON, status: 403 });
    expect(task().status).toBe("review");
  });

  const taken = (doc: Doc) => Object.assign(doc, { status: "doing", assignee: BEN, hold: heldByBen() });

  it("names the agent session that took the task, and leaves it the task", async () => {
    const { db, task } = board(waiting());
    taken(task());
    const before = structuredCloneWithIds(task());

    expect(await answer(db)).toMatchObject(HELD);
    expect(task()).toEqual(before);
  });

  it("names a session that took it between the read and the write", async () => {
    const { db, task } = board(waiting(), { beforeWrite: taken });

    expect(await answer(db, ANNA, { option: "", text: "yes" }, { whileAssignedTo: ANNA })).toMatchObject(HELD);
    expect(task()).toMatchObject({ status: "doing", question: { state: "open" }, hold: { client: "Claude Code" } });
  });

  it("says only that the task moved once that session's hold ran out", async () => {
    const { db } = board(waiting({ status: "doing", hold: silent() }));

    expect(await answer(db)).toEqual({ ok: false, error: MOVED_SINCE, status: 409 });
  });

  it("ends a hold in the question's own column as any move by a person does, and gives its assignment back", async () => {
    const { db, task } = board(waiting({ assignee: BEN, hold: heldByBen() }));

    expect(await answer(db)).toMatchObject({ ok: true });
    expect(task()).not.toHaveProperty("hold");
    expect(String(task().assignee)).toBe(ANNA);
    expect(logActivity).toHaveBeenCalledWith(db, PROJECT, TASK, ANNA, "updated", "assignee", "ben", "anna");
  });

  it("gives whoever is not a person no way round a hold", async () => {
    const held = board(waiting({ hold: heldByBen() }));
    expect(await answer(held.db, ANNA, undefined, { holdActor: UNATTENDED })).toMatchObject(HELD);
    expect(await answer(held.db, ANNA, undefined, { holdActor: undefined })).toMatchObject(HELD);

    const since = board(waiting(), { beforeWrite: (doc) => put(doc, "hold", heldByBen()) });
    expect(await answer(since.db, ANNA, undefined, { holdActor: UNATTENDED })).toMatchObject({ ok: false, status: 409 });

    for (const { task } of [held, since]) expect(task()).toMatchObject({ status: "review", question: { state: "open" } });
  });

  it("does not say the task was handed on, or answered, when only its hold changed", async () => {
    const { db } = board(waiting(), { beforeWrite: (doc) => put(doc, "hold", heldByBen()) });

    expect(await answer(db, ANNA, { option: "", text: "yes" }, { whileAssignedTo: ANNA })).toEqual({ ok: false, error: CHANGED_MEANWHILE, status: 409 });
  });

  it("takes only an option the question has", async () => {
    const { db, task } = board(waiting());

    expect(await answer(db, ANNA, { option: "Oracle", text: "" })).toMatchObject({ ok: false, status: 400 });
    expect(task().status).toBe("review");
  });
});
