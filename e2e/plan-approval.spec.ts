import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { ADMIN_AUTH, MEMBER_AUTH, SAME_ORIGIN } from "./api";
import { db } from "./notification-grid";
import { ADMIN_ID, MEMBER_FULL_NAME, MEMBER_ID, PROJECT_ID, PROJECT_KEY, WORKER_CREDENTIAL, WORKER_ID, seed } from "./seed";
import { signIn } from "./session";

/**
 * BP-1276. An agent's plan waits on its task, and only a person in the app lets a run carry it out. The
 * worker is played over HTTP with its own credential; everything a person does is done on the screen.
 */

const REVIEW = "needs_human_review";
const AGENT = new mongoose.Types.ObjectId();
const OTHER_AGENT = new mongoose.Types.ObjectId();
const BLOCKS = ["plan-approval-plan", "plan-approval-step", "plan-approval-push"];
const REPO = "https://github.com/e2e-owner/plan-approval";
const TASK_NUMBER = 3700;
const TASK_KEY = `${PROJECT_KEY}-${TASK_NUMBER}`;
const CONNECTED_APP = `cpat_${"e2e1276".padEnd(48, "0")}`;
const PLAN = "## What Changes\n\n1. `invoice.ts` keeps the **owner**\n2. A test for it";
const withoutPlans = { authorization: `Bearer ${WORKER_CREDENTIAL}`, "x-worker-id": String(WORKER_ID), "x-cp-protocol": "1" };
const asWorker = { ...withoutPlans, "x-cp-capabilities": "gate-commands,plan-step" };

let taskId: mongoose.Types.ObjectId;
const taskUrl = () => `/api/projects/${PROJECT_ID}/tasks/${taskId}`;

test.beforeEach(async () => {
  await seed();
  const handle = await db();
  const block = { description: "", builtIn: false, params: {}, provider: "claude", model: "", fallbackModel: "", prompt: "", gateKind: "", createdAt: new Date(), updatedAt: new Date() };
  await handle.collection("agentblocks").deleteMany({ key: { $in: BLOCKS } });
  await handle.collection("agentblocks").insertMany([
    { ...block, key: BLOCKS[0], kind: "step", name: "Plan First", prompt: "plan it", capability: "plan", deterministic: false },
    { ...block, key: BLOCKS[1], kind: "step", name: "Make the Change", prompt: "make the change", capability: "edit", deterministic: false },
    { ...block, key: BLOCKS[2], kind: "step", name: "Push", capability: "read-only", deterministic: true },
  ]);
  const agent = { description: "", scope: "user", owner: ADMIN_ID, project: null, builtIn: false };
  const steps = { implementation: [{ key: BLOCKS[1] }], verification: [], delivery: [{ key: BLOCKS[2] }] };
  await handle.collection("agents").insertMany([
    { ...agent, _id: AGENT, name: "Plans before it works", composition: { analysis: [{ key: BLOCKS[0] }], ...steps } },
    { ...agent, _id: OTHER_AGENT, name: "Works at once", composition: { analysis: [], ...steps } },
  ]);
  await handle.collection("projects").updateOne({ _id: PROJECT_ID }, { $set: { repositoryUrl: REPO, repositories: [] }, $unset: { githubRepo: "", gitlabRepo: "" } });
  const identity = new mongoose.Types.ObjectId();
  await handle.collection("users").insertOne({
    _id: identity, username: "worker-plan-approval", fullName: "rig · worker-plan-approval", password: await bcrypt.hash("unused-worker-plan-approval", 4),
    email: "", kind: "machine", role: "member", createdAt: new Date(),
  });
  await handle.collection("workers").updateOne(
    { _id: WORKER_ID },
    { $set: { owner: ADMIN_ID, identity, capabilities: ["gate-commands", "plan-step"], repos: [{ remote: `${REPO}.git`, path: "/e2e/plan-approval" }], lastSeenAt: new Date() } }
  );
  await handle.collection("tasks").deleteMany({ project: PROJECT_ID, status: "todo" });
  taskId = new mongoose.Types.ObjectId();
  await handle.collection("tasks").insertOne({
    _id: taskId, project: PROJECT_ID, taskNumber: TASK_NUMBER, title: "Keep the owner of an invoice", description: "So that it can be read later.", priority: "medium", category: "user-story",
    status: "todo", assignee: ADMIN_ID, assignedBy: ADMIN_ID, agent: AGENT, checklist: [{ _id: new mongoose.Types.ObjectId(), text: "Old invoices too", done: false }], linkedPRs: [], blockedBy: [], relations: [],
    watchers: [MEMBER_ID], customFieldValues: {}, order: 0, createdBy: ADMIN_ID, createdAt: new Date(), updatedAt: new Date(), execution: { attempts: 0 },
  });
});

test.afterEach(async () => {
  const handle = await db();
  await handle.collection("agents").deleteMany({ _id: { $in: [AGENT, OTHER_AGENT] } });
  await handle.collection("agentblocks").deleteMany({ key: { $in: BLOCKS } });
  await handle.collection("oauthclients").deleteOne({ clientId: "e2e-plans-app" });
  await handle.collection("oauthtokens").deleteMany({ clientId: "e2e-plans-app" });
  await mongoose.disconnect();
});

const stored = async () => (await (await db()).collection("tasks").findOne({ _id: taskId }))!;
const setTask = async (fields: Record<string, unknown>) => (await db()).collection("tasks").updateOne({ _id: taskId }, { $set: fields });

const claimWith = (request: APIRequestContext, headers: Record<string, string>, runId: string = randomUUID()) =>
  request.post(`/api/projects/${PROJECT_ID}/tasks/claim`, { headers, data: { runId } });

async function claim(request: APIRequestContext) {
  const runId = randomUUID();
  const answer = await claimWith(request, asWorker, runId);
  expect(answer.status(), await answer.text()).toBe(200);
  const body = await answer.json();
  expect(body._id).toBe(String(taskId));
  return { runId, body };
}

async function plan(request: APIRequestContext, text = PLAN) {
  const { runId, body } = await claim(request);
  const left = await request.post(`/api/workers/${WORKER_ID}/questions`, {
    headers: asWorker,
    data: { kind: "plan", question: text, basis: body.plan.basis, step: BLOCKS[0], stepName: "Plan First", stepIndex: 0, taskId, runId },
  });
  expect(left.status(), await left.text()).toBe(201);
  return body;
}

const card = (page: Page) => page.getByTestId("question-panel");
const press = (page: Page, name: string) => card(page).getByRole("button", { name, exact: true });
const openTask = async (page: Page) => {
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${TASK_NUMBER}`);
  await expect(card(page)).toBeVisible();
};

test("a plan waits for a person, and the run after the approval gets it with the remarks", async ({ page, request }) => {
  await plan(request);
  expect(await stored()).toMatchObject({ status: REVIEW, question: { kind: "plan", state: "open" }, execution: { attempts: 0 } });
  expect((await claimWith(request, asWorker)).status()).toBe(204);

  await signIn(page, "member");
  await page.goto("/notifications");
  await page.getByText(`Plan to approve on ${TASK_KEY}`).click();
  await expect(card(page).getByTestId("question-headline")).toHaveText("Plan waits for approval");
  await expect(card(page).getByTestId("plan-text").getByRole("heading", { name: "What Changes" })).toBeVisible();
  await card(page).getByRole("textbox").fill("Leave the old invoices alone.");
  await press(page, "Approve With Remarks").click();

  await expect(card(page).getByTestId("question-headline")).toHaveText("Approved");
  await expect(card(page).getByTestId("question-headline")).toBeFocused();
  await page.getByRole("tab", { name: /^History/ }).click();
  await expect(page.locator("#task-panel-history").getByText(`${MEMBER_FULL_NAME} approved the agent's plan`)).toBeVisible();

  const { body } = await claim(request);
  expect(body.plan).toMatchObject({ approved: { text: PLAN, remarks: "Leave the old invoices alone.", by: MEMBER_FULL_NAME }, previous: null });
  expect(body.execution.attempts).toBe(1);
});

test("a plan is approved from the list of what waits on My Tasks", async ({ page, request }) => {
  await plan(request);

  await signIn(page, "member");
  await page.goto("/my-tasks");
  const row = page.getByTestId("review-row").filter({ hasText: "Keep the owner of an invoice" });
  await expect(row.getByText("Plan", { exact: true })).toBeVisible();
  await row.getByRole("button", { name: `Review Plan ${TASK_KEY}` }).click();
  await expect(row.getByTestId("plan-text").getByRole("heading", { name: "What Changes" })).toBeVisible();
  await row.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(row).toHaveCount(0);

  expect(await stored()).toMatchObject({ status: "todo", question: { state: "answered", answer: { verdict: "approved" } } });
});

test("a task edited after the approval needs a new plan, and a ticked criterion changes nothing", async ({ page, request }) => {
  await plan(request);
  await signIn(page, "admin");
  await openTask(page);
  await press(page, "Approve").click();
  await expect(card(page).getByTestId("question-headline")).toHaveText("Approved");

  const { checklist } = await stored();
  await setTask({ checklist: [{ ...checklist[0], done: true }] });
  await page.reload();
  await expect(card(page).getByTestId("question-headline")).toHaveText("Approved");

  await page.getByRole("textbox", { name: "Title" }).fill("Keep the owner and the date of an invoice");
  await expect(card(page).getByTestId("question-headline")).toHaveText("Out of date: the task was edited");

  const { body } = await claim(request);
  expect(body.plan).toMatchObject({ approved: null, previous: { why: "outdated", text: PLAN } });
});

test("an approval lasts until the task is done: through a stopped run and a lost Plan step, and not after", async ({ page, request }) => {
  await plan(request);
  await signIn(page, "admin");
  await openTask(page);
  await press(page, "Approve").click();
  await expect(card(page).getByTestId("question-headline")).toHaveText("Approved");

  const { runId } = await claim(request);
  await page.reload();
  await expect(card(page).getByTestId("question-headline")).toHaveText("Approved");

  await setTask({ agent: OTHER_AGENT, status: "todo", execution: { attempts: 0, lastRunId: runId } });
  await page.reload();
  await expect(card(page).getByTestId("question-headline")).toHaveText("Approved");
  expect((await claim(request)).body.plan).toMatchObject({ approved: { text: PLAN } });

  await setTask({ agent: AGENT, status: "todo", execution: { attempts: 0, lastRunId: runId } });
  for (const status of ["done", "todo"]) {
    const moved = await page.request.patch(`${taskUrl()}/status`, { headers: SAME_ORIGIN, data: { status } });
    expect(moved.ok(), await moved.text()).toBe(true);
  }
  await page.reload();
  await expect(card(page)).toHaveCount(0);
  await page.getByText("Earlier Questions and Plans (1)").click();
  await expect(page.getByTestId("earlier-questions")).toContainText("Approved, task finished");
  expect((await claim(request)).body.plan).toMatchObject({ approved: null, previous: { why: "finished", text: PLAN } });
});

test("a decision that was not saved leaves the focus on the button that was pressed", async ({ page, request }) => {
  await plan(request);
  await signIn(page, "admin");
  await openTask(page);
  await page.route(`**/api/projects/*/tasks/${taskId}/answer`, (route) => route.abort());
  await press(page, "Reject").click();

  await expect(card(page)).toContainText("Not saved. Try again.");
  await expect(press(page, "Reject")).toBeFocused();
  expect((await stored()).question.state).toBe("open");
});

test("a rejected plan keeps the task from every machine until somebody sends it back", async ({ page, request }) => {
  await plan(request);
  await signIn(page, "admin");
  await openTask(page);
  await card(page).getByRole("textbox").fill("Too wide: only new invoices.");
  await press(page, "Reject").click();

  await expect(card(page).getByTestId("question-headline")).toHaveText("Rejected");
  expect((await claimWith(request, asWorker)).status()).toBe(204);
  const told = { task: taskId, recipient: MEMBER_ID, title: `E2E Admin rejected the plan for ${TASK_KEY}` };
  await expect.poll(async () => (await db()).collection("notifications").countDocuments(told)).toBe(1);

  await page.reload();
  await press(page, "Move to To Do for a New Plan").click();
  await expect.poll(async () => (await stored()).status).toBe("todo");
  const body = await plan(request, "Only new invoices");
  expect(body.plan).toMatchObject({ approved: null, previous: { why: "rejected", remarks: "Too wide: only new invoices." } });

  await page.reload();
  await expect(card(page).getByTestId("plan-text")).toContainText("Only new invoices");
  await page.getByText("Earlier Questions and Plans (1)").click();
  await expect(page.getByTestId("earlier-questions").getByTestId("plan-verdict")).toContainText("Too wide");
});

test("no machine credential decides on a plan, and none writes one for a run it does not hold", async ({ request }) => {
  await plan(request);
  const handle = await db();
  await handle.collection("oauthclients").insertOne({ clientId: "e2e-plans-app", clientName: "E2E Plans App", redirectUris: [], createdAt: new Date() });
  await handle.collection("oauthtokens").insertOne({
    accessTokenHash: createHash("sha256").update(CONNECTED_APP).digest("hex"), refreshTokenHash: randomUUID(), clientId: "e2e-plans-app",
    user: MEMBER_ID, scope: "mcp", allowedProjects: [], createdAt: new Date(),
    accessExpiresAt: new Date(Date.now() + 3_600_000), refreshExpiresAt: new Date(Date.now() + 86_400_000),
  });
  const app = { ...SAME_ORIGIN, Authorization: `Bearer ${CONNECTED_APP}` };
  const seen = await (await request.get(taskUrl(), { headers: app })).json();
  const decided = { question: seen.question.id, basis: seen.question.plan.basis };

  for (const headers of [ADMIN_AUTH, MEMBER_AUTH, app, asWorker]) {
    for (const verdict of ["approved", "rejected"]) {
      const refused = await request.post(`${taskUrl()}/answer`, { headers, data: { ...decided, verdict } });
      expect(refused.status(), await refused.text()).toBe(403);
    }
  }
  const late = await request.post(`/api/workers/${WORKER_ID}/questions`, {
    headers: asWorker, data: { kind: "plan", question: "Another", basis: decided.basis, taskId, runId: randomUUID() },
  });
  expect(late.status(), await late.text()).toBe(412);
  expect(await stored()).toMatchObject({ status: REVIEW, question: { state: "open", text: PLAN } });
});

test("a worker that knows no plans is never given such an agent, and takes the task once it has another", async ({ request }) => {
  expect((await claimWith(request, withoutPlans)).status()).toBe(204);
  expect((await stored()).execution.attempts).toBe(0);

  await setTask({ agent: OTHER_AGENT });
  const taken = await claimWith(request, withoutPlans);
  expect(taken.status()).toBe(200);
  expect(await taken.json()).not.toHaveProperty("plan");
});

test("a plan is not approved for an agent that would not read it", async ({ page, request }) => {
  await plan(request);
  await setTask({ agent: OTHER_AGENT });
  await signIn(page, "admin");
  await openTask(page);

  await expect(card(page).getByTestId("plan-not-read")).toBeVisible();
  await expect(press(page, "Approve")).toBeDisabled();
  await expect(press(page, "Reject")).toBeEnabled();
});
