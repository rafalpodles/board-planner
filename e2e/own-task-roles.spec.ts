import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { ADMIN_AUTH, SAME_ORIGIN } from "./api";
import { E2E_MONGODB_URI, GRANT_ID, PROJECT_KEY, SIBLING_TASK_NUMBER, seed } from "./seed";
import { signIn } from "./session";
import { e2eLicence, useLicenceKey } from "./licence-key";

/**
 * BP-1184. A customer on a board reports bugs and corrects or withdraws their own reports, and
 * touches nobody else's: Commenter + Create tasks + Edit their own tasks + Delete their own
 * tasks. A role that may only file (Commenter + Create tasks) cannot choose where the task lands
 * or who takes it. The seed's member holds the role; every seed task was created by the admin.
 */

const COMMENTER = ["project.read", "task.comment", "task.watch"];
const REPORTER = [...COMMENTER, "task.create", "task.edit.own", "task.delete.own"];
const FILER = [...COMMENTER, "task.create"];

async function giveMember(request: APIRequestContext, name: string, permissions: string[]) {
  const role = await request.post("/api/roles", {
    headers: ADMIN_AUTH,
    data: { name, basedOn: "commenter", permissions },
  });
  expect(role.status(), await role.text()).toBe(201);
  await mongoose.connect(E2E_MONGODB_URI);
  try {
    await mongoose.connection
      .db!.collection("grants")
      .updateOne({ _id: GRANT_ID }, { $set: { relation: String((await role.json())._id) } });
  } finally {
    await mongoose.disconnect();
  }
}

async function openNewTask(page: Page) {
  await page.goto(`/projects/${PROJECT_KEY}`);
  await page.getByRole("button", { name: "New task" }).click();
  const dialog = page.getByRole("dialog", { name: "New Task" });
  await expect(dialog.getByLabel("Title")).toBeVisible();
  return dialog;
}

async function report(page: Page, title: string): Promise<{ _id: string; taskNumber: number }> {
  const dialog = await openNewTask(page);
  await dialog.getByLabel("Title").fill(title);
  const created = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith(`/projects/${PROJECT_KEY}/tasks`) && r.request().method() === "POST"
  );
  await dialog.getByRole("button", { name: "Create Task" }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  return response.json();
}

const onTask = (id: string, method: string, tail = "") => (r: { url(): string; request(): { method(): string } }) =>
  new URL(r.url()).pathname.endsWith(`/tasks/${id}${tail}`) && r.request().method() === method;

test.beforeEach(async ({ request }) => {
  await seed();
  await useLicenceKey(request, e2eLicence());
});

test.afterEach(async ({ request }) => {
  await useLicenceKey(request, undefined);
});

test("a reporter edits and deletes their own task while it is in the backlog", async ({ page, request }) => {
  await giveMember(request, "Client reporter", REPORTER);
  await signIn(page, "member");
  const created = await report(page, "The login button does nothing");

  await page.goto(`/projects/${PROJECT_KEY}/tasks/${created.taskNumber}`);
  const title = page.getByRole("textbox", { name: "Task title" });
  await expect(title).toBeEditable();
  const saved = page.waitForResponse(onTask(created._id, "PUT"));
  await title.fill("The login button does nothing on Safari");
  expect((await saved).status()).toBe(200);

  await page.getByRole("button", { name: "Delete Task" }).first().click();
  const deleted = page.waitForResponse(onTask(created._id, "DELETE"));
  await page.getByRole("dialog", { name: /^Delete [A-Z][A-Z0-9]*-\d+\?$/ }).getByRole("button", { name: "Delete" }).click();
  expect((await deleted).status()).toBe(200);
});

test("once the reporter's task has left the backlog it can still be edited but no longer deleted", async ({ page, request }) => {
  await giveMember(request, "Client reporter", REPORTER);
  await signIn(page, "member");
  const created = await report(page, "Exports time out");

  await page.goto(`/projects/${PROJECT_KEY}/tasks/${created.taskNumber}`);
  await expect(page.getByRole("button", { name: "Delete Task" }).first()).toBeVisible();
  const moved = page.waitForResponse(onTask(created._id, "PATCH", "/status"));
  await page.getByRole("combobox", { name: "Status" }).first().click();
  await page.getByRole("option", { name: "To Do" }).click();
  expect((await moved).status()).toBe(200);

  await expect(page.getByRole("button", { name: "Delete Task" })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Task title" })).toBeEditable();

  const refused = await page.request.delete(`/api/projects/${PROJECT_KEY}/tasks/${created._id}`, { headers: SAME_ORIGIN });
  expect(refused.status()).toBe(403);
  expect((await refused.json()).error).toBe("A task you created can be deleted only while it is in a backlog column.");
});

test("a reporter sees somebody else's task read-only, and the server refuses its writes", async ({ page, request }) => {
  await giveMember(request, "Client reporter", REPORTER);
  await signIn(page, "member");
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`);
  await expect(page.getByRole("textbox", { name: "Task title" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Task title" })).not.toBeEditable();
  await expect(page.getByTestId("status-read-only")).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete Task" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Archive Task" })).toHaveCount(0);

  const edit = await page.request.put(`/api/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`, {
    headers: SAME_ORIGIN,
    data: { title: "Taken over" },
  });
  expect(edit.status()).toBe(403);
  const remove = await page.request.delete(`/api/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`, { headers: SAME_ORIGIN });
  expect(remove.status()).toBe(403);
  expect((await remove.json()).error).toMatch(/does not let you delete this task/);
});

test("somebody who may only file a task is offered no column or assignee, and the server puts it in the backlog", async ({ page, request }) => {
  await giveMember(request, "Bug filer", FILER);
  await signIn(page, "member");
  const dialog = await openNewTask(page);
  await expect(dialog.getByLabel("Status")).toHaveCount(0);
  await expect(dialog.getByLabel("Assignee")).toHaveCount(0);

  const placed = await page.request.post(`/api/projects/${PROJECT_KEY}/tasks`, {
    headers: SAME_ORIGIN,
    data: { title: "Straight to done", status: "done" },
  });
  expect(placed.status()).toBe(201);
  expect((await placed.json()).status).toBe("planned");

  const assigned = await page.request.post(`/api/projects/${PROJECT_KEY}/tasks`, {
    headers: SAME_ORIGIN,
    data: { title: "For the admin", assignee: "admin" },
  });
  expect(assigned.status()).toBe(403);
});
