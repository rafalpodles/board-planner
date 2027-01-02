import { test, expect, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { SAME_ORIGIN } from "./api";
import { clearTheMailbox, db, expectMailFor, giveThemMailboxes, mail } from "./notification-grid";
import {
  ADMIN_ID, ADMIN_USERNAME, GRANT_ID, MEMBER_FULL_NAME, MEMBER_ID, PROJECT_ID, PROJECT_KEY, WORKER_CREDENTIAL, WORKER_ID, seed,
} from "./seed";
import { signIn, signInContext } from "./session";

/**
 * BP-1285. The card a question from an agent has on its task's page, and the one notification it
 * sends. The worker is played over HTTP; everything a person does is done on the screen.
 */

const AGENT = new mongoose.Types.ObjectId();
const BLOCKS = ["question-card-step", "question-card-push"];
const REPO = "https://github.com/e2e-owner/question-card";
const TASK_NUMBER = 3600;
const TASK_KEY = `${PROJECT_KEY}-${TASK_NUMBER}`;
const ADMIN_MAILBOX = "admin-asks@e2e.invalid";
const QUESTION = "Who may read the invoices of a deleted account?\n# **nobody**, or <b>the owners</b>";
const REASON = "The audit page reads the same collection";
const OWNERS = "Only the owners of the organisation, from the audit page and nowhere else";
const NOBODY = "Nobody: delete them together with the account";
const COMMENT = [
  "The execution worker stopped: the agent needs an answer before it can finish.", "",
  "```question", QUESTION, "", `Why it matters: ${REASON}`, "", "Options:", `1. ${OWNERS} (recommended)`, `2. ${NOBODY}`, "```", "",
  "The worktree is kept on the worker host at /tmp/rig.",
].join("\n");
const asWorker = { authorization: `Bearer ${WORKER_CREDENTIAL}`, "x-worker-id": String(WORKER_ID), "x-cp-protocol": "1" };

let taskId: mongoose.Types.ObjectId;
const taskUrl = () => `/api/projects/${PROJECT_ID}/tasks/${taskId}`;

test.beforeEach(async () => {
  await seed();
  await clearTheMailbox();
  await giveThemMailboxes({ [ADMIN_USERNAME]: ADMIN_MAILBOX });
  const handle = await db();
  const block = { description: "", builtIn: false, params: {}, provider: "claude", model: "", fallbackModel: "", prompt: "", gateKind: "", createdAt: new Date(), updatedAt: new Date() };
  await handle.collection("agentblocks").deleteMany({ key: { $in: BLOCKS } });
  await handle.collection("agentblocks").insertMany([
    { ...block, key: BLOCKS[0], kind: "step", name: "Make the Change", prompt: "make the change", capability: "edit", deterministic: false },
    { ...block, key: BLOCKS[1], kind: "step", name: "Push", capability: "read-only", deterministic: true },
  ]);
  await handle.collection("agents").insertOne({
    _id: AGENT, name: "Asks on the card", description: "", scope: "user", owner: ADMIN_ID, project: null, builtIn: false,
    composition: { analysis: [], implementation: [{ key: BLOCKS[0] }], verification: [], delivery: [{ key: BLOCKS[1] }] },
  });
  await handle.collection("projects").updateOne({ _id: PROJECT_ID }, { $set: { repositoryUrl: REPO, repositories: [] }, $unset: { githubRepo: "", gitlabRepo: "" } });
  const identity = new mongoose.Types.ObjectId();
  await handle.collection("users").insertOne({
    _id: identity, username: "worker-question-card", fullName: "rig · worker-question-card", password: await bcrypt.hash("unused-worker-question-card", 4),
    email: "", kind: "machine", role: "member", createdAt: new Date(),
  });
  await handle.collection("workers").updateOne(
    { _id: WORKER_ID },
    { $set: { owner: ADMIN_ID, identity, repos: [{ remote: `${REPO}.git`, path: "/e2e/question-card" }], lastSeenAt: new Date() } }
  );
  await handle.collection("tasks").deleteMany({ project: PROJECT_ID, status: "todo" });
  taskId = new mongoose.Types.ObjectId();
  await handle.collection("tasks").insertOne({
    _id: taskId, project: PROJECT_ID, taskNumber: TASK_NUMBER, title: "Keep the invoices", description: "", priority: "medium", category: "user-story",
    status: "todo", assignee: ADMIN_ID, assignedBy: ADMIN_ID, agent: AGENT, checklist: [], linkedPRs: [], blockedBy: [], relations: [],
    watchers: [MEMBER_ID], customFieldValues: {}, order: 0, createdBy: ADMIN_ID, createdAt: new Date(), updatedAt: new Date(), execution: { attempts: 0 },
  });
});

test.afterEach(async () => {
  const handle = await db();
  await handle.collection("agents").deleteOne({ _id: AGENT });
  await handle.collection("agentblocks").deleteMany({ key: { $in: BLOCKS } });
  await mongoose.disconnect();
});

async function post(request: APIRequestContext, url: string, data: object, status: number) {
  const answer = await request.post(url, { headers: asWorker, data });
  expect(answer.status(), await answer.text()).toBe(status);
  return answer.json();
}

async function claim(request: APIRequestContext) {
  const runId = randomUUID();
  const body = await post(request, `/api/projects/${PROJECT_ID}/tasks/claim`, { runId }, 200);
  expect(body._id).toBe(String(taskId));
  return { runId, body };
}

async function ask(request: APIRequestContext) {
  const { runId } = await claim(request);
  await post(request, `${taskUrl()}/comments`, { body: COMMENT, repeatsQuestion: true }, 201);
  await post(request, `/api/workers/${WORKER_ID}/questions`, {
    kind: "question", question: QUESTION, reason: REASON, options: [OWNERS, NOBODY], recommended: OWNERS,
    step: BLOCKS[0], stepName: "Make the Change", stepIndex: 0, taskId, runId,
  }, 201);
}

const card = (page: Page) => page.getByTestId("question-panel");
const send = (page: Page) => card(page).getByRole("button", { name: "Answer and Continue" });
const openTask = async (page: Page) => {
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${TASK_NUMBER}`);
  await expect(card(page)).toBeVisible();
};

async function asMember(browser: Browser) {
  const context = await browser.newContext();
  await signInContext(context, "member");
  return context;
}

test("one notification leads to the card, an answer sends the task back, and the next run reads it", async ({ page, request }) => {
  const handle = await db();
  const off = { inApp: false, email: false, chat: false };
  await handle.collection("users").updateOne(
    { _id: ADMIN_ID },
    { $set: { notifications: { defaults: { comment_added: { ...off, email: true }, status_changed: off }, projects: [] } } }
  );
  await ask(request);

  await expectMailFor(ADMIN_MAILBOX, "Keep the invoices");
  await signIn(page, "admin");
  await page.goto("/notifications");
  await expect(page.getByText(`An agent needs an answer on ${TASK_KEY}`)).toHaveCount(1);
  expect(await handle.collection("notifications").distinct("type", { task: taskId })).toEqual(["agent_asks"]);
  expect(await handle.collection("notifications").countDocuments({ task: taskId, recipient: MEMBER_ID })).toBe(1);

  await page.getByText(`An agent needs an answer on ${TASK_KEY}`).click();
  await expect(card(page)).toBeVisible();
  expect(await card(page).getByTestId("question-text").textContent()).toBe(QUESTION);
  await expect(card(page).getByTestId("question-reason")).toContainText(REASON);
  await expect(card(page).locator("label").filter({ hasText: OWNERS })).toContainText("Recommended");
  const comment = page.getByText("The execution worker stopped: the agent needs an answer").locator("..");
  await expect(comment).toContainText("Answer above to send the task back to work.");
  await expect(comment).toContainText("The worktree is kept");
  await expect(comment).not.toContainText(REASON);

  await expect(send(page)).toBeDisabled();
  await card(page).getByRole("radio", { name: NOBODY }).focus();
  await page.keyboard.press("Space");
  await card(page).getByRole("textbox").fill("After one last export.");
  await send(page).focus();
  await page.keyboard.press("Enter");

  await expect(card(page).getByTestId("question-answer")).toContainText(NOBODY);
  await expect(card(page).getByTestId("question-answer")).toContainText("After one last export.");
  await expect(card(page).getByTestId("question-headline")).toBeFocused();
  await expect(card(page).getByTestId("question-headline")).toHaveText("Answered");
  expect((await mail()).filter((m) => m.to.includes(ADMIN_MAILBOX))).toHaveLength(1);

  const { body } = await claim(request);
  expect(body.lastQuestion.comments).toMatchObject([{ body: `${NOBODY}\n\nAfter one last export.` }]);

  await page.reload();
  await page.getByText("Earlier Questions from Agents (1)").click();
  await expect(page.getByTestId("earlier-questions").getByTestId("question-answer")).toContainText(NOBODY);
  await expect(card(page)).toHaveCount(0);
});

test("an answer that will start nothing says so", async ({ page, request }) => {
  await ask(request);
  await (await db()).collection("projects").updateOne({ _id: PROJECT_ID }, { $set: { "worker.enabled": false } });

  await signIn(page, "admin");
  await openTask(page);
  await card(page).getByRole("textbox").fill("The owners.");
  await send(page).click();

  await expect(card(page).getByTestId("question-will-not-run")).toHaveText("Nothing will run it yet. See the Agent field in All Details.");
});

test("somebody whose role only reads sees the question and no way to answer", async ({ request, browser }) => {
  await ask(request);
  await (await db()).collection("grants").updateOne({ _id: GRANT_ID }, { $set: { relation: "viewer" } });
  const member = await asMember(browser);
  const page = await member.newPage();
  await openTask(page);

  await expect(card(page).getByTestId("question-options")).toContainText(NOBODY);
  await expect(card(page).getByTestId("question-status")).toHaveText("To answer, you need the right to edit and move tasks.");
  await expect(card(page).getByRole("button")).toHaveCount(0);
  await expect(card(page).getByRole("textbox")).toHaveCount(0);
  await member.close();
});

test("an answer refused because the task was moved keeps its words, and the card leads back", async ({ page, request, browser }) => {
  await ask(request);
  await signIn(page, "admin");
  await openTask(page);
  await card(page).getByRole("textbox").fill("The owners, for ten years.");

  const member = await asMember(browser);
  const moved = await member.request.patch(`${taskUrl()}/status`, { headers: SAME_ORIGIN, data: { status: "planned" } });
  expect(moved.status(), await moved.text()).toBe(200);
  await member.close();
  await send(page).click();

  await expect(card(page)).toHaveAttribute("data-standing", "moved");
  await expect(card(page).getByTestId("question-unsent")).toContainText("The owners, for ten years.");
  await card(page).getByRole("button", { name: /^Move Back to / }).click();
  await expect(card(page).getByRole("textbox")).toHaveValue("The owners, for ten years.");
  await send(page).click();
  await expect(card(page).getByTestId("question-answer")).toContainText("The owners, for ten years.");
});

test("of two people the second is told who answered, and keeps what they wrote", async ({ page, request, browser }) => {
  await ask(request);
  await signIn(page, "admin");
  await openTask(page);
  await card(page).getByRole("textbox").fill("Mine came second.");

  const member = await asMember(browser);
  const theirs = await member.newPage();
  await openTask(theirs);
  await card(theirs).getByRole("radio", { name: OWNERS }).check();
  await send(theirs).click();
  await expect(card(theirs).getByTestId("question-answer")).toBeVisible();
  await member.close();
  await send(page).click();

  await expect(card(page).getByTestId("question-answer")).toContainText(`Answered by ${MEMBER_FULL_NAME}`);
  await expect(card(page).getByTestId("question-status")).toContainText("Not sent: somebody answered first.");
  await expect(card(page).getByTestId("question-unsent")).toContainText("Mine came second.");
});

test("the card fits a phone", async ({ page, request }) => {
  await ask(request);
  await signIn(page, "admin");
  await page.setViewportSize({ width: 375, height: 812 });
  await openTask(page);

  const wide = await card(page).evaluate((panel) => [...panel.querySelectorAll("*")].filter((each) => each.getBoundingClientRect().right > innerWidth).length);
  expect(wide).toBe(0);
  await card(page).getByText(NOBODY).click();
  await send(page).scrollIntoViewIfNeeded();
  await send(page).click();
  await expect(card(page).getByTestId("question-answer")).toContainText(NOBODY);
});
