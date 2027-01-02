import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { ADMIN_AUTH, SAME_ORIGIN } from "./api";
import {
  ADMIN_ID,
  E2E_MONGODB_URI,
  HELD_TASK_ID,
  HELD_TASK_NUMBER,
  PROJECT_ID,
  PROJECT_KEY,
  SOURCE_COLUMN,
  WORKER_CREDENTIAL,
  WORKER_ID,
  WORKER_NAME,
  seed,
} from "./seed";
import { signIn } from "./session";

/**
 * BP-1278. One run is ended from its task while the machine goes on. The browser is the person and
 * the requests are the machine's own, in the order the worker makes them: it learns of the stop from
 * its heartbeat, comments, and hands the run back by its id.
 */

const RUN_ID = "e2e-run-0001";
const REPO = "https://github.com/e2e/stop-this-run";
const REVIEW = { id: "needs_human_review", label: "Needs Human Review" };

async function db() {
  if (mongoose.connection.readyState === 0) await mongoose.connect(E2E_MONGODB_URI);
  const handle = mongoose.connection.db;
  if (!handle) throw new Error("no database handle");
  return handle;
}

const stored = async () => (await (await db()).collection("tasks").findOne({ _id: HELD_TASK_ID }))!;
const setWorker = async (update: Record<string, unknown>) =>
  (await db()).collection("workers").updateOne({ _id: WORKER_ID }, { $set: update });
const setTask = async (update: Record<string, unknown>) =>
  (await db()).collection("tasks").updateOne({ _id: HELD_TASK_ID }, { $set: update });

test.beforeEach(async () => {
  await seed();
  const identity = new mongoose.Types.ObjectId();
  await (await db()).collection("users").insertOne({
    _id: identity,
    username: "worker-stop-this-run",
    fullName: "rig · worker-stop-this-run",
    password: await bcrypt.hash("unused", 4),
    email: "",
    kind: "machine",
    role: "member",
    createdAt: new Date(),
  });
  // Without a shared repository only the run it holds lets a machine in, and it has to be let in after the run
  await (await db()).collection("projects").updateOne(
    { _id: PROJECT_ID },
    { $set: { repositoryUrl: REPO, repositories: [] }, $unset: { githubRepo: "", gitlabRepo: "" } }
  );
  await setWorker({
    identity,
    owner: ADMIN_ID,
    capabilities: ["stop-run"],
    repos: [{ remote: `${REPO}.git`, path: "/e2e/stop-this-run" }],
  });
});

const asWorker = {
  Authorization: `Bearer ${WORKER_CREDENTIAL}`,
  "X-Worker-Id": String(WORKER_ID),
  "X-CP-Protocol": "1",
};

const heartbeat = (request: APIRequestContext) =>
  request.post(`/api/workers/${WORKER_ID}/heartbeat`, {
    headers: { ...asWorker, "X-CP-Capabilities": "stop-run" },
    data: {},
  });

const handBack = (request: APIRequestContext, stoppedRun = RUN_ID) =>
  request.post(`/api/projects/${PROJECT_ID}/tasks/${HELD_TASK_ID}/release`, { headers: asWorker, data: { stoppedRun } });

const button = (page: Page) => page.getByRole("button", { name: "Stop This Run" });

async function openTask(page: Page) {
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${HELD_TASK_NUMBER}`);
  // The sidebar's Machines list names it too, and before the task has been read
  await expect(page.getByRole("main").getByText(WORKER_NAME).first()).toBeVisible();
}

async function confirm(page: Page) {
  await button(page).click();
  const dialog = page.getByRole("dialog", { name: "Stop This Run?" });
  await expect(dialog).toContainText("Uncommitted work is lost");
  await dialog.getByRole("button", { name: "Stop This Run" }).click();
  return dialog;
}

test("a person stops a run from its task, the machine hands it back, and the page shows it in review", async ({
  page,
  request,
}) => {
  await signIn(page, "admin");
  await openTask(page);
  await expect(await confirm(page)).toBeHidden();

  await expect(page.getByText(/Stopped by .+\. Waiting for/)).toBeVisible();
  await expect(button(page)).toHaveCount(0);
  expect((await stored()).status).toBe(SOURCE_COLUMN.id);

  const beat = await heartbeat(request);
  expect(beat.status(), await beat.text()).toBe(200);
  expect((await beat.json()).stops).toMatchObject([
    { runId: RUN_ID, projectId: String(PROJECT_ID), taskId: String(HELD_TASK_ID) },
  ]);

  const left = "What it had committed is on the branch `tp-1/worker`.";
  const said = await request.post(`/api/projects/${PROJECT_ID}/tasks/${HELD_TASK_ID}/comments`, { headers: asWorker, data: { body: left } });
  expect(said.status(), await said.text()).toBe(201);
  const handed = await handBack(request);
  expect(handed.status(), await handed.text()).toBe(200);
  const task = await stored();
  expect(task.status).toBe(REVIEW.id);
  expect(task.execution.attempts).toBe(0);
  expect(task.execution.runId).toBeUndefined();

  // The page watches the run it stopped: nobody reloads it
  await expect(page.getByText(/Stopped by .+\. Waiting for/)).toHaveCount(0, { timeout: 20_000 });
  await expect(page.getByText(REVIEW.label).first()).toBeVisible();
  await expect(page.getByText(/What it had committed is on the branch/)).toBeVisible();

  const again = await handBack(request);
  expect(again.status()).toBe(412);
  expect((await stored()).execution.attempts).toBe(0);
  expect((await (await heartbeat(request)).json()).stops).toEqual([]);
});

test("a stop pressed on a page that still shows the last run leaves the next one alone", async ({ page }) => {
  await signIn(page, "admin");
  await openTask(page);
  await setTask({ "execution.runId": "e2e-run-0002", "execution.startedAt": new Date() });

  const dialog = await confirm(page);

  await expect(dialog.getByRole("alert")).toContainText("This run has ended and a new one has started");
  expect((await stored()).execution.stop).toBeUndefined();
});

test("a token and the worker itself are refused", async ({ request }) => {
  const path = `/api/projects/${PROJECT_ID}/tasks/${HELD_TASK_ID}/stop`;
  const { startedAt } = (await stored()).execution;

  const token = await request.post(path, { headers: ADMIN_AUTH, data: { startedAt } });
  expect(token.status()).toBe(403);
  expect((await token.json()).error).toContain("needs a person signed in");

  const worker = await request.post(path, { headers: { ...SAME_ORIGIN, ...asWorker }, data: { startedAt } });
  expect([401, 403]).toContain(worker.status());
  expect((await stored()).execution.stop).toBeUndefined();
});

test("an older worker's run keeps the button and says why it cannot be used", async ({ page }) => {
  await setWorker({ capabilities: [] });
  await signIn(page, "admin");
  await openTask(page);

  await expect(button(page)).toBeDisabled();
  await expect(page.getByText(/Update Board Planner Worker on that machine/)).toBeVisible();
});

test("somebody who neither works the task nor owns the machine is not offered it", async ({ page }) => {
  await signIn(page, "member");
  await openTask(page);

  await expect(button(page)).toHaveCount(0);
});
