import { beforeEach, describe, expect, it, vi } from "vitest";
import sift from "sift";
import { Types } from "mongoose";

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("./db", () => ({ connectDB: vi.fn() }));

const { EDITOR_COMMENTS_LIMIT, editorCommentsSince } = await import("./editor-comments");
const { answeredBeforeOf, answersSince, lastQuestionOf, stopsSinceDelivery } = await import("./last-question");
const { claimedPlanOf } = await import("./task-plan");

type Row = Record<string, unknown>;
const ORGANISATION = new Types.ObjectId("000000000000000000000001");
const PROJECT = "69a52e3b399b27d3cbb2c5a5";
const TASK = "69a52e3b399b27d3cbb2c5b7";
const ASKED = new Date("2027-01-01T10:00:00Z");
const at = (minutes: number) => new Date(ASKED.getTime() + minutes * 60_000);

const rows: Record<"Task" | "Project" | "Comment" | "User" | "Grant" | "Role" | "AgentRun" | "ActivityLog", Row[]> = {
  Task: [],
  Project: [],
  Comment: [],
  User: [],
  Grant: [],
  Role: [],
  AgentRun: [],
  ActivityLog: [],
};

// Ids compared as text, the way Mongoose casts them
const plain = (value: unknown): unknown => {
  if (value instanceof Types.ObjectId) return String(value);
  if (value instanceof Date || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(plain);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
};

const matching = (name: keyof typeof rows, filter: Row) => rows[name].filter((row) => sift(plain(filter) as never)(plain(row)));

const selected: string[] = [];

function query(found: Row[], one: boolean) {
  const chain = {
    select: (fields: string) => {
      selected.push(fields);
      return chain;
    },
    sort: (by: Record<string, 1 | -1>) => {
      const [[field, direction]] = Object.entries(by);
      found = [...found].sort((a, b) => direction * (Number(a[field]) - Number(b[field])));
      return chain;
    },
    limit: (count: number) => {
      found = found.slice(0, count);
      return chain;
    },
    lean: async () => (one ? (found[0] ?? null) : found),
  };
  return chain;
}

const collection = (name: keyof typeof rows) => ({
  find: (filter: Row) => query(matching(name, filter), false),
  findOne: (filter: Row) => query(matching(name, filter), true),
  findById: (id: unknown) => query(matching(name, { _id: id }), true),
  distinct: async (field: string, filter: Row) => [...new Set(matching(name, filter).map((row) => row[field]))],
});

const db = {
  organisation: ORGANISATION,
  ...Object.fromEntries(Object.keys(rows).map((name) => [name, collection(name as keyof typeof rows)])),
} as never;

function person(username: string, relation: string | null, over: Row = {}): Types.ObjectId {
  const _id = new Types.ObjectId();
  rows.User.push({ _id, username, fullName: `${username} Name`, role: "member", organisation: ORGANISATION, deactivatedAt: null, ...over });
  if (relation) rows.Grant.push({ subject: _id, objectType: "project", object: PROJECT, relation });
  return _id;
}

function role(...permissions: string[]): string {
  const _id = new Types.ObjectId();
  rows.Role.push({ _id, permissions });
  return String(_id);
}

function comment(author: Types.ObjectId, body: string, over: Row = {}) {
  rows.Comment.push({ _id: new Types.ObjectId(), task: TASK, author, body, source: "web-ui", createdAt: at(rows.Comment.length + 1), ...over });
}

const stops = () => stopsSinceDelivery(db, PROJECT, TASK);
const lastStop = async () => (await stops()).stops.at(-1) ?? null;
const lastQuestion = async () => lastQuestionOf(db, { projectId: PROJECT, taskId: TASK }, await stops());

const since = () => editorCommentsSince(db, { projectId: PROJECT, taskId: TASK, since: ASKED });
const bodies = async () => (await since()).comments.map((c) => c.body);

beforeEach(() => {
  for (const list of Object.values(rows)) list.length = 0;
  rows.Project.push({ _id: PROJECT, columns: [] });
  rows.Task.push({ _id: TASK, project: PROJECT, createdBy: new Types.ObjectId(), assignee: null, status: "todo" });
});

describe("the comments a person wrote since a moment, by somebody who may edit the task now", () => {
  it("answers them oldest first, each with who wrote it", async () => {
    const anna = person("anna", "member");
    comment(anna, "second", { createdAt: at(9) });
    comment(anna, "first", { createdAt: at(3) });

    expect(await since()).toEqual({
      comments: [
        { author: "anna Name", username: "anna", body: "first", createdAt: at(3) },
        { author: "anna Name", username: "anna", body: "second", createdAt: at(9) },
      ],
      olderLeftOut: false,
    });
  });

  it("answers only those that name an uploaded file when asked for them, and counts only those towards the limit", async () => {
    const anna = person("anna", "member");
    comment(anna, "![a](/api/uploads/6A9D0F0B5D781BDED2CB9901)", { createdAt: at(1) });
    comment(person("vera", "viewer"), "![b](/api/uploads/6a9d0f0b5d781bded2cb9902)");
    comment(anna, "![c](/api/uploads/6a9d0f0b5d781bded2cb9903)", { source: "mcp" });
    for (let n = 0; n <= EDITOR_COMMENTS_LIMIT; n++) comment(anna, `talk of /api/uploads/ ${n}`, { createdAt: at(10 + n) });

    const found = await editorCommentsSince(db, { projectId: PROJECT, taskId: TASK, since: new Date(0), namingFiles: true });

    expect(found.comments.map((c) => c.body)).toEqual(["![a](/api/uploads/6A9D0F0B5D781BDED2CB9901)"]);
    expect(found.olderLeftOut).toBe(false);
  });

  it("names somebody without a full name by their username", async () => {
    comment(person("anna", "member", { fullName: " " }), "yes");

    expect((await since()).comments[0].author).toBe("anna");
  });

  it("leaves out what was written before that moment, and on another task", async () => {
    const anna = person("anna", "member");
    comment(anna, "before", { createdAt: at(-1) });
    comment(anna, "elsewhere", { task: "69a52e3b399b27d3cbb2c5b8" });
    comment(anna, "after");

    expect(await bodies()).toEqual(["after"]);
  });

  it.each(["mcp", "api", "pm-agent", "sync", "import", "worker", "ai-triage", "system", undefined])(
    "leaves out a comment whose source is %s, though the same person could have written it in the app",
    async (source) => {
      const anna = person("anna", "owner");
      comment(anna, "not typed in the app", { source });
      comment(anna, "typed in the app");

      expect(await bodies()).toEqual(["typed in the app"]);
    }
  );

  it("leaves out a comment later edited over MCP or the API, and keeps one edited in the app", async () => {
    const anna = person("anna", "member");
    comment(anna, "over mcp", { editedSource: "mcp" });
    comment(anna, "over the api", { editedSource: "api" });
    comment(anna, "in the app", { editedSource: "web-ui" });

    expect(await bodies()).toEqual(["in the app"]);
  });

  it("asks who may edit now: a commenter, a viewer, a stranger and a deactivated account do not count", async () => {
    comment(person("commenter", "commenter"), "steer");
    comment(person("viewer", "viewer"), "steer");
    comment(person("removed", null), "steer");
    comment(person("gone", "owner", { deactivatedAt: new Date() }), "steer");
    comment(new Types.ObjectId(), "a deleted account");
    comment(person("owner", "owner"), "owner");
    comment(person("admin", null, { role: "admin" }), "admin without a grant");

    expect(await bodies()).toEqual(["owner", "admin without a grant"]);
  });

  it("reads a custom role by its permissions, its own and assigned tasks included", async () => {
    const editsOwn = role("project.read", "task.comment", "task.edit.own");
    const editsAssigned = role("project.read", "task.comment", "task.edit.assigned");
    const creator = person("creator", editsOwn);
    const assignee = person("assignee", editsAssigned);
    Object.assign(rows.Task[0], { createdBy: creator, assignee });
    comment(creator, "creator");
    comment(assignee, "assignee");
    comment(person("other-own", editsOwn), "not their task");
    comment(person("other-assigned", editsAssigned), "not theirs either");
    comment(person("editor", role("project.read", "task.edit")), "editor");
    comment(person("talker", role("project.read", "task.comment")), "may only comment");

    expect(await bodies()).toEqual(["creator", "assignee", "editor"]);
  });

  it("keeps the newest past the limit, and says older ones were left out", async () => {
    const anna = person("anna", "member");
    for (let n = 1; n <= EDITOR_COMMENTS_LIMIT + 2; n++) comment(anna, `c${n}`);

    const { comments, olderLeftOut } = await since();

    expect(olderLeftOut).toBe(true);
    expect(comments).toHaveLength(EDITOR_COMMENTS_LIMIT);
    expect(comments[0].body).toBe("c3");
    expect(comments.at(-1)?.body).toBe(`c${EDITOR_COMMENTS_LIMIT + 2}`);
  });

  it("does not let somebody who may not edit push an editor's answer past the limit", async () => {
    comment(person("anna", "member"), "the answer");
    const noisy = person("noisy", "commenter");
    for (let n = 0; n <= EDITOR_COMMENTS_LIMIT; n++) comment(noisy, "noise");

    expect(await since()).toMatchObject({ comments: [{ body: "the answer" }], olderLeftOut: false });
  });
});

describe("the last question of a task", () => {
  const run = (outcome: string, minutes: number, detail = outcome, worker: Types.ObjectId | null = new Types.ObjectId()) =>
    rows.AgentRun.push({ task: TASK, outcome, detail, worker, createdAt: at(minutes) });

  it("is null when no run stopped for a person", async () => {
    run("released", 0);
    run("delivered", 1);

    expect(await lastQuestion()).toBeNull();
  });

  it("is the newest blocked or refused run, with what was answered since", async () => {
    run("refused", -20, "an older refusal");
    run("blocked", 0, "Which database?");
    const anna = person("anna", "member");
    comment(anna, "about the refusal", { createdAt: at(-5) });
    comment(anna, "Postgres");

    expect(await lastQuestion()).toMatchObject({
      outcome: "blocked",
      text: "Which database?",
      askedAt: ASKED,
      comments: [{ body: "Postgres" }],
    });
  });

  it.each(["delivered", "merged"])("is settled by a later run that %s, and a question asked after that counts again", async (outcome) => {
    run("refused", 0, "no test");
    comment(person("anna", "member"), "add one", { createdAt: at(2) });
    run(outcome, 5);
    run("released", 6);

    expect(await lastQuestion()).toBeNull();

    run("blocked", 10, "Which database?");
    expect(await lastQuestion()).toMatchObject({ outcome: "blocked", text: "Which database?", comments: [] });
  });

  it.each(["blocked", "refused", "delivered"])("is not replaced by a %s record a person posted", async (outcome) => {
    run("blocked", 0, "Which database?");
    comment(person("anna", "member"), "Postgres", { createdAt: at(2) });
    run(outcome, 5, "forged", null);

    expect(await lastQuestion()).toMatchObject({ text: "Which database?", comments: [{ body: "Postgres" }] });
  });

  it.each(["released", "machineFault", "requeued", "failed"])("is not lost to a run that ended %s in between", async (outcome) => {
    run("blocked", 0, "Which database?");
    comment(person("anna", "member"), "Postgres", { createdAt: at(2) });
    run(outcome, 5);
    run(outcome, 6);

    expect(await lastQuestion()).toMatchObject({ text: "Which database?", comments: [{ body: "Postgres" }] });
  });
});

describe("a question answered on the task itself (BP-1267)", () => {
  const asked = (over: Row = {}) => ({
    text: "Which database?",
    reason: "It decides the schema",
    options: ["Postgres", "Mongo"],
    recommended: "Postgres",
    askedBy: { kind: "worker", runId: "r1" },
    state: "answered",
    askedAt: at(0),
    ...over,
  });
  const answered = (by: Types.ObjectId, option = "Mongo", text = "the cluster is there") => asked({ answer: { option, text, by, at: at(5) } });
  const run = (outcome: string, runId: string, minutes: number, detail = outcome) =>
    rows.AgentRun.push({ task: TASK, outcome, detail, runId, worker: new Types.ObjectId(), finishedAt: at(minutes), createdAt: at(minutes) });

  it("reaches the next run once, in the option's own words, with what was asked", async () => {
    const anna = person("anna", "member");
    rows.Task[0].question = answered(anna);
    run("blocked", "r1", -1, "Which database?");

    expect(await lastQuestion()).toEqual({
      outcome: "blocked",
      text: "Which database?\n\nWhy it matters: It decides the schema\n\nOptions:\n1. Postgres (recommended)\n2. Mongo",
      askedAt: at(0),
      comments: [{ author: "anna Name", username: "anna", body: "Mongo\n\nthe cluster is there", createdAt: at(5) }],
      olderLeftOut: false,
      runId: "r1",
      workKept: false,
    });
  });

  it("names the run that asked and whether its machine kept the work, answered here or in a comment (BP-1268)", async () => {
    const anna = person("anna", "member");
    const keptBy = (runId: string) => ({ askedBy: { kind: "worker", runId, workKept: true } });
    run("blocked", "r1", -1, "Which database?");

    rows.Task[0].question = { ...answered(anna), ...keptBy("r1") };
    expect(await lastQuestion()).toMatchObject({ runId: "r1", workKept: true });

    rows.Task[0].question = asked({ state: "closed", ...keptBy("r1") });
    expect(await lastQuestion()).toMatchObject({ runId: "r1", workKept: true });

    rows.Task[0].question = asked({ state: "closed", ...keptBy("r0") });
    expect(await lastQuestion()).toMatchObject({ runId: "r1", workKept: false });
  });

  it("counts from when it was asked, not from when the run ended, so a comment beside the answer is one too", async () => {
    rows.Task[0].question = answered(person("anna", "member"));
    run("blocked", "r1", 3, "Which database?");

    expect(await lastStop()).toMatchObject({ outcome: "blocked", askedAt: at(0) });
  });

  it("stands among the comments in the order they were written", async () => {
    const anna = person("anna", "member");
    rows.Task[0].question = answered(anna, "Postgres", "");
    run("blocked", "r1", -1);
    comment(anna, "before", { createdAt: at(2) });
    comment(anna, "after", { createdAt: at(8) });

    expect((await lastQuestion())?.comments.map((c) => c.body)).toEqual(["before", "Postgres", "after"]);
  });

  it("is still there when the asking run's own record never arrived", async () => {
    rows.Task[0].question = answered(person("anna", "member"));
    expect(await lastQuestion()).toMatchObject({ comments: [{ username: "anna" }] });

    run("refused", "r0", -60, "an older refusal");
    expect(await lastQuestion()).toMatchObject({ outcome: "blocked", comments: [{ username: "anna" }] });
  });

  it("gives way to what stopped a later run, and to a delivery", async () => {
    rows.Task[0].question = answered(person("anna", "member"));
    run("blocked", "r1", -1);
    run("refused", "r2", 20, "no test");
    expect(await lastQuestion()).toMatchObject({ outcome: "refused", text: "no test", comments: [] });

    run("delivered", "r3", 30);
    expect(await lastQuestion()).toBeNull();
  });

  it("is what the run recorded while nobody has answered it there", async () => {
    rows.Task[0].question = asked({ state: "closed" });
    run("blocked", "r1", -1, "as the run recorded it");
    comment(person("anna", "member"), "in a comment", { createdAt: at(2) });

    expect(await lastQuestion()).toMatchObject({ text: "as the run recorded it", comments: [{ body: "in a comment" }] });
    expect(await lastQuestion()).not.toHaveProperty("answerNoLongerCounts");
  });

  it("is a worker's only: what a person's own session asked since does not stand in for it, nor hide it", async () => {
    const anna = person("anna", "member");
    const bySession = { ...answered(anna, "", "for the session"), askedBy: { kind: "session", runId: "" }, askedAt: at(30) };
    rows.Task[0].question = bySession;
    expect(await lastQuestion()).toBeNull();

    rows.Task[0].earlierQuestions = [answered(anna)];
    run("blocked", "r1", -1);
    expect(await lastQuestion()).toMatchObject({ text: expect.stringContaining("Which database?"), comments: [{ body: "Mongo\n\nthe cluster is there" }] });

    run("refused", "r2", 20, "no test");
    expect(await lastQuestion()).toMatchObject({ outcome: "refused", text: "no test" });
  });

  it("is the newest of a worker's, with the earlier ones read from the store", async () => {
    const anna = person("anna", "member");
    const earlier = (text: string, minutes: number, runId: string) => ({ ...answered(anna, "", text), text, askedAt: at(minutes), askedBy: { kind: "worker", runId } });
    rows.Task[0].earlierQuestions = [earlier("first", -60, "r0"), earlier("second", -30, "r1")];
    rows.Task[0].question = { ...answered(anna), askedBy: { kind: "session", runId: "" } };
    selected.length = 0;

    expect(await lastQuestion()).toMatchObject({ comments: [{ body: "second" }] });
    expect(selected.some((fields) => /\bquestion\b.*\bearlierQuestions\b/.test(fields))).toBe(true);

    rows.Task[0].question = { ...earlier("newest", 0, "r2") };
    expect(await lastQuestion()).toMatchObject({ comments: [{ body: "newest" }] });
  });

  it.each([
    ["whose account was deactivated", () => person("anna", "member", { deactivatedAt: at(6) })],
    ["who may no longer edit the task", () => person("vera", "viewer")],
    ["whose account is gone", () => new Types.ObjectId()],
  ])("counts as a comment of theirs does, so not one by somebody %s", async (_who, writer) => {
    const by = writer();
    rows.Task[0].question = answered(by);
    run("blocked", "r1", -1);
    comment(by, "and a comment", { createdAt: at(7) });
    expect(await lastQuestion()).toMatchObject({ outcome: "blocked", text: expect.stringContaining("Which database?"), comments: [], answerNoLongerCounts: true });

    run("refused", "r2", 20);
    expect(await answeredBeforeOf(db, { projectId: PROJECT, taskId: TASK }, await stops())).toEqual([]);
  });
});

describe("a refused change that a person accepted", () => {
  const refused = () => rows.AgentRun.push({ task: TASK, outcome: "refused", detail: "touches CI", worker: new Types.ObjectId(), finishedAt: at(0), createdAt: at(0) });

  it("is settled once the machine delivered it, though no run says so", async () => {
    refused();
    rows.Task[0].decision = { state: "delivered", decidedAt: at(5) };

    expect(await lastQuestion()).toBeNull();
  });

  it.each([
    ["it waits for the machine", { state: "accepted", decidedAt: at(5) }],
    ["the delivery was of an earlier change", { state: "delivered", decidedAt: at(-5) }],
  ])("still counts while %s", async (_, decision) => {
    refused();
    rows.Task[0].decision = decision;

    expect(await lastQuestion()).toMatchObject({ outcome: "refused", text: "touches CI" });
  });
});

describe("a plan an agent stopped with (BP-1276)", () => {
  const planned = (over: Row = {}) => ({ kind: "plan", text: "1. Add a table", askedBy: { kind: "worker", runId: "r1" }, state: "open", askedAt: at(0), ...over });

  it("is never told to the next run as a question, answered or not", async () => {
    const anna = person("anna", "member");
    rows.Task[0].question = planned();
    rows.AgentRun.push({ task: TASK, outcome: "blocked", detail: "stopped with a plan", runId: "r1", worker: new Types.ObjectId(), finishedAt: at(0), createdAt: at(0) });
    expect(await lastQuestion()).toBeNull();

    rows.Task[0].question = planned({ state: "answered", answer: { verdict: "approved", option: "", text: "remarks", by: anna, at: at(5) } });
    expect(await lastQuestion()).toBeNull();
  });

  it("is what last stopped the task, so the pictures in the comments on it come first", async () => {
    const anna = person("anna", "member");
    const stop = { outcome: "blocked", askedAt: at(0) };
    rows.Task[0].question = planned();
    expect(await lastStop()).toMatchObject(stop);

    rows.Task[0].question = planned({ state: "answered", answer: { verdict: "approved", option: "", text: "remarks", by: anna, at: at(5) } });
    expect(await lastStop()).toMatchObject(stop);
  });

  it("leaves what people wrote beside it, without the plan or the remarks, which travel on their own", async () => {
    const anna = person("anna", "member");
    rows.Task[0].question = planned({ state: "answered", answer: { verdict: "approved", option: "", text: "remarks", by: anna, at: at(5) } });
    comment(anna, "mind the index", { createdAt: at(2) });

    const last = await lastQuestion();
    expect(last?.comments.map((c) => c.body)).toEqual(["mind the index"]);
    expect(last?.isPlan).toBe(true);
    expect(JSON.stringify(last)).not.toMatch(/Add a table|remarks/);
  });
});

describe("what people answered before the newest stop (BP-1314)", () => {
  const record = (runId: string, minutes: number, text: string, over: Row = {}) => ({
    kind: "question", text, reason: "", options: [], recommended: "", askedBy: { kind: "worker", runId }, state: "answered", askedAt: at(minutes), ...over,
  });
  const run = (outcome: string, runId: string, minutes: number, detail = outcome) =>
    rows.AgentRun.push({ task: TASK, outcome, detail, runId, worker: new Types.ObjectId(), finishedAt: at(minutes), createdAt: at(minutes) });
  const before = async () => answeredBeforeOf(db, { projectId: PROJECT, taskId: TASK }, await stops());
  const told = async () => (await before()).map(({ text, comments }) => [text, ...comments.map(({ body }) => body)]);
  let anna: Types.ObjectId;
  const said = (text: string, minutes: number, over: Row = {}) => ({ answer: { option: "", text, by: anna, at: at(minutes), ...over } });

  beforeEach(() => {
    anna = person("anna", "member");
  });

  it("is each answered question, oldest first, and leaves the newest stop as it was", async () => {
    rows.Task[0].earlierQuestions = [record("r1", 0, "Which database?", said("Postgres", 5))];
    rows.Task[0].question = record("r2", 10, "Which currency?", said("Euro", 15));
    run("blocked", "r1", 1);
    run("blocked", "r2", 11);
    expect(await told()).toEqual([["Which database?", "Postgres"]]);

    run("refused", "r3", 20, "a test fails");
    expect(await before()).toEqual([
      { outcome: "blocked", text: "Which database?", askedAt: at(0), comments: [{ author: "anna Name", username: "anna", body: "Postgres", createdAt: at(5) }], olderLeftOut: false },
      { outcome: "blocked", text: "Which currency?", askedAt: at(10), comments: [{ author: "anna Name", username: "anna", body: "Euro", createdAt: at(15) }], olderLeftOut: false },
    ]);
    expect(await lastQuestion()).toMatchObject({ outcome: "refused", text: "a test fails", comments: [] });
  });

  it("gives each comment to the stop it was written after, once, and nothing to one nobody answered", async () => {
    run("blocked", "r1", 0, "Which database?");
    run("refused", "r2", 10, "no test");
    run("blocked", "r3", 20, "Which currency?");
    run("refused", "r4", 30, "too large");
    comment(anna, "Postgres", { createdAt: at(4) });
    comment(anna, "a test is not needed", { createdAt: at(12) });
    comment(anna, "split it", { createdAt: at(33) });
    comment(person("vera", "viewer"), "Mongo", { createdAt: at(5) });
    comment(anna, "over the API", { createdAt: at(6), source: "rest" });

    expect(await told()).toEqual([["Which database?", "Postgres"], ["no test", "a test is not needed"]]);
    expect((await lastQuestion())?.comments.map(({ body }) => body)).toEqual(["split it"]);
  });

  it("is not a question a new run closed before anybody answered it", async () => {
    rows.Task[0].question = record("r1", 0, "Which database?", { state: "closed" });
    run("blocked", "r1", 1, "Which database?");
    run("refused", "r2", 10);
    expect(await before()).toEqual([]);

    comment(anna, "Postgres", { createdAt: at(5) });
    expect(await told()).toEqual([["Which database?", "Postgres"]]);

    rows.Comment.length = 0;
    expect(await before()).toEqual([]);
  });

  it.each([
    ["a later run delivered", () => run("delivered", "r3", 12)],
    ["a later run merged", () => run("merged", "r3", 12)],
    ["the machine delivered a refused change a person accepted", () => void (rows.Task[0].decision = { state: "delivered", decidedAt: at(9), deliveredAt: at(12) })],
    ["it was delivered before that time was kept", () => void (rows.Task[0].decision = { state: "delivered", decidedAt: at(12) })],
    ["the machine delivered one, and a later refusal was put to a person", () => void (rows.Task[0].decision = { state: "pending", decidedAt: null, deliveredAt: at(12) })],
    ["the task reached a done column", () => void rows.ActivityLog.push({ task: TASK, action: "status_changed", newValue: "done", createdAt: at(12) })],
  ])("is settled once %s", async (_what, settle) => {
    rows.Project[0].columns = [{ id: "done", role: "done" }, { id: "todo", role: "approved" }];
    rows.Task[0].earlierQuestions = [record("r1", 0, "Which database?", said("Postgres", 5))];
    run("blocked", "r1", 1);
    run("refused", "r2", 10, "no test");
    comment(anna, "add one", { createdAt: at(11) });
    run("refused", "r4", 30);
    expect(await told()).toEqual([["Which database?", "Postgres"], ["no test", "add one"]]);

    settle();
    expect(await before()).toEqual([]);
    expect(answersSince(await stops())! >= at(12)).toBe(true);
    expect(await lastStop()).toMatchObject({ outcome: "refused" });
  });

  it("goes once the task was done after the newest stop too, which itself stays as it was", async () => {
    rows.Project[0].columns = [{ id: "done", role: "done" }];
    rows.Task[0].question = record("r1", 0, "Which database?", said("Postgres", 5));
    run("refused", "r2", 10, "no test");
    rows.ActivityLog.push({ task: TASK, action: "status_changed", newValue: "done", createdAt: at(20) });

    expect(await before()).toEqual([]);
    expect(await lastQuestion()).toMatchObject({ outcome: "refused", text: "no test" });
  });

  it("keeps what was written once the task was done, by which it was opened again, and only that", async () => {
    rows.Project[0].columns = [{ id: "done", role: "done" }];
    rows.Task[0].earlierQuestions = [record("r1", 0, "Which database?", said("Postgres", 5))];
    run("blocked", "r1", 1);
    run("refused", "r2", 10, "no test");
    comment(anna, "that test is flaky", { createdAt: at(11) });
    rows.ActivityLog.push({ task: TASK, action: "status_changed", newValue: "done", createdAt: at(12) });
    comment(anna, "Do the invoices too", { createdAt: at(13) });
    expect((await lastQuestion())?.comments.map(({ body }) => body)).toEqual(["that test is flaky", "Do the invoices too"]);
    expect(answersSince(await stops())).toEqual(at(10));

    run("refused", "r3", 20, "a test fails");
    expect(await told()).toEqual([["no test", "Do the invoices too"]]);
    expect(answersSince(await stops())).toEqual(at(12));
    run("refused", "r4", 30, "too large");
    expect(await told()).toEqual([["no test", "Do the invoices too"]]);
  });

  it("is not settled by a move that finished nothing", async () => {
    rows.Project[0].columns = [{ id: "done", role: "done" }, { id: "todo", role: "approved" }];
    rows.Task[0].question = record("r1", 0, "Which database?", said("Postgres", 5));
    run("refused", "r2", 10);
    rows.ActivityLog.push({ task: TASK, action: "status_changed", newValue: "todo", createdAt: at(12) });
    rows.ActivityLog.push({ task: TASK, action: "status_changed", newValue: "done", createdAt: at(-1) });

    expect(await told()).toEqual([["Which database?", "Postgres"]]);
  });

  it("takes its place by when it was asked where the asking run's own record never arrived", async () => {
    rows.Task[0].earlierQuestions = [record("lost-1", -10, "Before the delivery?", said("Yes", -8)), record("lost-2", 5, "Which database?", said("Postgres", 6))];
    run("delivered", "r1", 0);
    run("refused", "r3", 20);

    expect(await told()).toEqual([["Which database?", "Postgres"]]);
  });

  it("follows the order the records arrived in, which is the machine's, and not its clock", async () => {
    rows.Task[0].question = record("r2", 10, "Which database?", said("Postgres", 15));
    rows.AgentRun.push({ task: TASK, outcome: "delivered", detail: "", runId: "r1", worker: new Types.ObjectId(), finishedAt: at(-90), createdAt: at(11) });
    run("blocked", "r2", 12);
    run("refused", "r3", 20);

    expect(await told()).toEqual([["Which database?", "Postgres"]]);
  });

  it("places a run by when it ended, and by when its record arrived only where that is not known", async () => {
    const ended = (outcome: string, runId: string, endedAt: number, arrived: number) =>
      rows.AgentRun.push({ task: TASK, outcome, detail: runId, runId, worker: new Types.ObjectId(), endedAt: at(endedAt), createdAt: at(arrived) });
    ended("delivered", "r1", 0, 1);
    ended("refused", "r2", 10, 40);
    run("refused", "r3", 20);
    ended("refused", "r4", 30, 31);
    for (const minutes of [12, 22, 35]) comment(anna, `${minutes}`, { createdAt: at(minutes) });

    expect(await told()).toEqual([["r2", "12"], ["refused", "22"]]);
    expect(await lastQuestion()).toMatchObject({ text: "r4", askedAt: at(30), comments: [{ body: "35" }] });
  });

  it("takes a refusal recorded late for no later than the question that followed it", async () => {
    rows.Task[0].question = record("r2", 10, "Which database?", said("Postgres", 15));
    run("refused", "r1", 13, "no test");
    run("blocked", "r2", 14);
    run("refused", "r3", 20);
    comment(anna, "on the cluster", { createdAt: at(12) });

    expect(await told()).toEqual([["Which database?", "on the cluster", "Postgres"]]);
    expect(answersSince(await stops())).toEqual(at(10));
  });

  it("says so, on the oldest it gives, when there were more comments than it reads", async () => {
    run("blocked", "r1", 0, "Which database?");
    run("blocked", "r2", 100, "Which currency?");
    run("refused", "r3", 200);
    for (let n = 1; n <= EDITOR_COMMENTS_LIMIT + 1; n++) comment(anna, `${n}`, { createdAt: at(n) });
    expect(await before()).toMatchObject([{ text: "Which database?", olderLeftOut: true }]);

    comment(anna, "Euro", { createdAt: at(110) });
    expect((await before()).map(({ text, olderLeftOut }) => [text, olderLeftOut])).toEqual([["Which database?", true], ["Which currency?", false]]);
    expect(await lastQuestion()).toMatchObject({ olderLeftOut: false });
  });

  it("starts at the oldest stop since a delivery, which is where a picture counts as an answer from", async () => {
    expect(answersSince(await stops())).toBeNull();
    run("delivered", "r0", -5);
    run("blocked", "r1", 0);
    run("refused", "r2", 10);

    expect(answersSince(await stops())).toEqual(at(0));
  });

  describe("with plans among the stops", () => {
    const plan = (runId: string, minutes: number, over: Row = {}) => record(runId, minutes, "1. Add a table", { kind: "plan", ...over });
    const judged = (verdict: "approved" | "rejected", text: string, minutes: number) => said(text, minutes, { verdict });

    it("keeps a question asked while an approved plan was carried out, then the refusal as the newest stop", async () => {
      rows.Task[0].earlierQuestions = [plan("r1", 0, judged("approved", "Keep it small", 5))];
      rows.Task[0].question = record("r2", 10, "Which database?", said("Postgres", 15));
      run("blocked", "r1", 1);
      run("blocked", "r2", 11);
      run("refused", "r3", 20, "a test fails");

      expect(await told()).toEqual([["Which database?", "Postgres"]]);
      expect(await lastQuestion()).toMatchObject({ outcome: "refused", text: "a test fails" });

      comment(anna, "Mind the index", { createdAt: at(4) });
      const [besideThePlan, question] = await before();
      expect(besideThePlan).toMatchObject({ isPlan: true, comments: [{ body: "Mind the index" }] });
      expect(question).toMatchObject({ text: "Which database?" });
      expect(question).not.toHaveProperty("isPlan");
      expect(JSON.stringify(await before())).not.toMatch(/Add a table|Keep it small|verdict/);
    });

    it.each<[string, () => Types.ObjectId, string]>([
      ["was deactivated", () => person("ben", "member", { deactivatedAt: at(6) }), "ben"],
      ["may no longer edit the task", () => person("vera", "viewer"), "vera"],
      ["is gone", () => new Types.ObjectId(), "deleted-account"],
    ])("keeps what was said with a verdict as long as the verdict, also when its writer's account %s, and no later comment of theirs", async (_what, writer, username) => {
      const by = writer();
      const verdict = (given: "approved" | "rejected", text: string, minutes: number) => said(text, minutes, { verdict: given, by });
      comment(by, "and a comment", { createdAt: at(7) });
      const claimed = () => claimedPlanOf(db, PROJECT, { _id: TASK, title: "", description: "", checklist: [] } as never);

      rows.Task[0].question = plan("r1", 0, verdict("approved", "Only if the old column stays", 5));
      const { approved, previous } = await claimed();
      expect(approved ?? previous).toMatchObject({ remarks: "Only if the old column stays", username });

      rows.Task[0].question = plan("r1", 0, verdict("rejected", "We use files", 5));
      expect((await claimed()).previous).toMatchObject({ why: "rejected", remarks: "We use files", username });

      rows.Task[0].earlierQuestions = [rows.Task[0].question];
      rows.Task[0].question = plan("r2", 10);
      expect(await told()).toEqual([[expect.stringContaining("wrote a plan"), expect.stringMatching(/We use files$/)]]);
      expect(await before()).toMatchObject([{ comments: [{ username }] }]);
    });

    it("keeps the answer to a question a plan followed", async () => {
      rows.Task[0].earlierQuestions = [record("r1", 0, "Which database?", said("Postgres", 5))];
      rows.Task[0].question = plan("r2", 10, judged("approved", "", 15));

      expect(await lastQuestion()).toBeNull();
      expect(await told()).toEqual([["Which database?", "Postgres"]]);
    });

    it("keeps why an earlier plan was rejected until a later one is approved, and leaves the newest to travel on its own", async () => {
      rows.Task[0].earlierQuestions = [plan("r1", 0, judged("rejected", "We use files", 5))];
      rows.Task[0].question = plan("r2", 10, judged("rejected", "Still too large", 15));
      expect(await told()).toEqual([[expect.stringContaining("wrote a plan"), "I rejected the plan an agent wrote for this task:\n\nWe use files"]]);

      rows.Task[0].question = plan("r2", 10, judged("approved", "Fine", 15));
      expect(await before()).toEqual([]);

      rows.Task[0].earlierQuestions = [plan("r1", 0, judged("approved", "Keep it small", 5))];
      rows.Task[0].question = plan("r2", 10, { state: "open" });
      expect(await told()).toEqual([[expect.any(String), expect.stringMatching(/an earlier plan for this task, which no longer counts:\n\nKeep it small$/)]]);
    });
  });
});
