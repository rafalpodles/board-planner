import crypto from "crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose, { Types } from "mongoose";
import { MongoClient } from "mongodb";

// Runs against a real mongod, which the unit job does not have:
// MONGODB_INTEGRATION_URI=mongodb://127.0.0.1:27017/db_integration npx vitest run src/lib/board-version.integration.test.ts
const uri = process.env.MONGODB_INTEGRATION_URI;

const chatCompletion = vi.hoisted(() => vi.fn());
vi.mock("@/lib/pm/openrouter", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/pm/openrouter")>()), chatCompletion }));

const WORKER = new Types.ObjectId().toHexString();
const ORIGIN = "http://127.0.0.1:3000";

describe.skipIf(!uri)("the board's version, on a real database (BP-1248)", () => {
  let db: import("./db-scope").ScopedDb;
  let elsewhere: MongoClient;
  let admin: { _id: Types.ObjectId };
  let token: string;
  let browser: Record<string, string>;
  let projectId: string;
  let taskId: string;

  type Handler = (request: Request, context: { params: Promise<never> }) => Promise<Response>;
  const routes: Record<string, Record<string, Handler>> = {};
  const project = async () => (await elsewhere.db().collection("projects").findOne({ _id: new Types.ObjectId(projectId) }))!;
  const version = async () => (await project()).boardVersion;

  async function call(method: string, path: string, body?: unknown, credential: Record<string, string> = { authorization: `Bearer ${token}` }): Promise<Response> {
    const [pattern] = Object.keys(routes).filter((route) => new RegExp(`^${route.replace(/:\w+/g, "[^/]+")}$`).test(path.split("?")[0])).sort((a, b) => a.split(":").length - b.split(":").length);
    const at = path.split("/");
    const params = Object.fromEntries(pattern.split("/").flatMap((part, i) => (part.startsWith(":") ? [[part.slice(1), at[i]]] : [])));
    const { query = "", ...given } = credential;
    const headers = { "content-type": "application/json", ...given };
    const request = new Request(`${ORIGIN}${path}${query}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return routes[pattern][method](request, { params: Promise.resolve(params as never) });
  }

  beforeAll(async () => {
    vi.stubEnv("MONGODB_URI", uri!);
    vi.stubEnv("ORGANISATION_DOMAIN", "");
    vi.stubEnv("PUBLIC_ORIGIN", ORIGIN);
    vi.stubEnv("OPENROUTER_API_KEY", "stand-in");
    vi.stubEnv("ENCRYPTION_KEY", "11".repeat(32));
    await (await import("./db")).connectDB();
    db = (await import("./db-scope")).scopedToDefaultOrganisation();
    elsewhere = await MongoClient.connect(uri!);
    routes["/api/projects"] = (await import("@/app/api/projects/route")) as never;
    routes["/api/projects/:projectId"] = (await import("@/app/api/projects/[projectId]/route")) as never;
    routes["/api/projects/:projectId/tasks"] = (await import("@/app/api/projects/[projectId]/tasks/route")) as never;
    routes["/api/projects/:projectId/tasks/:taskId"] = (await import("@/app/api/projects/[projectId]/tasks/[taskId]/route")) as never;
    routes["/api/projects/:projectId/tasks/:taskId/status"] = (await import("@/app/api/projects/[projectId]/tasks/[taskId]/status/route")) as never;
    routes["/api/projects/:projectId/tasks/:taskId/hold"] = (await import("@/app/api/projects/[projectId]/tasks/[taskId]/hold/route")) as never;
    routes["/api/projects/:projectId/tasks/:taskId/question"] = (await import("@/app/api/projects/[projectId]/tasks/[taskId]/question/route")) as never;
    routes["/api/projects/:projectId/tasks/:taskId/answer"] = (await import("@/app/api/projects/[projectId]/tasks/[taskId]/answer/route")) as never;
    routes["/api/projects/:projectId/import"] = (await import("@/app/api/projects/[projectId]/import/route")) as never;

    const name = `bv-${crypto.randomBytes(4).toString("hex")}`;
    admin = (await db.User.create({ username: name, fullName: "Admin", email: `${name}@example.com`, role: "admin", password: "not a hash" } as never)) as never;
    token = `cp_${crypto.randomBytes(20).toString("hex")}`;
    const bcrypt = (await import("bcryptjs")).default;
    await db.ApiToken.create({ user: admin._id, name: "test", tokenHash: await bcrypt.hash(token, 4), prefix: token.slice(0, 11) } as never);
    const { createSession, sessionCookieName } = await import("./session");
    browser = { cookie: `${sessionCookieName()}=${(await createSession({ userId: admin._id, organisation: db.organisation })).token}`, origin: ORIGIN, "sec-fetch-site": "same-origin" };
  }, 30_000);

  afterAll(async () => {
    await cleanUp();
    await db.ApiToken.deleteMany({ user: admin._id });
    await db.Session.deleteMany({ user: admin._id });
    await db.User.deleteOne({ _id: admin._id });
    await elsewhere.close();
    await mongoose.disconnect();
    vi.unstubAllEnvs();
  });

  async function cleanUp() {
    const mine = await db.Project.distinct("_id", { createdBy: admin._id });
    await db.Task.deleteMany({ project: { $in: mine } });
    await db.PmMessage.deleteMany({ project: { $in: mine } });
    await db.TrackerLink.deleteMany({ project: { $in: mine } });
    await db.TrackerSync.deleteMany({ project: { $in: mine } });
    await db.ActivityLog.deleteMany({ project: { $in: mine } });
    await db.Project.deleteMany({ _id: { $in: mine } });
  }

  beforeEach(async () => {
    await cleanUp();
    const key = `V${Date.now().toString(36).slice(-7).toUpperCase()}`;
    const board = await db.Project.create({ name: "Versions", key, createdBy: admin._id, taskCounter: 1, pm: { enabled: true } } as never);
    projectId = String(board._id);
    const task = await db.Task.create({ project: board._id, taskNumber: 1, title: "One", status: "todo", createdBy: admin._id } as never);
    taskId = String(task._id);
  });

  it("is missing until the first change, and then counts them, with the project's updatedAt left alone", async () => {
    const before = await project();
    expect(before).not.toHaveProperty("boardVersion");

    expect((await call("PUT", `/api/projects/${projectId}/tasks/${taskId}`, { title: "Uno" })).status).toBe(200);
    expect((await call("PATCH", `/api/projects/${projectId}/tasks/${taskId}/status`, { status: "in_progress" }, browser)).status).toBe(200);

    expect(await project()).toEqual({ ...before, boardVersion: 2 });
  });

  it("does not move for a read, or for a write that was refused or failed", async () => {
    expect((await call("GET", `/api/projects/${projectId}/tasks`)).status).toBe(200);
    expect((await call("PUT", `/api/projects/${projectId}/tasks/${taskId}`, { title: "" })).status).toBe(400);
    expect((await call("PUT", `/api/projects/${projectId}/tasks/${new Types.ObjectId()}`, { title: "x" })).status).toBe(404);
    expect((await call("PUT", `/api/projects/${projectId}/tasks/${taskId}`, { title: "x" }, { authorization: `Bearer cp_${"0".repeat(40)}` })).status).toBe(401);
    expect(await version()).toBeUndefined();
  });

  it("moves for a tool called over MCP, which goes through the same routes", async () => {
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => call(init.method!, new URL(url).pathname, init.body ? JSON.parse(String(init.body)) : undefined));
    try {
      const { PlannerClient } = await import("./mcp/planner-client");
      await new PlannerClient(ORIGIN, token).createTask(projectId, { title: "From an agent" });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(await version()).toBe(1);
  });

  it("moves for the PM's own tools", async () => {
    const key = (await project()).key;
    chatCompletion
      .mockResolvedValueOnce({
        type: "tool_calls",
        content: "",
        assistantMessage: { role: "assistant", content: "", tool_calls: [] },
        calls: [{ id: "c1", name: "update_task", args: { taskKey: `${key}-1`, title: "From the PM" } }],
      })
      .mockResolvedValue({ type: "text", assistantMessage: { role: "assistant", content: "done" }, content: "done" });
    const { runPmTurn } = await import("./pm/agent");
    const turn = await runPmTurn(db, { projectId, userMessage: "rename it", triggeredByUserId: String(admin._id), driver: null });
    expect(turn).toMatchObject({ ok: true });
    expect(await db.Task.findById(taskId).lean()).toMatchObject({ title: "From the PM" });
    expect(await version()).toBe(1);
  });

  it("moves once for a worker's new phase, however often it is repeated, and not for a run that is not there", async () => {
    await db.Task.updateOne({ _id: taskId }, { $set: { execution: { workerId: WORKER, runId: "r1", startedAt: new Date(), attempts: 1 } } });
    const { updatedAt } = (await db.Task.findById(taskId).lean())!;
    const { recordTaskPhase } = await import("./task-service");
    const report = (seq: number, phase: string, runId = "r1") => recordTaskPhase(db, { taskId, workerId: WORKER, runId, seq, phase });

    expect(await report(1, "agent")).toBe(true);
    for (let seq = 2; seq < 20; seq++) expect(await report(seq, "agent")).toBe(true);
    expect(await version()).toBe(1);
    expect(await report(20, "gates:build")).toBe(true);
    expect(await version()).toBe(2);
    expect(await report(19, "late")).toBe(false);
    expect(await report(21, "agent", "r0")).toBe(false);
    expect(await version()).toBe(2);
    expect((await db.Task.findById(taskId).lean())!.execution).toMatchObject({ phase: "gates:build", phaseSeq: 20 });
    expect((await db.Task.findById(taskId).lean())!.updatedAt, "a report is not an edit, and would make the list another one").toEqual(updatedAt);
  });

  it("dates a task by the start and the end of its run, which a reader of what changed is told of, and not by what the worker reports", async () => {
    await db.Task.updateOne({ _id: taskId }, { $set: { agent: new Types.ObjectId(), assignee: admin._id, assignedBy: admin._id } });
    const { claimNextTask, recordTaskPhase, releaseTask } = await import("./task-service");
    const changedSince = async (at: Date) =>
      ((await (await call("GET", `/api/projects/${projectId}/tasks`, undefined, { authorization: `Bearer ${token}`, query: `?updatedSince=${at.toISOString()}` })).json()) as unknown[]).length;
    const moment = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Date();
    };

    const beforeClaim = await moment();
    expect(await claimNextTask(db, projectId, WORKER, "r1", String(admin._id))).toMatchObject({ status: "in_progress" });
    expect(await changedSince(beforeClaim)).toBe(1);

    const beforeReport = await moment();
    expect(await recordTaskPhase(db, { taskId, workerId: WORKER, runId: "r1", seq: 1, phase: "agent" })).toBe(true);
    expect(await changedSince(beforeReport)).toBe(0);

    expect(await releaseTask(db, projectId, taskId, { workerId: WORKER })).toMatchObject({ status: "todo" });
    expect(await changedSince(beforeReport)).toBe(1);
  });

  it("moves when an agent session takes a task and gives it back, and when one gone quiet is heard again by a read", async () => {
    const session = { authorization: `Bearer ${token}`, "x-bp-agent-session": "a".repeat(64) };
    const hold = `/api/projects/${projectId}/tasks/${taskId}/hold`;
    expect((await call("POST", hold, {}, session)).status).toBe(200);
    expect(await version()).toBe(1);

    const silentFor = (minutes: number) => db.Task.updateOne({ _id: taskId }, { $set: { "hold.renewedAt": new Date(Date.now() - minutes * 60_000) } });
    await silentFor(20);
    expect((await call("GET", `/api/projects/${projectId}/tasks`, undefined, session)).status).toBe(200);
    expect(await version()).toBe(1);
    await silentFor(40);
    expect((await call("GET", `/api/projects/${projectId}/tasks`, undefined, session)).status).toBe(200);
    expect(await version()).toBe(2);

    expect((await call("DELETE", hold, undefined, session)).status).toBe(200);
    expect(await version()).toBe(3);
  });

  it("moves when a session asks a person and when they answer, and the list says so each time", async () => {
    const session = { authorization: `Bearer ${token}`, "x-bp-agent-session": "a".repeat(64) };
    const task = `/api/projects/${projectId}/tasks/${taskId}`;
    const row = async () => (await (await call("GET", `/api/projects/${projectId}/tasks?view=board`)).json()).find((each: { _id: string }) => each._id === taskId);
    expect((await call("POST", `${task}/hold`, {}, session)).status).toBe(200);
    const before = await version();

    const asked = await call("POST", `${task}/question`, { question: "Delete them?" }, session);
    expect(asked.status).toBe(201);
    expect(await version()).toBe(before + 1);
    expect(await row()).toMatchObject({ waitingFor: { reason: "question" } });

    expect((await call("POST", `${task}/question`, { question: "And these?" }, session)).status).toBe(409);
    expect(await (await call("GET", `${task}/question`, undefined, session)).json()).toMatchObject({ question: { state: "open" }, holding: true });
    expect(await version()).toBe(before + 1);

    const { question } = await asked.json();
    expect((await call("POST", `${task}/answer`, { question: question.id, text: "Keep them" }, browser)).status).toBe(200);
    expect(await version()).toBe(before + 2);
    expect(await row()).not.toHaveProperty("waitingFor");
    expect(await (await call("GET", `${task}/question`, undefined, session)).json()).toMatchObject({ question: { state: "answered" }, holding: true });
  });

  it("moves for every board an erased person was on, and for no other", async () => {
    const leaver = await db.User.create({ username: `l${crypto.randomBytes(4).toString("hex")}`, fullName: "Leaver", email: `l${Date.now()}@example.com`, role: "member" } as never);
    const other = await db.Project.create({ name: "Other", key: `O${Date.now().toString(36).slice(-7).toUpperCase()}`, createdBy: admin._id } as never);
    await db.Task.updateOne({ _id: taskId }, { $set: { assignee: leaver._id } });
    const { removeAccount } = await import("./account-removal");
    expect(await removeAccount(db, leaver as never, { ...admin, username: "admin" } as never, { subject: "this account" })).toEqual({ ok: true });
    expect(await version()).toBe(1);
    expect(await elsewhere.db().collection("projects").findOne({ _id: other._id })).not.toHaveProperty("boardVersion");
  });

  it("moves once for an import of a thousand tasks", async () => {
    const tasks = Array.from({ length: 1000 }, (_, i) => ({ id: `T-${i}`, title: `Task ${i}` }));
    const res = await call("POST", `/api/projects/${projectId}/import`, { bundle: { source: "Test", tasks }, mapping: {}, dryRun: false }, browser);
    expect(await res.json()).toMatchObject({ created: 1000 });
    expect(await version()).toBe(1);
  }, 60_000);

  it.each(["the Sync button", "a background round"])("moves when %s put a page on the board and then lost it to another Jira project", async (who) => {
    const { encryptSecret } = await import("./encryption");
    const { syncInBackground, syncProjectWithJira } = await import("@/ee/connectors/jira/sync");
    const { forgetWhereItWas } = await import("@/ee/connectors/updates");
    const jira = { jiraHost: "https://team.atlassian.net", jiraEmail: "sync@example.com", jiraProjectKey: "ABC", jiraToken: encryptSecret("stand-in", db.organisation) };
    await db.Project.updateOne({ _id: projectId }, { $set: jira });
    await db.TrackerSync.create({ project: projectId, source: "Jira", target: "https://team.atlassian.net ABC", syncedAt: new Date(), finishedSince: new Date(0) } as never);
    const status = { id: "1", name: "To Do", statusCategory: { key: "new" } };
    const now = new Date().toISOString();
    const page = { issues: [{ id: "10001", key: "ABC-1", fields: { summary: "From Jira", status, issuetype: { name: "Task" }, created: now, updated: now } }], nextPageToken: "two" };
    vi.stubGlobal("fetch", async (url: string) => {
      if (!String(url).includes("/search/jql")) return Response.json([{ id: "1", name: "Task", statuses: [status] }]);
      await forgetWhereItWas(db, projectId, { jiraProjectKey: "XYZ" }, jira);
      return Response.json(page);
    });
    try {
      if (who === "the Sync button") expect((await syncProjectWithJira(db, projectId)).status).toBe(409);
      else await expect(syncInBackground(db, projectId)).rejects.toThrow("the board was disconnected meanwhile");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(await db.Task.countDocuments({ project: projectId, title: "From Jira" })).toBe(1);
    expect(await version()).toBe(1);
  });

  it("is in no answer, no export and no project read whole", async () => {
    await call("PUT", `/api/projects/${projectId}/tasks/${taskId}`, { title: "Uno" });
    expect(await version()).toBe(1);
    const answers = [
      await (await call("GET", `/api/projects/${projectId}`)).text(),
      await (await call("GET", "/api/projects")).text(),
      await (await call("PUT", `/api/projects/${projectId}`, { description: "New" })).text(),
      JSON.stringify(await db.Project.findById(projectId)),
      JSON.stringify(await db.ProjectAuditLog.find({ project: projectId }).lean()),
    ];
    const { exportedRows } = await import("./organisation-life-cycle");
    const { Organisation } = await import("@/models/organisation");
    const added = await Organisation.updateOne({ _id: db.organisation }, { $setOnInsert: { name: "Test", slug: `t${Date.now()}` } }, { upsert: true });
    let rows = "";
    for await (const row of exportedRows(db, "Project", { _id: new Types.ObjectId(projectId) })) rows += row;
    if (added.upsertedCount) await Organisation.deleteOne({ _id: db.organisation });
    expect(rows).toContain("Versions");
    for (const answer of [...answers, rows]) expect(answer).not.toContain("boardVersion");
  });

  it("is never put back by a save of a project read before the change", async () => {
    const stale = (await db.Project.findById(projectId))!;
    const { raiseBoardVersion } = await import("./board-version");
    await Promise.all(Array.from({ length: 20 }, () => raiseBoardVersion(db, projectId)));
    stale.description = "Saved late";
    await stale.save();
    expect(await project()).toMatchObject({ description: "Saved late", boardVersion: 20 });
  });

  it("reaches a watcher from another process within two seconds, in every organisation, and is read only while watched", async () => {
    const { scoped } = await import("./db-scope");
    const { watchBoard } = await import("./board-watch");
    const second = scoped(new Types.ObjectId());
    const theirs = await second.Project.create({ name: "Theirs", key: `T${Date.now().toString(36).slice(-7).toUpperCase()}`, createdBy: admin._id } as never);
    const seen = { ours: 0, theirs: 0 };
    const stops = [watchBoard(db, projectId, () => seen.ours++), watchBoard(second, String(theirs._id), () => seen.theirs++)];
    try {
      await vi.waitFor(() => expect(seen).toEqual({ ours: 1, theirs: 1 }), { timeout: 2_000 });

      await elsewhere.db().collection("projects").updateOne({ _id: theirs._id }, { $inc: { boardVersion: 1 } });
      await vi.waitFor(() => expect(seen).toEqual({ ours: 1, theirs: 2 }), { timeout: 2_000 });

      await elsewhere.db().collection("projects").deleteOne({ _id: theirs._id });
      await vi.waitFor(() => expect(seen).toEqual({ ours: 1, theirs: 3 }), { timeout: 2_000 });
    } finally {
      for (const stop of stops) stop();
    }
    const find = vi.spyOn(mongoose.Query.prototype, "exec");
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(find).not.toHaveBeenCalled();
    find.mockRestore();
  }, 15_000);
});
