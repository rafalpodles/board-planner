import { test, expect, type Locator, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { SAME_ORIGIN } from "./api";
import { dropBoardPoll, openPastTheFirstSignal } from "./board-poll";
import { dragTo } from "./drag";
import {
  E2E_MONGODB_URI,
  HELD_TASK_ID,
  HELD_TASK_KEY,
  PROJECT_ID,
  PROJECT_KEY,
  SIBLING_TASK_KEY,
  SOURCE_COLUMN,
  TARGET_COLUMN,
  WORKER_NAME,
  seed,
  storedTask,
  taskFactory,
} from "./seed";
import { signIn, signInContext } from "./session";

/** BP-1255: each place a person moves a task from says what the done column found missing */

const PROJECT = `/api/projects/${PROJECT_ID}`;
const DONE = "Done";
const UNFINISHED = { number: 321, key: `${PROJECT_KEY}-321`, title: "Not finished yet" };
const EPIC = { number: 322, title: "Holds the unfinished one" };
const OPEN = [{ text: "It works", done: true }, { text: "It is written down", done: false }, { text: "It is announced", done: false }];
const MISSING = "2 acceptance criteria open";
const REASON = "Checked by hand";

async function inDatabase(run: (db: mongoose.mongo.Db) => Promise<unknown>) {
  await mongoose.connect(E2E_MONGODB_URI);
  try {
    await run(mongoose.connection.db! as never);
  } finally {
    await mongoose.disconnect();
  }
}
const checklist = () => OPEN.map((item) => ({ _id: new mongoose.Types.ObjectId(), ...item }));

test.beforeEach(async ({ page }) => {
  await seed();
  const organisation = (await storedTask(1)).organisation;
  await inDatabase(async (db) => {
    const make = taskFactory(new Date());
    const unfinished = new mongoose.Types.ObjectId();
    await db.collection("tasks").insertMany([
      make({ _id: unfinished, taskNumber: UNFINISHED.number, title: UNFINISHED.title, status: TARGET_COLUMN.id, checklist: checklist(), organisation }),
      make({ taskNumber: EPIC.number, title: EPIC.title, status: TARGET_COLUMN.id, relations: [{ task: unfinished, type: "parent_of" }], organisation }),
    ] as never);
    await db.collection("projects").updateOne({ _id: PROJECT_ID as never }, { $max: { taskCounter: EPIC.number } });
  });
  await signIn(page);
  const set = await page.request.put(PROJECT, { headers: SAME_ORIGIN, data: { columnRules: [{ column: "done", rule: "checklist", categories: ["user-story"] }] } });
  expect(set.status(), await set.text()).toBe(200);
});

const column = (page: Page, id: string) => page.getByTestId(`column-${id}`);
const card = (scope: Locator | Page, number: number) => scope.locator(`a[href="/projects/${PROJECT_KEY}/tasks/${number}"]`);
const refused = (page: Page, key = UNFINISHED.key) => page.getByRole("dialog", { name: `${key} Not Moved: 1 Thing Missing` });
const openBoard = async (page: Page) => {
  await page.goto(`/projects/${PROJECT_KEY}`);
  await expect(page.getByText(UNFINISHED.title)).toBeVisible();
};
const overrides = async (page: Page, number: number) => {
  const history = await (await page.request.get(`${PROJECT}/tasks/${(await storedTask(number))._id}/activity`)).json();
  return history.filter(({ action }: { action: string }) => action === "rule_overridden");
};

test("a dropped card goes back and says what is missing, and a reason moves it", async ({ page }) => {
  await openBoard(page);
  await dragTo(page, card(page, UNFINISHED.number), column(page, "done").locator("[data-column-body]"));

  await expect(refused(page).getByRole("listitem")).toHaveText([MISSING]);
  await expect(card(column(page, TARGET_COLUMN.id), UNFINISHED.number)).toBeVisible();
  const anyway = refused(page).getByRole("button", { name: "Move Anyway" });
  await expect(anyway).toBeDisabled();
  await refused(page).getByLabel("Reason").fill(REASON);
  await anyway.click();

  await expect(refused(page)).toHaveCount(0);
  await expect(card(column(page, "done"), UNFINISHED.number)).toBeVisible();
  expect(await overrides(page, UNFINISHED.number)).toMatchObject([{ oldValue: REASON, field: "checklist" }]);

  await page.goto(`/projects/${PROJECT_KEY}/tasks/${UNFINISHED.number}`);
  await page.getByRole("tab", { name: /History/ }).click();
  await expect(page.getByText(new RegExp(`though .*not ticked.*Reason: ${REASON}`))).toBeVisible();
});

test("the card's menu, the list and the task's page say it too", async ({ page }) => {
  const closes = async () => {
    await expect(refused(page).getByRole("listitem")).toHaveText([MISSING]);
    await refused(page).getByRole("button", { name: "Cancel" }).click();
    await expect(refused(page)).toHaveCount(0);
  };
  const picks = async (name: string) => {
    await page.getByRole("combobox", { name, exact: true }).click();
    await page.getByRole("option", { name: DONE, exact: true }).click();
  };

  await openBoard(page);
  await card(page, UNFINISHED.number).click({ button: "right" });
  await page.getByTestId("task-context-menu").getByRole("button", { name: DONE, exact: true }).click();
  await closes();

  await page.getByRole("button", { name: "List", exact: true }).click();
  await picks(`Status for ${UNFINISHED.key}: ${UNFINISHED.title}`);
  await closes();

  await page.goto(`/projects/${PROJECT_KEY}/tasks/${UNFINISHED.number}`);
  await picks("Status");
  await closes();

  await page.goto(`/projects/${PROJECT_KEY}/tasks/${EPIC.number}`);
  await page.getByRole("combobox", { name: new RegExp(`^Status of ${UNFINISHED.key}`) }).click();
  await page.getByRole("option", { name: DONE, exact: true }).click();
  await closes();

  expect((await storedTask(UNFINISHED.number)).status).toBe(TARGET_COLUMN.id);
});

test("criteria ticked a moment before the move count", async ({ page }) => {
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${UNFINISHED.number}`);
  for (const { text, done } of OPEN) if (!done) await page.getByRole("checkbox", { name: text, exact: true }).click();
  await page.getByRole("combobox", { name: "Status", exact: true }).click();
  await page.getByRole("option", { name: DONE, exact: true }).click();

  await expect.poll(async () => (await storedTask(UNFINISHED.number)).status).toBe("done");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await overrides(page, UNFINISHED.number)).toEqual([]);
});

test("a member is told what is missing and offered no way past it", async ({ page }) => {
  await signIn(page, "member");
  await openBoard(page);
  await card(page, UNFINISHED.number).click({ button: "right" });
  await page.getByTestId("task-context-menu").getByRole("button", { name: DONE, exact: true }).click();

  await expect(refused(page).getByRole("listitem")).toHaveText([MISSING]);
  await expect(refused(page).getByLabel("Reason")).toHaveCount(0);
  await expect(refused(page).getByRole("button", { name: "Move Anyway" })).toHaveCount(0);
});

test("a bulk move names each refused task and why, and moves the rest", async ({ page }) => {
  await openBoard(page);
  await page.getByTitle("Select multiple tasks, then right-click one of them").click();
  for (const key of [SIBLING_TASK_KEY, HELD_TASK_KEY, UNFINISHED.key]) await page.getByLabel(`Select ${key}`, { exact: true }).click();
  await card(page, UNFINISHED.number).click({ button: "right" });
  await page.getByTestId("task-context-menu").getByRole("button", { name: DONE, exact: true }).click();

  const said = page.getByRole("dialog", { name: "Moved 1 of 3 Tasks" });
  await expect(said.getByRole("listitem")).toHaveCount(2);
  await expect(said.getByRole("listitem").filter({ hasText: UNFINISHED.key })).toContainText(MISSING);
  await expect(said.getByRole("listitem").filter({ hasText: HELD_TASK_KEY })).toContainText(`Running on ${WORKER_NAME}`);
  expect((await storedTask(3)).status).toBe("done");
});

test("a held task that fails a rule asks two questions, and one click answers one of them", async ({ page }) => {
  await inDatabase((db) => db.collection("tasks").updateOne({ _id: HELD_TASK_ID as never }, { $set: { checklist: checklist() } }));
  await openBoard(page);
  await card(column(page, SOURCE_COLUMN.id), 1).click({ button: "right" });
  await page.getByTestId("task-context-menu").getByRole("button", { name: DONE, exact: true }).click();

  const held = page.getByRole("dialog", { name: "This Task Is Being Executed" });
  await expect(held).toContainText(`${HELD_TASK_KEY} is running on ${WORKER_NAME}. Its work will be lost.`);
  await held.getByRole("button", { name: "Move Anyway" }).click();
  await expect(refused(page, HELD_TASK_KEY)).toBeVisible();
  await expect(held).toHaveCount(0);
  const between = await storedTask(1);
  expect(between.status).toBe(SOURCE_COLUMN.id);
  expect((between.execution as { runId?: string }).runId).toBeTruthy();

  await refused(page, HELD_TASK_KEY).getByLabel("Reason").fill(REASON);
  await refused(page, HELD_TASK_KEY).getByRole("button", { name: "Move Anyway" }).click();
  await expect(card(column(page, "done"), 1)).toBeVisible();
  expect(await overrides(page, 1)).toHaveLength(1);
});

test("a task created straight in done says what is missing over its form, on a phone too", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await openBoard(page);
  await page.getByRole("button", { name: "New Task" }).click();
  const form = page.getByRole("dialog", { name: "New Task" });
  await form.getByLabel("Title").fill("Straight in");
  await form.getByLabel("Category").selectOption("user-story");
  await form.getByLabel("Status").selectOption("done");
  await form.getByPlaceholder("Add criterion").fill("It works");
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await form.getByRole("button", { name: "Create Task" }).click();

  const said = page.getByRole("dialog", { name: "Not Created: 1 Thing Missing" });
  await expect(said.getByRole("listitem")).toHaveText(["1 acceptance criterion open"]);
  await said.getByLabel("Reason").fill(REASON);
  await expect(said.getByRole("button", { name: "Create Anyway" })).toBeInViewport();
  await said.getByRole("button", { name: "Create Anyway" }).click();

  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await overrides(page, EPIC.number + 1)).toMatchObject([{ oldValue: REASON }]);
});

test("an open board shows a move somebody else made past the rules, without its poll (BP-1284)", async ({ page, browser }) => {
  const watching = await browser.newContext();
  await signInContext(watching, "member");
  const board = await watching.newPage();
  await dropBoardPoll(board);
  await openPastTheFirstSignal(board, () => openBoard(board));

  const task = `${PROJECT}/tasks/${(await storedTask(UNFINISHED.number))._id}/status`;
  const moved = await page.request.patch(task, { headers: SAME_ORIGIN, data: { status: "done", overrideReason: REASON } });
  expect(moved.status(), await moved.text()).toBe(200);
  await expect(card(column(board, "done"), UNFINISHED.number)).toBeVisible({ timeout: 10_000 });
  await watching.close();
});
