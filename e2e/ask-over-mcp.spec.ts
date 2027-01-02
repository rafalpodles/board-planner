import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { ADMIN_AUTH, MEMBER_AUTH } from "./api";
import { dropBoardPoll, openPastTheFirstSignal } from "./board-poll";
import { McpSession, type ToolCall } from "./mcp";
import {
  ADMIN_USERNAME, API_TOKEN, E2E_MONGODB_URI, GRANT_ID, MEMBER_API_TOKEN, MEMBER_FULL_NAME, MEMBER_ID, PROJECT_ID, PROJECT_KEY, SOURCE_COLUMN, SPARE_COLUMN,
  seed, storedTask, taskFactory,
} from "./seed";
import { signIn } from "./session";

/**
 * BP-1270. A person's own agent asks on the task it holds and reads the answer there. The agent speaks
 * over /api/mcp; everything a person does is done on the screen.
 */

const NUMBER = 340;
const KEY = `${PROJECT_KEY}-${NUMBER}`;
const DAYS = 3 * 24 * 60 * 60 * 1000;
const QUESTION = "Delete the invoices older than seven years?\n# **now**, or <b>never</b>";
const ASKED = { taskKey: KEY, question: QUESTION, reason: "It cannot be undone", options: ["Delete them", "Keep them"], recommended: "Keep them" };
let taskId: mongoose.Types.ObjectId;

const inStore = async <T>(run: (handle: mongoose.mongo.Db) => Promise<T>): Promise<T> => {
  await mongoose.connect(E2E_MONGODB_URI);
  try {
    return await run(mongoose.connection.db! as never);
  } finally {
    await mongoose.disconnect();
  }
};
const stored = () => inStore((handle) => handle.collection("tasks").findOne({ _id: taskId as never }));
const silentFor = (ms: number) =>
  inStore((handle) => handle.collection("tasks").updateOne({ _id: taskId as never }, { $set: { "hold.renewedAt": new Date(Date.now() - ms) } }));

test.beforeEach(async () => {
  await seed();
  const organisation = (await storedTask(1)).organisation;
  const made = taskFactory(new Date())({ taskNumber: NUMBER, title: "Clear out the archive", status: SPARE_COLUMN.id, assignee: MEMBER_ID, assignedBy: MEMBER_ID, organisation });
  taskId = (await inStore((handle) => handle.collection("tasks").insertOne(made as never))).insertedId as never;
});

async function agent(request: APIRequestContext, token = MEMBER_API_TOKEN) {
  const session = new McpSession(request, token);
  await session.open();
  return session;
}
const accepted = (call: ToolCall) => {
  expect(call.raw.result?.isError ?? false, call.text).toBe(false);
  return call.parsed;
};
const refused = (call: ToolCall) => {
  expect(call.raw.result?.isError ?? false, call.text).toBe(true);
  return call.text;
};

async function asking(request: APIRequestContext) {
  const holder = await agent(request);
  accepted(await holder.callTool("take_task", { taskKey: KEY }));
  const { question } = accepted(await holder.callTool("ask_person", ASKED));
  return { holder, question: question.id as string };
}
const answerOf = async (session: McpSession, question?: string) => session.callTool("get_answer", { taskKey: KEY, ...(question ? { question } : {}) });

const card = (page: Page) => page.getByTestId("question-panel");
const openTask = (page: Page) => page.goto(`/projects/${PROJECT_KEY}/tasks/${NUMBER}`);

test("a person answers an agent's question on the card, and the agent reads what was said and by whom", async ({ page, request }) => {
  const { holder, question } = await asking(request);
  expect(accepted(await answerOf(holder, question))).toMatchObject({ state: "open", next: expect.stringContaining("Nobody has answered yet") });
  expect(refused(await holder.callTool("ask_person", { ...ASKED, question: "And the receipts?" }))).toContain(`has an open question already, ${question}`);

  const told = await inStore((handle) => handle.collection("notifications").find({ task: taskId as never, type: "agent_asks" }).toArray());
  expect(told.map((row) => String(row.recipient))).toContain(String(MEMBER_ID));

  await signIn(page, "member");
  await page.goto("/notifications");
  await page.getByText(`An agent needs an answer on ${KEY}`).click();
  expect(await card(page).getByTestId("question-text").textContent()).toBe(QUESTION);
  await expect(card(page).locator("label").filter({ hasText: "Keep them" })).toContainText("Recommended");
  await expect(card(page).getByRole("button", { name: "Answer and Continue" })).toHaveCount(0);

  await card(page).getByRole("radio", { name: "Keep them" }).check();
  await card(page).getByRole("textbox").fill("The auditor asked for them.");
  await card(page).getByRole("button", { name: "Answer", exact: true }).click();
  await expect(card(page).getByTestId("question-headline")).toHaveText("Answered");

  expect(accepted(await answerOf(holder, question))).toMatchObject({
    state: "answered",
    answer: { option: "Keep them", text: "The auditor asked for them." },
    answeredBy: { username: "member", fullName: MEMBER_FULL_NAME },
  });
  const after = (await stored())!;
  expect([after.status, after.hold.question]).toEqual([SOURCE_COLUMN.id, undefined]);
});

test("an open question keeps the task for days, no session may answer it, and the two hours start with the answer", async ({ page, request }) => {
  const { holder, question } = await asking(request);
  await silentFor(DAYS);

  const other = await agent(request, API_TOKEN);
  expect(refused(await other.callTool("take_task", { taskKey: KEY }))).toContain("waits for a person's answer, so it was not taken");
  expect(refused(await other.callTool("ask_person", ASKED))).toContain(`${KEY} is held by`);
  const answer = `/api/projects/${PROJECT_ID}/tasks/${taskId}/answer`;
  for (const headers of [MEMBER_AUTH, ADMIN_AUTH]) {
    expect((await request.post(answer, { headers, data: { question, text: "Yes, delete them" } })).status()).toBe(403);
  }
  expect((await stored())!.question.state).toBe("open");

  await signIn(page, "admin");
  await openTask(page);
  await card(page).getByText("Delete them").click();
  await card(page).getByRole("button", { name: "Answer", exact: true }).click();
  await expect(card(page).getByTestId("question-headline")).toHaveText("Answered");
  expect(Date.now() - ((await stored())!.hold.renewedAt as Date).getTime()).toBeLessThan(60_000);
  expect(accepted(await answerOf(holder))).toMatchObject({ holding: true, answeredBy: { username: ADMIN_USERNAME } });

  await silentFor(DAYS);
  accepted(await other.callTool("take_task", { taskKey: KEY }));
  expect(accepted(await answerOf(holder))).toMatchObject({ state: "answered", holding: false, next: expect.stringContaining("does not hold the task now") });
});

test("the board shows which task waits for an answer, and taking it back closes the question", async ({ page, request }) => {
  const { holder, question } = await asking(request);
  await silentFor(DAYS);

  await signIn(page, "admin");
  await page.goto(`/projects/${PROJECT_KEY}`);
  await expect(page.getByTestId("card-hold-quiet").filter({ hasText: "Needs an answer" })).toBeVisible();
  await page.getByRole("button", { name: "Views", exact: true }).click();
  await page.getByRole("dialog", { name: "Views" }).getByRole("button", { name: "Now", exact: true }).click();
  await expect(page.locator("table tbody tr").filter({ hasText: "Clear out the archive" }).getByTestId("activity-line")).toContainText("An agent needs an answer");

  await openTask(page);
  await expect(card(page)).toBeVisible();
  await page.getByRole("button", { name: "Take It Back" }).click();
  await expect(page.getByRole("dialog")).toContainText("and its open question");
  await page.getByRole("dialog").getByRole("button", { name: "Take It Back" }).click();
  await expect(card(page).getByTestId("question-headline")).toHaveText("Not answered: the agent stopped waiting");
  await expect(card(page).getByRole("button")).toHaveCount(0);

  expect(accepted(await answerOf(holder, question))).toMatchObject({ state: "closed", next: expect.stringContaining("whoever asked no longer holds it") });
  expect(refused(await holder.callTool("ask_person", ASKED))).toContain(`took ${KEY} back from this session`);
  await page.reload();
  await page.getByText("Earlier Questions from Agents (1)").click();
  await expect(page.getByTestId("earlier-questions")).toContainText("Not answered");
});

test("an open board is told of the question, and of the answer", async ({ page, request }) => {
  const holder = await agent(request);
  accepted(await holder.callTool("take_task", { taskKey: KEY }));
  await dropBoardPoll(page);
  await signIn(page, "admin");
  const asks = page.getByTestId("card-hold-live").filter({ hasText: "Needs an answer" });
  await openPastTheFirstSignal(page, async () => {
    await page.goto(`/projects/${PROJECT_KEY}`);
    await expect(page.getByTestId("card-hold-live")).toBeVisible();
  });
  await expect(asks).toHaveCount(0);

  accepted(await holder.callTool("ask_person", ASKED));
  await expect(asks).toBeVisible({ timeout: 10_000 });

  const answering = await page.context().newPage();
  await openTask(answering);
  await card(answering).getByText("Keep them").click();
  await card(answering).getByRole("button", { name: "Answer", exact: true }).click();
  await expect(card(answering).getByTestId("question-headline")).toHaveText("Answered");
  await expect(asks).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByTestId("card-hold-live")).toBeVisible();
});

test("a session that lost its access to the board cannot read the answer", async ({ request }) => {
  const { holder, question } = await asking(request);
  await inStore((handle) =>
    handle.collection("tasks").updateOne(
      { _id: taskId as never },
      { $set: { "question.state": "answered", "question.answer": { option: "Keep them", text: "A secret", by: MEMBER_ID, at: new Date() } }, $unset: { "hold.question": "" } }
    )
  );
  expect(accepted(await answerOf(holder, question)).state).toBe("answered");

  await inStore((handle) => handle.collection("grants").deleteOne({ _id: GRANT_ID as never }));
  expect(refused(await answerOf(holder, question))).not.toContain("A secret");
  const direct = await request.get(`/api/projects/${PROJECT_ID}/tasks/${taskId}/question?id=${question}`, { headers: MEMBER_AUTH });
  expect([403, 404]).toContain(direct.status());
  expect(await direct.text()).not.toContain("A secret");
});
