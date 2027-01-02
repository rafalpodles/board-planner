import { test, expect, type APIRequestContext, type BrowserContext } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { ADMIN_AUTH, MEMBER_AUTH, SAME_ORIGIN } from "./api";
import { dropBoardPoll, openPastTheFirstSignal } from "./board-poll";
import { ADMIN_ID, E2E_MONGODB_URI, MEMBER_FULL_NAME, MEMBER_ID, MEMBER_USERNAME, PROJECT_ID, PROJECT_KEY, WORKER_CREDENTIAL, WORKER_ID, seed } from "./seed";
import { signIn, signInContext } from "./session";

/**
 * BP-1267. A run ends with a question kept on the task, and a person's answer sends the task back to
 * work. The worker is played over HTTP with its own credential. Who wins a race, and that the withheld
 * record stays out of lists, are decided by writes and projections only MongoDB judges.
 */

const REVIEW = "needs_human_review";
const AGENT = new mongoose.Types.ObjectId();
const REPO = "https://github.com/e2e-owner/questions";
const TASK_NUMBER = 3500;
const TASK_KEY = `${PROJECT_KEY}-${TASK_NUMBER}`;
const CONNECTED_APP = `cpat_${"e2e1267".padEnd(48, "0")}`;
const asWorker = { authorization: `Bearer ${WORKER_CREDENTIAL}`, "x-worker-id": String(WORKER_ID), "x-cp-protocol": "1" };
const QUESTION = {
  kind: "question",
  question: "Which database holds the invoices?",
  reason: "It decides the schema",
  options: ["Postgres", "Mongo"],
  recommended: "Postgres",
  step: "questions-step",
  stepName: "Step",
  stepIndex: 0,
};

let taskId: mongoose.Types.ObjectId;
const taskUrl = () => `/api/projects/${PROJECT_ID}/tasks/${taskId}`;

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
  await handle.collection("agentblocks").deleteMany({ key: { $in: ["questions-step", "questions-push"] } });
  await handle.collection("agentblocks").insertMany([
    { ...block, key: "questions-step", kind: "step", name: "Step", prompt: "make the change", capability: "edit", deterministic: false },
    { ...block, key: "questions-push", kind: "step", name: "Push", capability: "read-only", deterministic: true },
  ]);
  await handle.collection("agents").insertOne({
    _id: AGENT, name: "Asks on the task", description: "", scope: "user", owner: ADMIN_ID, project: null, builtIn: false,
    composition: { analysis: [], implementation: [{ key: "questions-step" }], verification: [], delivery: [{ key: "questions-push" }] },
  });
  await handle.collection("projects").updateOne(
    { _id: PROJECT_ID },
    { $set: { repositoryUrl: REPO, repositories: [] }, $unset: { githubRepo: "", gitlabRepo: "" } }
  );
  const identity = new mongoose.Types.ObjectId();
  await handle.collection("users").insertOne({
    _id: identity, username: "worker-questions", fullName: "rig · worker-questions", password: await bcrypt.hash("unused-worker-questions", 4),
    email: "", kind: "machine", role: "member", createdAt: new Date(),
  });
  await handle.collection("workers").updateOne(
    { _id: WORKER_ID },
    { $set: { owner: ADMIN_ID, identity, repos: [{ remote: `${REPO}.git`, path: "/e2e/questions" }], lastSeenAt: new Date() } }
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
  const handle = await db();
  await handle.collection("agents").deleteOne({ _id: AGENT });
  await handle.collection("agentblocks").deleteMany({ key: { $in: ["questions-step", "questions-push"] } });
  await handle.collection("oauthclients").deleteOne({ clientId: "e2e-questions-app" });
  await handle.collection("oauthtokens").deleteMany({ clientId: "e2e-questions-app" });
  await mongoose.disconnect();
});

const stored = async () => (await (await db()).collection("tasks").findOne({ _id: taskId }))!;
const setTask = async (fields: Record<string, unknown>) => (await db()).collection("tasks").updateOne({ _id: taskId }, { $set: fields });

const claimWith = (request: APIRequestContext, runId: string) =>
  request.post(`/api/projects/${PROJECT_ID}/tasks/claim`, { headers: asWorker, data: { runId } });

async function claim(request: APIRequestContext) {
  const runId = randomUUID();
  const answer = await claimWith(request, runId);
  expect(answer.status(), await answer.text()).toBe(200);
  const body = await answer.json();
  expect(body._id).toBe(String(taskId));
  return { runId, body };
}

const postQuestion = (request: APIRequestContext, runId: string) =>
  request.post(`/api/workers/${WORKER_ID}/questions`, { headers: asWorker, data: { ...QUESTION, taskId, runId } });

async function record(request: APIRequestContext, runId: string, detail: string) {
  const now = new Date().toISOString();
  const answer = await request.post(`/api/projects/${PROJECT_ID}/runs`, {
    headers: asWorker,
    data: { taskId, taskKey: TASK_KEY, runId, outcome: "blocked", detail, startedAt: now, finishedAt: now },
  });
  expect(answer.status(), await answer.text()).toBe(201);
}

async function ask(request: APIRequestContext) {
  const { runId } = await claim(request);
  const asked = await postQuestion(request, runId);
  expect(asked.status(), await asked.text()).toBe(201);
  await record(request, runId, QUESTION.question);
  return String((await stored()).question._id);
}

async function person(browser: { newContext: () => Promise<BrowserContext> }, who: "admin" | "member") {
  const context = await browser.newContext();
  await signInContext(context, who);
  return context;
}

const answer = (request: APIRequestContext, question: string, given: object, headers: Record<string, string> = SAME_ORIGIN) =>
  request.post(`${taskUrl()}/answer`, { headers, data: { question, ...given } });

test("a question waits on the task, and a person's answer sends it back and reaches the next run once", async ({ page, request, browser }) => {
  const question = await ask(request);

  const waiting = await stored();
  expect(waiting).toMatchObject({ status: REVIEW, question: { state: "open", returnTo: "todo", askedBy: { kind: "worker", step: "questions-step" } } });
  expect(waiting.execution.runId).toBeUndefined();

  const member = await person(browser, "member");
  const seen = await (await member.request.get(taskUrl())).json();
  expect(seen.question).toMatchObject({ id: question, text: QUESTION.question, options: QUESTION.options, recommended: "Postgres", canAnswer: true });

  const answered = await answer(member.request, question, { option: "Mongo", text: "the cluster is there" });
  expect(answered.status(), await answered.text()).toBe(200);
  expect(await stored()).toMatchObject({ status: "todo", assignee: ADMIN_ID, assignedBy: ADMIN_ID, execution: { attempts: 0 } });
  const after = await (await member.request.get(taskUrl())).json();
  expect(after.question).toMatchObject({ state: "answered", canAnswer: false, answer: { option: "Mongo", by: { username: MEMBER_USERNAME } } });
  await member.close();

  await signIn(page, "admin");
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${TASK_NUMBER}`);
  await page.getByRole("tab", { name: /^History/ }).click();
  await expect(page.locator("#task-panel-history").getByText(`${MEMBER_FULL_NAME} answered the agent's question`)).toBeVisible();

  const { body } = await claim(request);
  expect(body).not.toHaveProperty("question");
  expect(body.lastQuestion).toMatchObject({ outcome: "blocked", text: expect.stringContaining(QUESTION.question) });
  expect(body.lastQuestion.comments).toEqual([
    { author: MEMBER_FULL_NAME, username: MEMBER_USERNAME, body: "Mongo\n\nthe cluster is there", createdAt: expect.any(String) },
  ]);
});

test("of two people answering at once one is told it was answered already", async ({ request, browser }) => {
  const question = await ask(request);
  const [admin, member] = [await person(browser, "admin"), await person(browser, "member")];

  const statuses = (
    await Promise.all([answer(admin.request, question, { text: "one" }), answer(member.request, question, { text: "two" })])
  ).map((response) => response.status());

  expect(statuses.sort()).toEqual([200, 409]);
  expect(await (await db()).collection("activitylogs").countDocuments({ task: taskId, action: "question_answered" })).toBe(1);
  await admin.close();
  await member.close();
});

test("no machine credential can answer", async ({ request }) => {
  const question = await ask(request);
  const handle = await db();
  await handle.collection("oauthclients").insertOne({ clientId: "e2e-questions-app", clientName: "E2E Questions App", redirectUris: [], createdAt: new Date() });
  await handle.collection("oauthtokens").insertOne({
    accessTokenHash: createHash("sha256").update(CONNECTED_APP).digest("hex"), refreshTokenHash: randomUUID(), clientId: "e2e-questions-app",
    user: MEMBER_ID, scope: "mcp", allowedProjects: [], createdAt: new Date(),
    accessExpiresAt: new Date(Date.now() + 3_600_000), refreshExpiresAt: new Date(Date.now() + 86_400_000),
  });
  const app = { ...SAME_ORIGIN, Authorization: `Bearer ${CONNECTED_APP}` };
  expect((await request.get(taskUrl(), { headers: app })).status()).toBe(200);

  for (const headers of [ADMIN_AUTH, MEMBER_AUTH, app, asWorker]) {
    const refused = await answer(request, question, { text: "go on" }, headers);
    expect(refused.status(), await refused.text()).toBe(403);
    expect((await refused.json()).error).toMatch(/interactive session/);
  }
  expect(await stored()).toMatchObject({ status: REVIEW, question: { state: "open" } });
});

test("a task out of attempts runs again once its question is answered", async ({ request, browser }) => {
  await setTask({ "execution.attempts": 2, "execution.questions": 5 });
  const question = await ask(request);
  expect((await stored()).execution.attempts).toBe(3);

  await setTask({ status: "todo" });
  expect((await claimWith(request, randomUUID())).status()).toBe(204);
  await setTask({ status: REVIEW });

  const member = await person(browser, "member");
  expect((await answer(member.request, question, { option: "Postgres" })).status()).toBe(200);
  await member.close();

  expect((await claim(request)).body.execution.attempts).toBe(1);
});

test("a claim closes the question, and an answer after it changes nothing", async ({ request, browser }) => {
  const question = await ask(request);
  const member = await person(browser, "member");
  const moved = await member.request.patch(`${taskUrl()}/status`, { headers: SAME_ORIGIN, data: { status: "todo" } });
  expect(moved.status(), await moved.text()).toBe(200);
  const { runId } = await claim(request);

  const late = await answer(member.request, question, { text: "too late" });

  expect(late.status(), await late.text()).toBe(409);
  const now = await stored();
  expect(now).toMatchObject({ question: { state: "closed" }, execution: { runId } });
  expect(now.question.answer).toBeUndefined();
  await member.close();
});

test("lists leave the question's text out", async ({ request }) => {
  await ask(request);

  const list = await (await request.get(`/api/projects/${PROJECT_ID}/tasks`, { headers: ADMIN_AUTH })).text();
  const overMcp = await request.post("/api/mcp", {
    headers: { ...ADMIN_AUTH, Accept: "application/json, text/event-stream" },
    data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_tasks", arguments: { project: PROJECT_KEY } } },
  });
  expect(overMcp.status()).toBe(200);

  for (const text of [list, await overMcp.text()]) {
    expect(text).toContain("Store the invoices");
    expect(text).not.toContain(QUESTION.question);
    expect(text).not.toContain(QUESTION.reason);
  }
});

test("the question in a comment is read whole on a phone, as it was written", async ({ page, request }) => {
  const { runId } = await claim(request);
  const line = "# Which **database** should hold the invoices once the two are one, and who moves the rows?";
  const body = ["The agent needs an answer.", "", "```question", line, "```"].join("\n");
  expect((await request.post(`${taskUrl()}/comments`, { headers: asWorker, data: { body } })).status()).toBe(201);
  expect((await postQuestion(request, runId)).status()).toBe(201);

  await signIn(page, "admin");
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${TASK_NUMBER}`);
  const block = page.locator("pre").filter({ hasText: "should hold the invoices" });
  await expect(block).toContainText(line);
  expect(await block.evaluate((pre) => pre.scrollWidth - pre.clientWidth)).toBeLessThanOrEqual(0);
});

test("a worker from before the record comments and moves, and the task holds no question", async ({ request }) => {
  const { runId } = await claim(request);
  await record(request, runId, QUESTION.question);
  const commented = await request.post(`${taskUrl()}/comments`, { headers: asWorker, data: { body: QUESTION.question } });
  expect(commented.status(), await commented.text()).toBe(201);
  const moved = await request.patch(`${taskUrl()}/status`, { headers: asWorker, data: { status: REVIEW, endedWithQuestion: true } });
  expect(moved.status(), await moved.text()).toBe(200);

  const now = await stored();
  expect(now).toMatchObject({ status: REVIEW, execution: { attempts: 0 } });
  expect(now).not.toHaveProperty("question");
  const late = await postQuestion(request, runId);
  expect(late.status()).toBe(412);
});

test("an open board shows the question, and somebody else's answer to it, without its poll (BP-1284)", async ({ page, browser, request }) => {
  await dropBoardPoll(page);
  await signIn(page, "member");
  const inColumn = (id: string) => page.getByTestId(`column-${id}`).getByText("Store the invoices");
  await openPastTheFirstSignal(page, async () => {
    await page.goto(`/projects/${PROJECT_KEY}`);
    await expect(inColumn("todo")).toBeVisible();
  });

  const question = await ask(request);
  await expect(inColumn(REVIEW)).toBeVisible({ timeout: 10_000 });

  const assignee = await person(browser, "admin");
  const given = await answer(assignee.request, question, { text: "Postgres" });
  expect(given.status(), await given.text()).toBe(200);
  await expect(inColumn("todo")).toBeVisible({ timeout: 10_000 });
  await expect(inColumn(REVIEW)).toHaveCount(0);
  await assignee.close();
});
