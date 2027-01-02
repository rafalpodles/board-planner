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

const {
  askQuestion, answerQuestion, EARLIER_QUESTIONS_KEPT, NOT_HELD_BY_THE_RUN, PLAN_NEEDS_A_VERDICT, QUESTION_TAKES_NO_VERDICT,
} = await import("./task-questions");
const { planBasis } = await import("./task-plan");
const { AGENT_DOES_NOT_PLAN, ALREADY_ANSWERED, ARCHIVED_SINCE, EDITED_SINCE_SHOWN, MOVED_SINCE, NO_AGENT_TO_CARRY_IT_OUT, NO_SUCH_QUESTION, RUN_SINCE } = await import("./task-question-record");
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
    AgentBlock: { find: () => query([{ key: "plan-for-approval" }] as never) },
    Agent: { findById: (id: string) => query({ composition: { analysis: id === "planner" ? [{ key: "plan-for-approval" }] : [], implementation: [{ key: "implement" }] } }) },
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
  workKept: false,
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

// BP-1276
describe("a plan", () => {
  const TEXT = { title: "Store it", description: "In a database", checklist: [] as never[] };
  const BASIS = planBasis(TEXT);
  const planned = (over: Doc = {}, question: Doc = {}) =>
    waiting({ ...TEXT, agent: "planner", ...over }, { kind: "plan", text: "1. Add a table", options: [], recommended: "", reason: "", basis: BASIS, ...question });
  const approve = (db: never, over: Doc = {}, options = {}) => answer(db, ANNA, { option: "", text: "", verdict: "approved", basis: BASIS, ...over } as never, options);
  const reject = (db: never, text = "Too large") => answer(db, ANNA, { option: "", text, verdict: "rejected" } as never);

  it("is left on the task like a question, and its attempt comes back", async () => {
    const { db, task } = board(running());
    await askQuestion(db, { taskId: TASK, runId: "r1", workerId: "w1", actorId: MACHINE }, { ...ASKED, kind: "plan", text: "1. Add a table", options: [], basis: BASIS });

    expect(task()).toMatchObject({ status: "review", question: { kind: "plan", state: "open", basis: BASIS }, execution: { attempts: 0 } });
    expect(createNotifications.mock.calls[0][1]).toMatchObject({ type: "agent_asks", title: "Plan to approve on AA-7", body: "1. Add a table" });
  });

  it("is announced in plain words, whatever it is formatted with", async () => {
    const text = "## What Changes\n\n- **Invoices** keep `owner`\n  - also old ones\n\n### Tests ###\n```ts\na();\n```\n> 1. Run them";
    const { db } = board(running());
    await askQuestion(db, { taskId: TASK, runId: "r1", workerId: "w1", actorId: MACHINE }, { ...ASKED, kind: "plan", text, options: [], basis: BASIS });

    const { body, email } = createNotifications.mock.calls[0][1];
    expect(body).toBe("What Changes: Invoices keep owner also old ones Tests: a(); 1. Run them");
    expect(email.quote.text).toBe(body);
  });

  it("waits for a person, so the PM is not asked to review it, as it is for a question", async () => {
    const plan = board(running());
    await askQuestion(plan.db, { taskId: TASK, runId: "r1", workerId: "w1", actorId: MACHINE }, { ...ASKED, kind: "plan", options: [], basis: BASIS });
    await ask(board(running()).db);
    expect(announceStatusChange.mock.calls.map(([, move]) => move.forAPerson)).toEqual([true, false]);
  });

  it("is written by nobody but the run that holds the task", async () => {
    const { db, task } = board(running());
    const given = { ...ASKED, kind: "plan" as const, options: [], basis: BASIS };

    expect(await askQuestion(db, { taskId: TASK, runId: "r1", workerId: "w2", actorId: MACHINE }, given)).toMatchObject({ status: 412 });
    expect(await askQuestion(db, { taskId: TASK, runId: "r2", workerId: "w1", actorId: MACHINE }, given)).toMatchObject({ status: 412 });
    expect(task().question).toBeUndefined();
  });

  it("goes back to work approved, with the remarks and the text it was approved for", async () => {
    const { db, task } = board(planned());

    expect(await approve(db, { text: "Keep it small" })).toMatchObject({ ok: true });
    expect(task()).toMatchObject({
      status: "next",
      execution: { attempts: 0 },
      question: { state: "answered", answer: { verdict: "approved", text: "Keep it small", basis: BASIS, by: new Types.ObjectId(ANNA) } },
    });
    expect(logActivities.mock.calls[0][1].map((row: Doc) => row.action)).toEqual(["plan_approved", "status_changed"]);
    expect(announceStatusChange).toHaveBeenCalledOnce();
  });

  it("stays in review when rejected, where no machine claims it, and the people on the task are told why", async () => {
    const { db, task } = board(planned({ watchers: [BEN] }));

    expect(await reject(db)).toMatchObject({ ok: true });
    expect(task()).toMatchObject({ status: "review", question: { state: "answered", answer: { verdict: "rejected", text: "Too large" } } });
    expect(logActivities.mock.calls[0][1].map((row: Doc) => row.action)).toEqual(["plan_rejected"]);
    expect(announceStatusChange).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(createNotifications).toHaveBeenCalledOnce());
    expect(createNotifications.mock.calls[0][1]).toMatchObject({
      type: "agent_asks",
      title: "Anna rejected the plan for AA-7",
      body: "Too large",
      actorId: ANNA,
      recipientIds: expect.arrayContaining([BEN]),
      email: { quote: { who: "Anna" } },
    });
  });

  it("says nothing of a reason in the notification when none was given", async () => {
    expect(await reject(board(planned({ watchers: [BEN] })).db, "")).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(createNotifications).toHaveBeenCalledOnce());
    const told = createNotifications.mock.calls[0][1];
    expect(told).toMatchObject({ title: "Anna rejected the plan for AA-7", body: "" });
    expect(told.email).not.toHaveProperty("quote");
  });

  it("is not approved by somebody who read an older text of the task", async () => {
    const { db, task } = board(planned({ description: "In a file" }));

    expect(await approve(db)).toEqual({ ok: false, status: 409, error: EDITED_SINCE_SHOWN });
    expect(task().status).toBe("review");

    expect(await approve(db, { basis: planBasis({ ...TEXT, description: "In a file" }) })).toMatchObject({ ok: true });
  });

  it("is out of date, not approved for the new text, when an edit lands between the read and the write", async () => {
    const { db, task } = board(planned(), { beforeWrite: (doc) => (doc.description = "In a file") });

    await approve(db);

    expect((task().question as { answer: Doc }).answer.basis).toBe(BASIS);
    expect(planBasis(task() as never)).not.toBe(BASIS);
  });

  it("is not approved for an agent without a Plan step, and can still be rejected", async () => {
    for (const [agent, error] of [["coder", AGENT_DOES_NOT_PLAN], [undefined, NO_AGENT_TO_CARRY_IT_OUT]] as const) {
      const { db, task } = board(planned({ agent }));
      expect(await approve(db)).toEqual({ ok: false, status: 409, error });
      expect(await reject(db)).toMatchObject({ ok: true });
      expect(task().status).toBe("review");
    }
  });

  it("is not approved when the agent changes between the read and the write", async () => {
    const { db, task } = board(planned(), { beforeWrite: (doc) => (doc.agent = "coder") });

    expect(await approve(db)).toMatchObject({ ok: false, status: 409, error: CHANGED_MEANWHILE });
    expect(task().status).toBe("review");
  });

  it("is approved for whoever the task was given to meanwhile", async () => {
    const { db, task } = board(planned({ assignee: BEN }));
    expect(await approve(db)).toMatchObject({ ok: true });
    expect(task().assignee).toBe(BEN);
  });

  it.each([
    ["moved", { status: "todo" }, {}, /moved since the plan was written/],
    ["archived", { archivedAt: new Date() }, {}, /Restore it to approve or reject its plan/],
    ["taken up by a run", { execution: { workerId: "w1", runId: "r2", lastRunId: "r2" } }, {}, /run has taken the task up again since the plan/],
    ["already judged", {}, { state: "answered" }, /already approved or rejected that plan/],
  ])("takes no verdict on a task %s, and says so of a plan", async (_, over, question, words) => {
    for (const give of [approve, reject]) {
      const { db } = board(planned(over, question));
      expect(await give(db)).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(words) });
    }
  });

  describe("where a column became a done one with rules (BP-1253)", () => {
    const columnRules = COLUMNS.flatMap(({ id }) => ["merged", "ci", "checklist"].map((rule) => ({ column: id, rule, categories: ["bug"] })));
    const nowDone = (id: string) => ({ columns: COLUMNS.map((column) => (column.id === id ? { ...column, role: "done" } : column)), columnRules });
    const unmet = { category: "bug", linkedPRs: [] };

    it("sends an approved one to an approved column, not to the done one it came from", async () => {
      const { db, task } = board(planned(unmet), nowDone("next"));
      expect(await approve(db)).toMatchObject({ ok: true });
      expect(task().status).toBe("todo");
    });

    it("moves a rejected one nowhere", async () => {
      const { db, task } = board(planned(unmet), nowDone("next"));
      expect(await answer(db, ANNA, { verdict: "rejected", text: "No" } as never)).toMatchObject({ ok: true });
      expect(task()).toMatchObject({ status: "review", question: { state: "answered" } });
      expect(logActivities.mock.calls[0][1].map((row: Doc) => row.action)).toEqual(["plan_rejected"]);
    });

    it("leaves none to wait in it", async () => {
      const { db, task } = board({ ...running(), ...unmet }, nowDone("review"));
      expect(await askQuestion(db, { taskId: TASK, runId: "r1", workerId: "w1", actorId: MACHINE }, { ...ASKED, kind: "plan", options: [], basis: BASIS })).toMatchObject({ ok: false, status: 422 });
      expect(task()).toMatchObject({ status: "doing" });
      expect(task()).not.toHaveProperty("question");
    });
  });

  it("is not answered like a question, nor a question judged like a plan", async () => {
    expect(await answer(board(planned()).db)).toEqual({ ok: false, status: 400, error: PLAN_NEEDS_A_VERDICT });
    expect(await approve(board(waiting(TEXT)).db)).toEqual({ ok: false, status: 400, error: QUESTION_TAKES_NO_VERDICT });
  });

  it("is kept when a question takes its place while it is carried out", async () => {
    const approved = { _id: QUESTION_ID, kind: "plan", state: "answered", askedBy: { workerId: "w1", runId: "r0" }, answer: { verdict: "approved", basis: BASIS } };
    const { db, task } = board({ ...running(), question: approved });

    await ask(db);

    expect(task()).toMatchObject({ question: { kind: "question" }, earlierQuestions: [{ kind: "plan", answer: { verdict: "approved", basis: BASIS } }] });
  });
});
