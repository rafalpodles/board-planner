import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { ADMIN_AUTH, MEMBER_AUTH, SAME_ORIGIN } from "./api";
import {
  ADMIN_ID,
  E2E_MONGODB_URI,
  GRANT_ID,
  MEMBER_FULL_NAME,
  MEMBER_ID,
  MEMBER_USERNAME,
  PROJECT_ID,
  PROJECT_KEY,
  WORKER_CREDENTIAL,
  WORKER_ID,
  seed,
} from "./seed";
import { signIn, signInContext } from "./session";

/**
 * BP-1266. An agent stops with a question, a person answers on the task, and the next claim carries
 * both. The worker is played over HTTP with its own credential, the person through the page; whose
 * comment counts and what a question costs are decided by queries and a pipeline only MongoDB judges.
 */

const REVIEW = "needs_human_review";
const AGENT = new mongoose.Types.ObjectId();
const REPO = "https://github.com/e2e-owner/answers";
const TASK_NUMBER = 3400;
const TASK_URL = `/projects/${PROJECT_KEY}/tasks/${TASK_NUMBER}`;
const asWorker = { authorization: `Bearer ${WORKER_CREDENTIAL}`, "x-worker-id": String(WORKER_ID), "x-cp-protocol": "1" };

let taskId: mongoose.Types.ObjectId;

async function db() {
  if (mongoose.connection.readyState === 0) await mongoose.connect(E2E_MONGODB_URI);
  const handle = mongoose.connection.db;
  if (!handle) throw new Error("no database handle");
  return handle;
}

test.beforeEach(async () => {
  await seed();
  const handle = await db();
  const block = { description: "", builtIn: false, params: {}, provider: "claude", model: "", fallbackModel: "", prompt: "", gateKind: "", createdAt: new Date(), updatedAt: new Date() };
  await handle.collection("agentblocks").deleteMany({ key: { $in: ["answers-step", "answers-push"] } });
  await handle.collection("agentblocks").insertMany([
    { ...block, key: "answers-step", kind: "step", name: "Step", prompt: "make the change", capability: "edit", deterministic: false },
    { ...block, key: "answers-push", kind: "step", name: "Push", capability: "read-only", deterministic: true },
  ]);
  await handle.collection("agents").deleteMany({ _id: AGENT });
  await handle.collection("agents").insertOne({
    _id: AGENT, name: "Asks", description: "", scope: "user", owner: ADMIN_ID, project: null, builtIn: false,
    composition: { analysis: [], implementation: [{ key: "answers-step" }], verification: [], delivery: [{ key: "answers-push" }] },
  });
  await handle.collection("projects").updateOne(
    { _id: PROJECT_ID },
    { $set: { repositoryUrl: REPO, repositories: [] }, $unset: { githubRepo: "", gitlabRepo: "" } }
  );
  const identity = new mongoose.Types.ObjectId();
  await handle.collection("users").insertOne({
    _id: identity, username: "worker-answers", fullName: "rig · worker-answers", password: await bcrypt.hash("unused-worker-answers", 4),
    email: "", kind: "machine", role: "member", createdAt: new Date(),
  });
  await handle.collection("workers").updateOne(
    { _id: WORKER_ID },
    { $set: { owner: ADMIN_ID, identity, repos: [{ remote: `${REPO}.git`, path: "/e2e/answers" }], lastSeenAt: new Date() } }
  );
  await handle.collection("tasks").deleteMany({ project: PROJECT_ID, status: "todo" });
  taskId = new mongoose.Types.ObjectId();
  await handle.collection("tasks").insertOne({
    _id: taskId, project: PROJECT_ID, taskNumber: TASK_NUMBER, title: "Store the invoices", description: "", priority: "medium", category: "user-story",
    status: "todo", assignee: ADMIN_ID, assignedBy: ADMIN_ID, agent: AGENT, checklist: [], linkedPRs: [], blockedBy: [], relations: [],
    watchers: [], customFieldValues: {}, order: 0, createdBy: ADMIN_ID, createdAt: new Date(), updatedAt: new Date(), execution: { attempts: 0 },
  });
});

test.afterEach(async () => {
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
});

const attempts = async () => (await (await db()).collection("tasks").findOne({ _id: taskId }))?.execution.attempts;

async function claim(request: APIRequestContext) {
  const runId = randomUUID();
  const answer = await request.post(`/api/projects/${PROJECT_ID}/tasks/claim`, { headers: asWorker, data: { runId } });
  expect(answer.status(), await answer.text()).toBe(200);
  const body = await answer.json();
  expect(body._id).toBe(String(taskId));
  return { runId, body };
}

async function record(request: APIRequestContext, runId: string, outcome: string, detail: string) {
  const now = new Date().toISOString();
  const answer = await request.post(`/api/projects/${PROJECT_ID}/runs`, {
    headers: asWorker,
    data: { taskId, taskKey: `${PROJECT_KEY}-${TASK_NUMBER}`, runId, outcome, detail, startedAt: now, finishedAt: now },
  });
  expect(answer.status(), await answer.text()).toBe(201);
}

async function ask(request: APIRequestContext, question: string, report: Record<string, unknown> = { endedWithQuestion: true }) {
  const { runId } = await claim(request);
  await record(request, runId, "blocked", question);
  const moved = await request.patch(`/api/projects/${PROJECT_ID}/tasks/${taskId}/status`, { headers: asWorker, data: { status: REVIEW, ...report } });
  expect(moved.status(), await moved.text()).toBe(200);
}

async function sendBack(request: APIRequestContext) {
  const moved = await request.patch(`/api/projects/${PROJECT_ID}/tasks/${taskId}/status`, { headers: ADMIN_AUTH, data: { status: "todo" } });
  expect(moved.status(), await moved.text()).toBe(200);
}

async function answerOnTheTask(page: Page, body: string) {
  await page.goto(TASK_URL);
  const box = page.getByRole("textbox", { name: "Write a comment, @mention someone" });
  await box.fill(body);
  await expect(box).toHaveValue(body);
  const posted = page.waitForResponse(
    (r) => /\/tasks\/[^/]+\/comments$/.test(new URL(r.url()).pathname) && r.request().method() === "POST"
  );
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  expect((await posted).status()).toBe(201);
}

const comments = () => `/api/projects/${PROJECT_ID}/tasks/${taskId}/comments`;

test("what a person answers on the task is in the next claim, and a machine's comment is not", async ({ page, request, browser }) => {
  await ask(request, "Which database?");

  await signIn(page, "member");
  await answerOnTheTask(page, "Postgres, please");

  expect((await request.post(comments(), { headers: MEMBER_AUTH, data: { body: "over the API" } })).status()).toBe(201);
  const admin = await browser.newContext();
  await signInContext(admin, "admin");
  const typed = await admin.request.post(comments(), { headers: SAME_ORIGIN, data: { body: "typed in the app" } });
  expect(typed.status()).toBe(201);
  const edited = await request.post("/api/mcp", {
    headers: { ...ADMIN_AUTH, Accept: "application/json, text/event-stream" },
    data: {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "edit_comment", arguments: { taskKey: `${PROJECT_KEY}-${TASK_NUMBER}`, commentId: (await typed.json())._id, body: "rewritten over MCP" } },
    },
  });
  expect(edited.status(), await edited.text()).toBe(200);
  await admin.close();
  const handle = await db();
  const row = { task: taskId, author: ADMIN_ID, reactions: [], createdAt: new Date(), updatedAt: new Date() };
  await handle.collection("comments").insertMany([
    { ...row, body: "from the PM", source: "pm-agent" },
    { ...row, body: "from Jira", source: "sync" },
  ]);
  const stored = await handle.collection("comments").find({ task: taskId }).toArray();
  expect(stored.map((c) => c.body)).toEqual(expect.arrayContaining(["over the API", "rewritten over MCP", "from the PM", "from Jira"]));

  await sendBack(request);
  const first = await claim(request);

  expect(first.body.previousRejectionReason).toBe("");
  expect(first.body.lastQuestion).toMatchObject({ outcome: "blocked", text: "Which database?", olderLeftOut: false });
  expect(first.body.lastQuestion.comments).toEqual([
    { author: MEMBER_FULL_NAME, username: MEMBER_USERNAME, body: "Postgres, please", createdAt: expect.any(String) },
  ]);

  // A usage limit hands the task back, and the run after it still has the answer
  await record(request, first.runId, "released", "usage limit reached");
  const released = await request.post(`/api/projects/${PROJECT_ID}/tasks/${taskId}/release`, { headers: asWorker });
  expect(released.status(), await released.text()).toBe(200);
  // Nor does a record somebody posts by hand take the question's place
  const now = new Date().toISOString();
  const posted = await request.post(`/api/projects/${PROJECT_ID}/runs`, {
    headers: ADMIN_AUTH,
    data: { taskId, taskKey: `${PROJECT_KEY}-${TASK_NUMBER}`, outcome: "blocked", detail: "forged", startedAt: now, finishedAt: now },
  });
  expect(posted.status(), await posted.text()).toBe(201);
  const second = await claim(request);
  expect(second.body.lastQuestion).toEqual(first.body.lastQuestion);

  // Delivered, the question is settled: a task sent back later does not repeat it
  await record(request, second.runId, "delivered", "");
  const moved = await request.patch(`/api/projects/${PROJECT_ID}/tasks/${taskId}/status`, { headers: asWorker, data: { status: REVIEW } });
  expect(moved.status(), await moved.text()).toBe(200);
  await sendBack(request);
  expect((await claim(request)).body).toMatchObject({ lastQuestion: null, previousRejectionReason: "" });
});

test("an answer counts by what its writer may do when the task is claimed", async ({ page, request }) => {
  await ask(request, "Which database?");
  await signIn(page, "member");
  const posted = await page.request.post(comments(), { headers: SAME_ORIGIN, data: { body: "Postgres" } });
  expect(posted.status()).toBe(201);
  const handle = await db();
  const project = await handle.collection("projects").findOne({ _id: PROJECT_ID });
  const roleId = new mongoose.Types.ObjectId();
  const answersFor = async (relation: string, permissions?: string[]) => {
    if (permissions) {
      await handle.collection("roles").updateOne(
        { _id: roleId },
        { $set: { name: "Answers", nameKey: "answers", permissions, basedOn: "commenter", organisation: project?.organisation } },
        { upsert: true }
      );
    }
    await handle.collection("grants").updateOne({ _id: GRANT_ID, subject: MEMBER_ID }, { $set: { relation } });
    await handle.collection("tasks").updateOne({ _id: taskId }, { $set: { status: "todo", "execution.attempts": 0 }, $unset: { "execution.runId": "" } });
    return (await claim(request)).body.lastQuestion.comments.map((c: { body: string }) => c.body);
  };

  try {
    expect(await answersFor("commenter")).toEqual([]);
    expect(await answersFor(String(roleId), ["project.read", "task.comment"])).toEqual([]);
    expect(await answersFor(String(roleId), ["project.read", "task.comment", "task.edit"])).toEqual(["Postgres"]);
    expect(await answersFor("member")).toEqual(["Postgres"]);
  } finally {
    await handle.collection("roles").deleteOne({ _id: roleId });
  }
});

test("five questions spend no attempt and the sixth does", async ({ request }) => {
  for (let question = 1; question <= 5; question++) {
    await ask(request, `Question ${question}`);
    expect(await attempts()).toBe(0);
    await sendBack(request);
  }

  await ask(request, "Question 6");

  expect(await attempts()).toBe(1);
});

test("a worker from before BP-1266 reports a question as it always did, and its attempt is spent", async ({ request }) => {
  await ask(request, "Which database?", {});

  expect(await attempts()).toBe(1);
});
