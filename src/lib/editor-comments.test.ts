import { beforeEach, describe, expect, it, vi } from "vitest";
import sift from "sift";
import { Types } from "mongoose";

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("./db", () => ({ connectDB: vi.fn() }));

const { EDITOR_COMMENTS_LIMIT, editorCommentsSince } = await import("./editor-comments");
const { lastQuestionOf } = await import("./last-question");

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

function query(found: Row[], one: boolean) {
  const chain = {
    select: () => chain,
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
