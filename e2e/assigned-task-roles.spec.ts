import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { ADMIN_AUTH, SAME_ORIGIN } from "./api";
import {
  E2E_MONGODB_URI,
  FINISHED_TASK_NUMBER,
  GRANT_ID,
  MEMBER_ID,
  OWNER_ID,
  PROJECT_KEY,
  SIBLING_TASK_NUMBER,
  seed,
} from "./seed";
import { signIn } from "./session";
import { e2eLicence, useLicenceKey } from "./licence-key";

/**
 * BP-1185. A contractor works on the tasks in their hands and on nothing else: Commenter + Edit
 * tasks assigned to them. The seed's member holds the role and is handed the sibling task; every
 * seed task was created by the admin, so nothing here is the member's own.
 */

const CONTRACTOR = ["project.read", "task.comment", "task.watch", "task.edit.assigned"];

async function inMongo<T>(work: (db: mongoose.mongo.Db) => Promise<T>): Promise<T> {
  await mongoose.connect(E2E_MONGODB_URI);
  try {
    return await work(mongoose.connection.db!);
  } finally {
    await mongoose.disconnect();
  }
}

async function idOf(taskNumber: number): Promise<string> {
  const task = await inMongo((db) => db.collection("tasks").findOne({ taskNumber }, { projection: { _id: 1 } }));
  return String(task!._id);
}

async function contractorHolding(request: APIRequestContext, taskNumber: number) {
  const role = await request.post("/api/roles", {
    headers: ADMIN_AUTH,
    data: { name: "Contractor", basedOn: "commenter", permissions: CONTRACTOR },
  });
  expect(role.status(), await role.text()).toBe(201);
  const roleId = String((await role.json())._id);
  await inMongo(async (db) => {
    await db.collection("grants").updateOne({ _id: GRANT_ID }, { $set: { relation: roleId } });
    await db.collection("tasks").updateOne({ taskNumber }, { $set: { assignee: MEMBER_ID, assignedBy: OWNER_ID } });
  });
}

async function openTask(page: Page, taskNumber: number): Promise<{ _id: string }> {
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${taskNumber}`);
  await expect(page.getByRole("textbox", { name: "Task title" })).toBeVisible();
  return { _id: await idOf(taskNumber) };
}

const putOn = (id: string) => (r: { url(): string; request(): { method(): string } }) =>
  new URL(r.url()).pathname.endsWith(`/tasks/${id}`) && r.request().method() === "PUT";

test.beforeEach(async ({ request }) => {
  await seed();
  await useLicenceKey(request, e2eLicence());
});

test.afterEach(async ({ request }) => {
  await useLicenceKey(request, undefined);
});

test("a contractor edits the task in their hands and sees every other task read-only", async ({ page, request }) => {
  await contractorHolding(request, SIBLING_TASK_NUMBER);
  await signIn(page, "member");

  const mine = await openTask(page, SIBLING_TASK_NUMBER);
  const title = page.getByRole("textbox", { name: "Task title" });
  await expect(title).toBeEditable();
  await expect(page.getByRole("button", { name: "Delete task" })).toHaveCount(0);
  const saved = page.waitForResponse(putOn(mine._id));
  await title.fill("Free to move, now with a note");
  expect((await saved).status()).toBe(200);

  const theirs = await openTask(page, FINISHED_TASK_NUMBER);
  await expect(page.getByRole("textbox", { name: "Task title" })).not.toBeEditable();
  await expect(page.getByTestId("status-read-only")).toBeVisible();
  const refused = await page.request.put(`/api/projects/${PROJECT_KEY}/tasks/${theirs._id}`, {
    headers: SAME_ORIGIN,
    data: { title: "Taken over" },
  });
  expect(refused.status()).toBe(403);
});

test("handing the task on is the contractor's last edit of it", async ({ page, request }) => {
  await contractorHolding(request, SIBLING_TASK_NUMBER);
  await signIn(page, "member");

  const mine = await openTask(page, SIBLING_TASK_NUMBER);
  const handedOn = page.waitForResponse(putOn(mine._id));
  await page.getByRole("complementary").getByRole("combobox", { name: "Assignee" }).click();
  await page.getByRole("option", { name: /E2E Owner/ }).click();
  expect((await handedOn).status()).toBe(200);

  await expect(page.getByRole("textbox", { name: "Task title" })).not.toBeEditable();
  const after = await page.request.put(`/api/projects/${PROJECT_KEY}/tasks/${mine._id}`, {
    headers: SAME_ORIGIN,
    data: { title: "One more edit" },
  });
  expect(after.status()).toBe(403);
});

test("reassigned by somebody else while the task is open, the contractor's next save is refused", async ({ page, request }) => {
  await contractorHolding(request, SIBLING_TASK_NUMBER);
  await signIn(page, "member");

  const mine = await openTask(page, SIBLING_TASK_NUMBER);
  const title = page.getByRole("textbox", { name: "Task title" });
  await expect(title).toBeEditable();

  const reassigned = await request.put(`/api/projects/${PROJECT_KEY}/tasks/${mine._id}`, {
    headers: ADMIN_AUTH,
    data: { assignee: "owner" },
  });
  expect(reassigned.status()).toBe(200);

  const late = page.waitForResponse(putOn(mine._id));
  await title.fill("Written after it was taken away");
  const refusal = await late;
  expect(refusal.status()).toBe(403);
  expect((await refusal.json()).error).toMatch(/does not let you edit this task/);

  await expect(page.getByRole("textbox", { name: "Task title" })).not.toBeEditable();
  await expect(page.getByText(/does not let you edit this task/).first()).toBeVisible();
  await expect(page.getByText("We couldn’t find this page", { exact: false })).toHaveCount(0);
});
