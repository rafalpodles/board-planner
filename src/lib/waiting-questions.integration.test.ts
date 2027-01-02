import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import mongoose, { Types } from "mongoose";

// Real routes, credentials and database. The unit job has no mongod:
// MONGODB_INTEGRATION_URI=mongodb://127.0.0.1:27017/db_integration npx vitest run src/lib/waiting-questions.integration.test.ts
const uri = process.env.MONGODB_INTEGRATION_URI?.replace(/\/([^/?]*)(\?|$)/, "/waiting_questions_integration$2");
if (uri) process.env.MONGODB_URI = uri;

vi.mock("@/lib/webhooks", () => ({ dispatchWebhooks: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ dispatchNotifications: vi.fn() }));

const COLUMNS = [
  ["todo", "To Do", "approved"],
  ["doing", "Doing", "active"],
  ["in_review", "In Review", "review"],
  ["done", "Done", "done"],
].map(([id, label, role], order) => ({ id, label, role, order, color: "#123456", triggersPmReview: false }));
const BASIS = "a".repeat(64);
const WORKER_WAITING = "../../worker/src/waiting";

type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

describe.skipIf(!uri)("what waits for the owner of a machine, through its real heartbeat on a real mongod (BP-1271)", () => {
  const routes = {} as Record<"heartbeat" | "ask" | "answer" | "status" | "task", Record<string, Handler>>;
  const laptop: Record<string, string> = {};
  const desktop: Record<string, string> = {};
  const anna: Record<string, string> = {};
  let db: import("./db-scope").ScopedDb;
  let annasId: Types.ObjectId;
  let projectId: string;
  let boards = 0;

  beforeAll(async () => {
    const { connectDB } = await import("./db");
    await connectDB();
    await mongoose.connection.db!.dropDatabase();
    db = (await import("./db-scope")).scopedToDefaultOrganisation();
    Object.assign(routes, {
      heartbeat: await import("@/app/api/workers/[workerId]/heartbeat/route"),
      ask: await import("@/app/api/workers/[workerId]/questions/route"),
      answer: await import("@/app/api/projects/[projectId]/tasks/[taskId]/answer/route"),
      status: await import("@/app/api/projects/[projectId]/tasks/[taskId]/status/route"),
      task: await import("@/app/api/projects/[projectId]/tasks/[taskId]/route"),
    });

    const { createSession } = await import("./session");
    const password = await bcrypt.hash("not used here", 4);
    const person = await db.User.create({ username: "anna", password, fullName: "Anna Nowak", email: "", role: "member" });
    annasId = person._id as Types.ObjectId;
    const { token } = await createSession({ userId: annasId, organisation: db.organisation as never });
    Object.assign(anna, { cookie: `__Host-bp_session=${token}`, "sec-fetch-site": "same-origin" });
    for (const [machine, name] of [[laptop, "laptop"], [desktop, "desktop"]] as const) {
      const identity = await db.User.create({ username: `machine-${name}`, password, fullName: name, email: "", role: "member", kind: "machine" });
      const row = await db.Worker.create({
        name, protocolVersion: 1, credentialHash: await bcrypt.hash("secret", 4), owner: annasId, identity: identity._id, repos: [], lastSeenAt: new Date(),
      });
      Object.assign(machine, { authorization: "Bearer secret", "x-worker-id": String(row._id), "x-cp-protocol": "1" });
    }
  }, 60_000);

  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await db.Task.deleteMany({});
    projectId = String(
      (await db.Project.create({ key: `K${++boards}`, name: "Board", owner: annasId, createdBy: annasId, columns: COLUMNS, categories: [{ name: "feature", color: "#111111" }], taskCounter: 9 } as never))._id
    );
    await grant("member");
  });

  const grant = (relation: string) =>
    db.Grant.findOneAndUpdate({ subject: annasId, objectType: "project", object: projectId }, { $set: { relation } }, { upsert: true });

  async function call(handler: Handler, headers: Record<string, string>, body?: unknown, taskId = "") {
    const answer = await handler(
      new Request("https://board.example/api", { method: body ? "POST" : "GET", headers: { "content-type": "application/json", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) }),
      { params: Promise.resolve({ projectId, taskId, workerId: headers["x-worker-id"] ?? "" }) }
    );
    const text = await answer.text();
    expect(answer.status, text).toBeLessThan(300);
    return JSON.parse(text);
  }

  const waiting = async (machine = laptop) => (await call(routes.heartbeat.POST, machine, { version: "1" })).waiting;
  const canAnswer = async (taskId: string) => (await call(routes.task.GET, anna, undefined, taskId)).question.canAnswer;

  async function asked(taskNumber: number, { machine = laptop, title = `Task ${taskNumber}`, asks = { kind: "question", question: "Which database?" } as Record<string, unknown> } = {}) {
    const runId = randomUUID();
    const task = await db.Task.create({
      project: projectId, taskNumber, title, description: "", status: "doing", category: "feature", createdBy: new Types.ObjectId(), assignee: annasId,
      execution: { attempts: 1, runId, workerId: machine["x-worker-id"], lastRunId: runId, startedAt: new Date() },
    } as never);
    await call(routes.ask.POST, machine, { taskId: String(task._id), runId, ...asks });
    return String(task._id);
  }

  it("names the key and the title until it is answered, and nothing else", async () => {
    const taskId = await asked(1);
    const named = [{ key: `K${boards}-1`, title: "Task 1" }];
    expect(await waiting()).toEqual(named);
    expect((await import(WORKER_WAITING)).parseWaiting(await waiting())).toEqual(named);

    const held = await db.Task.findById(taskId).select("+question").lean();
    await call(routes.answer.POST, anna, { question: String(held!.question!._id), text: "Postgres" }, taskId);
    expect(await waiting()).toEqual([]);
  });

  it("names a plan that waits for an OK the same way", async () => {
    await asked(2, { asks: { kind: "plan", question: "1. Add a table", basis: BASIS } });
    expect(await waiting()).toEqual([{ key: `K${boards}-2`, title: "Task 2" }]);
  });

  it("tells each machine only what its own runs asked, the longest waiting first", async () => {
    await asked(3);
    await asked(4, { machine: desktop });
    await asked(5);
    expect(await waiting()).toEqual([{ key: `K${boards}-3`, title: "Task 3" }, { key: `K${boards}-5`, title: "Task 5" }]);
    expect(await waiting(desktop)).toEqual([{ key: `K${boards}-4`, title: "Task 4" }]);
  });

  it("leaves out what a person's own session asked over MCP, which its owner may answer and no machine ran (BP-1270)", async () => {
    const { askPerson } = await import("./session-questions");
    const session = { kind: "connection" as const, user: String(annasId), credential: "c", session: "s", client: "Editor", overMcp: true };
    const task = await db.Task.create({
      project: projectId, taskNumber: 8, title: "Task 8", description: "", status: "doing", category: "feature", createdBy: annasId, assignee: annasId,
      hold: { user: annasId, client: "Editor", credentialHash: "c", sessionHash: "s", takenAt: new Date(), renewedAt: new Date(), from: { status: "todo", assignee: annasId } },
    } as never);
    const taskId = String(task._id);
    expect(await askPerson(db, { projectId, taskId }, session, { text: "Which database?", reason: "", options: [], recommended: "" })).toMatchObject({ ok: true });
    expect(await canAnswer(taskId)).toBe(true);

    await asked(9);
    expect(await waiting()).toEqual([{ key: `K${boards}-9`, title: "Task 9" }]);
  });

  it.each(["viewer", "commenter"])("names nothing to an owner who is a %s, as the task's own page offers no answer", async (relation) => {
    const taskId = await asked(6);
    expect(await canAnswer(taskId)).toBe(true);
    await grant(relation);
    expect(await canAnswer(taskId)).toBe(false);
    expect(await waiting()).toEqual([]);
  });

  it.each([["edit", "move"], ["move", "edit"]])("names nothing to an owner whose role may %s the task and not %s it", async (may) => {
    const role = await db.Role.create({ name: `Only ${may}`, nameKey: `only ${may}`, basedOn: "viewer", permissions: ["project.read", `task.${may}`] } as never);
    const taskId = await asked(7);
    await grant(String(role._id));
    expect(await canAnswer(taskId)).toBe(false);
    expect(await waiting()).toEqual([]);
  });

  it("drops one that was moved, archived or taken up again, as the task's own page does", async () => {
    const changes = [{ status: "done" }, { archivedAt: new Date() }, { "execution.runId": "run-2" }, { "execution.lastRunId": "run-2" }];
    for (const [at, change] of changes.entries()) {
      const taskId = await asked(10 + at);
      expect(await waiting()).toHaveLength(1);
      await db.Task.updateOne({ _id: taskId }, { $set: change });
      expect(await canAnswer(taskId)).toBe(false);
      expect(await waiting()).toEqual([]);
    }
  });

  it("names nothing once the machine has no owner", async () => {
    await asked(20);
    const _id = laptop["x-worker-id"];
    await db.Worker.updateOne({ _id }, { $set: { owner: null } });
    expect(await waiting()).toEqual([]);
    await db.Worker.updateOne({ _id }, { $set: { owner: annasId } });
  });

  it("sends the title as plain text of a bounded length, and a bounded list", async () => {
    const taskId = await asked(30);
    await db.Task.updateOne({ _id: taskId }, { $set: { title: `\u001b[31mRed\u202e\n${"x".repeat(900)}` } });
    const [{ title }] = await waiting();
    expect(title).toMatch(/^\[31mRedx+$/);
    expect(title).toHaveLength(200);

    for (let at = 31; at < 55; at++) await asked(at);
    expect(await waiting()).toHaveLength(20);
  });

  it("reads the questions of its own machine by an index of its own, and leaves the review queue on its own", async () => {
    const { Task } = await import("@/models/task");
    await Task.createIndexes();
    await asked(60);
    await asked(61, { machine: desktop });
    const theirs = (await db.Task.findOne({ taskNumber: 61 }).select("+question").lean())!;
    await Task.collection.insertMany(Array.from({ length: 200 }, (_, at) => ({ ...theirs, _id: new Types.ObjectId(), taskNumber: 100 + at })));

    const filters: Record<string, unknown>[] = [];
    mongoose.set("debug", (collection: string, method: string, filter: Record<string, unknown>) => void (collection === "tasks" && method === "find" && filters.push(filter)));
    try {
      expect(await waiting()).toHaveLength(1);
      const { reviewQueue } = await import("./review-queue");
      await reviewQueue(db, (await db.User.findById(annasId))!);
    } finally {
      mongoose.set("debug", false);
    }
    const planOf = async (filter: Record<string, unknown>) =>
      (await Task.collection.find(filter).explain("executionStats")) as { executionStats: { totalDocsExamined: number }; queryPlanner: { winningPlan: unknown } };
    const own = await planOf(filters.find((filter) => "question.askedBy.workerId" in filter)!);
    expect(JSON.stringify(own.queryPlanner.winningPlan)).toContain('"organisation_1_question.askedBy.workerId_1"');
    expect(own.executionStats.totalDocsExamined).toBe(1);
    const everyones = JSON.stringify((await planOf(filters.find((filter) => "$or" in filter)!)).queryPlanner.winningPlan);
    expect(everyones).toContain('"organisation_1_question.state_1"');
    expect(everyones).not.toContain("question.askedBy.workerId_1");
  });
});
