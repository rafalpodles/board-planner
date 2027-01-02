import { beforeEach, describe, expect, it, vi } from "vitest";
import sift from "sift";
import { Types } from "mongoose";

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("./db", () => ({ connectDB: vi.fn() }));

const { EDITOR_COMMENTS_LIMIT, editorCommentsSince } = await import("./editor-comments");
const { lastQuestionOf, lastStopOf } = await import("./last-question");

type Row = Record<string, unknown>;
const ORGANISATION = new Types.ObjectId("000000000000000000000001");
const PROJECT = "69a52e3b399b27d3cbb2c5a5";
const TASK = "69a52e3b399b27d3cbb2c5b7";
const ASKED = new Date("2027-01-01T10:00:00Z");
const at = (minutes: number) => new Date(ASKED.getTime() + minutes * 60_000);

const rows: Record<"Task" | "Project" | "Comment" | "User" | "Grant" | "Role" | "AgentRun", Row[]> = {
  Task: [],
  Project: [],
  Comment: [],
  User: [],
  Grant: [],
  Role: [],
  AgentRun: [],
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
    rows.AgentRun.push({ task: TASK, outcome, detail, worker, finishedAt: at(minutes) });

  it("is null when no run stopped for a person", async () => {
    run("released", 0);
    run("delivered", 1);

    expect(await lastQuestionOf(db, PROJECT, TASK)).toBeNull();
  });

  it("is the newest blocked or refused run, with what was answered since", async () => {
    run("refused", -20, "an older refusal");
    run("blocked", 0, "Which database?");
    const anna = person("anna", "member");
    comment(anna, "about the refusal", { createdAt: at(-5) });
    comment(anna, "Postgres");

    expect(await lastQuestionOf(db, PROJECT, TASK)).toMatchObject({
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

    expect(await lastQuestionOf(db, PROJECT, TASK)).toBeNull();

    run("blocked", 10, "Which database?");
    expect(await lastQuestionOf(db, PROJECT, TASK)).toMatchObject({ outcome: "blocked", text: "Which database?", comments: [] });
  });

  it.each(["blocked", "refused", "delivered"])("is not replaced by a %s record a person posted", async (outcome) => {
    run("blocked", 0, "Which database?");
    comment(person("anna", "member"), "Postgres", { createdAt: at(2) });
    run(outcome, 5, "forged", null);

    expect(await lastQuestionOf(db, PROJECT, TASK)).toMatchObject({ text: "Which database?", comments: [{ body: "Postgres" }] });
  });

  it.each(["released", "machineFault", "requeued", "failed"])("is not lost to a run that ended %s in between", async (outcome) => {
    run("blocked", 0, "Which database?");
    comment(person("anna", "member"), "Postgres", { createdAt: at(2) });
    run(outcome, 5);
    run(outcome, 6);

    expect(await lastQuestionOf(db, PROJECT, TASK)).toMatchObject({ text: "Which database?", comments: [{ body: "Postgres" }] });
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

    expect(await lastQuestionOf(db, PROJECT, TASK)).toEqual({
      outcome: "blocked",
      text: "Which database?\n\nWhy it matters: It decides the schema\n\nOptions:\n1. Postgres (recommended)\n2. Mongo",
      askedAt: at(0),
      comments: [{ author: "anna Name", username: "anna", body: "Mongo\n\nthe cluster is there", createdAt: at(5) }],
      olderLeftOut: false,
    });
  });

  it("counts from when it was asked, not from when the run ended, so a comment beside the answer is one too", async () => {
    rows.Task[0].question = answered(person("anna", "member"));
    run("blocked", "r1", 3, "Which database?");

    expect(await lastStopOf(db, PROJECT, TASK)).toMatchObject({ outcome: "blocked", askedAt: at(0) });
  });

  it("stands among the comments in the order they were written", async () => {
    const anna = person("anna", "member");
    rows.Task[0].question = answered(anna, "Postgres", "");
    run("blocked", "r1", -1);
    comment(anna, "before", { createdAt: at(2) });
    comment(anna, "after", { createdAt: at(8) });

    expect((await lastQuestionOf(db, PROJECT, TASK))?.comments.map((c) => c.body)).toEqual(["before", "Postgres", "after"]);
  });

  it("is still there when the asking run's own record never arrived", async () => {
    rows.Task[0].question = answered(person("anna", "member"));
    expect(await lastQuestionOf(db, PROJECT, TASK)).toMatchObject({ comments: [{ username: "anna" }] });

    run("refused", "r0", -60, "an older refusal");
    expect(await lastQuestionOf(db, PROJECT, TASK)).toMatchObject({ outcome: "blocked", comments: [{ username: "anna" }] });
  });

  it("gives way to what stopped a later run, and to a delivery", async () => {
    rows.Task[0].question = answered(person("anna", "member"));
    run("blocked", "r1", -1);
    run("refused", "r2", 20, "no test");
    expect(await lastQuestionOf(db, PROJECT, TASK)).toMatchObject({ outcome: "refused", text: "no test", comments: [] });

    run("delivered", "r3", 30);
    expect(await lastQuestionOf(db, PROJECT, TASK)).toBeNull();
  });

  it("is what the run recorded while nobody has answered it there", async () => {
    rows.Task[0].question = asked({ state: "closed" });
    run("blocked", "r1", -1, "as the run recorded it");
    comment(person("anna", "member"), "in a comment", { createdAt: at(2) });

    expect(await lastQuestionOf(db, PROJECT, TASK)).toMatchObject({ text: "as the run recorded it", comments: [{ body: "in a comment" }] });
  });

  it("is a worker's only: what a person's own session asked since does not stand in for it, nor hide it", async () => {
    const anna = person("anna", "member");
    const bySession = { ...answered(anna, "", "for the session"), askedBy: { kind: "session", runId: "" }, askedAt: at(30) };
    rows.Task[0].question = bySession;
    expect(await lastQuestionOf(db, PROJECT, TASK)).toBeNull();

    rows.Task[0].earlierQuestions = [answered(anna)];
    run("blocked", "r1", -1);
    expect(await lastQuestionOf(db, PROJECT, TASK)).toMatchObject({ text: expect.stringContaining("Which database?"), comments: [{ body: "Mongo\n\nthe cluster is there" }] });

    run("refused", "r2", 20, "no test");
    expect(await lastQuestionOf(db, PROJECT, TASK)).toMatchObject({ outcome: "refused", text: "no test" });
  });

  it("is the newest of a worker's, with the earlier ones read from the store", async () => {
    const anna = person("anna", "member");
    const earlier = (text: string, minutes: number, runId: string) => ({ ...answered(anna, "", text), text, askedAt: at(minutes), askedBy: { kind: "worker", runId } });
    rows.Task[0].earlierQuestions = [earlier("first", -60, "r0"), earlier("second", -30, "r1")];
    rows.Task[0].question = { ...answered(anna), askedBy: { kind: "session", runId: "" } };
    selected.length = 0;

    expect(await lastQuestionOf(db, PROJECT, TASK)).toMatchObject({ comments: [{ body: "second" }] });
    expect(selected.some((fields) => /\bquestion\b.*\bearlierQuestions\b/.test(fields))).toBe(true);

    rows.Task[0].question = { ...earlier("newest", 0, "r2") };
    expect(await lastQuestionOf(db, PROJECT, TASK)).toMatchObject({ comments: [{ body: "newest" }] });
  });

  it("keeps an answer whose writer's account is gone", async () => {
    rows.Task[0].question = answered(new Types.ObjectId());
    run("blocked", "r1", -1);

    expect((await lastQuestionOf(db, PROJECT, TASK))?.comments).toMatchObject([{ username: "deleted-account" }]);
  });
});

describe("a refused change that a person accepted", () => {
  const refused = () => rows.AgentRun.push({ task: TASK, outcome: "refused", detail: "touches CI", worker: new Types.ObjectId(), finishedAt: at(0), createdAt: at(0) });

  it("is settled once the machine delivered it, though no run says so", async () => {
    refused();
    rows.Task[0].decision = { state: "delivered", decidedAt: at(5) };

    expect(await lastQuestionOf(db, PROJECT, TASK)).toBeNull();
  });

  it.each([
    ["it waits for the machine", { state: "accepted", decidedAt: at(5) }],
    ["the delivery was of an earlier change", { state: "delivered", decidedAt: at(-5) }],
  ])("still counts while %s", async (_, decision) => {
    refused();
    rows.Task[0].decision = decision;

    expect(await lastQuestionOf(db, PROJECT, TASK)).toMatchObject({ outcome: "refused", text: "touches CI" });
  });
});
