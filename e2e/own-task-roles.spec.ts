import { test, expect, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { ADMIN_AUTH, SAME_ORIGIN } from "./api";
import { E2E_MONGODB_URI, GRANT_ID, PROJECT_KEY, SIBLING_TASK_NUMBER, seed } from "./seed";
import { signIn } from "./session";
import { e2eLicence, useLicenceKey } from "./licence-key";

/**
 * BP-1184. A customer on a board reports bugs and corrects or withdraws their own reports, and
 * touches nobody else's. The role is Commenter + Create tasks + Edit their own tasks + Delete
 * their own tasks; the seed's member holds it, and every seed task was created by the admin.
 */

const REPORTER = [
  "project.read",
  "task.comment",
  "task.watch",
  "task.create",
  "task.edit.own",
  "task.delete.own",
];

async function giveMemberRole(roleId: string) {
  await mongoose.connect(E2E_MONGODB_URI);
  try {
    await mongoose.connection.db!.collection("grants").updateOne({ _id: GRANT_ID }, { $set: { relation: roleId } });
  } finally {
    await mongoose.disconnect();
  }
}

async function report(page: Page, title: string): Promise<{ taskNumber: number; status: string }> {
  await page.goto(`/projects/${PROJECT_KEY}`);
  await page.getByRole("button", { name: "New task" }).click();
  const dialog = page.getByRole("dialog", { name: "New Task" });
  await expect(dialog.getByLabel("Title")).toBeVisible();
  await expect(dialog.getByLabel("Status")).toHaveCount(0);
  await expect(dialog.getByLabel("Assignee")).toHaveCount(0);
  await dialog.getByLabel("Title").fill(title);
  const created = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith(`/projects/${PROJECT_KEY}/tasks`) && r.request().method() === "POST"
  );
  await dialog.getByRole("button", { name: "Create Task" }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  return response.json();
}

test.beforeEach(async ({ request }) => {
  await seed();
  await useLicenceKey(request, e2eLicence());
  const role = await request.post("/api/roles", {
    headers: ADMIN_AUTH,
    data: { name: "Client reporter", basedOn: "commenter", permissions: REPORTER },
  });
  expect(role.status(), await role.text()).toBe(201);
  await giveMemberRole(String((await role.json())._id));
});

test.afterEach(async ({ request }) => {
  await useLicenceKey(request, undefined);
});

test("a reporter's new task lands in the backlog, and they edit and delete it there", async ({ page }) => {
  await signIn(page, "member");
  const created = await report(page, "The login button does nothing");
  expect(created.status).toBe("planned");

  await page.goto(`/projects/${PROJECT_KEY}/tasks/${created.taskNumber}`);
  const title = page.getByRole("textbox", { name: "Task title" });
  await expect(title).toBeEditable();
  const saved = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith(`/tasks/${created.taskNumber}`) && r.request().method() === "PUT"
  );
  await title.fill("The login button does nothing on Safari");
  expect((await saved).status()).toBe(200);

  await page.getByRole("button", { name: "Delete task" }).first().click();
  const deleted = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith(`/tasks/${created.taskNumber}`) && r.request().method() === "DELETE"
  );
  await page.getByRole("dialog", { name: "Delete Task" }).getByRole("button", { name: "Delete" }).click();
  expect((await deleted).status()).toBe(200);
});

test("once the reporter's task has left the backlog it can still be edited but no longer deleted", async ({ page }) => {
  await signIn(page, "member");
  const created = await report(page, "Exports time out");

  await page.goto(`/projects/${PROJECT_KEY}/tasks/${created.taskNumber}`);
  await expect(page.getByRole("button", { name: "Delete task" }).first()).toBeVisible();
  const moved = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith(`/tasks/${created.taskNumber}/status`) && r.request().method() === "PATCH"
  );
  await page.getByRole("combobox", { name: "Status" }).first().selectOption({ label: "To Do" });
  expect((await moved).status()).toBe(200);

  await expect(page.getByRole("button", { name: "Delete task" })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Task title" })).toBeEditable();

  const refused = await page.request.delete(`/api/projects/${PROJECT_KEY}/tasks/${created.taskNumber}`, { headers: SAME_ORIGIN });
  expect(refused.status()).toBe(403);
  expect((await refused.json()).error).toBe("A task you created can be deleted only while it is in a backlog column.");
});

test("a reporter sees somebody else's task read-only, and the server refuses its writes", async ({ page }) => {
  await signIn(page, "member");
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`);
  await expect(page.getByRole("textbox", { name: "Task title" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Task title" })).not.toBeEditable();
  await expect(page.getByTestId("status-read-only")).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete task" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Archive task" })).toHaveCount(0);

  const edit = await page.request.put(`/api/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`, {
    headers: SAME_ORIGIN,
    data: { title: "Taken over" },
  });
  expect(edit.status()).toBe(403);
  const remove = await page.request.delete(`/api/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`, { headers: SAME_ORIGIN });
  expect(remove.status()).toBe(403);
});
