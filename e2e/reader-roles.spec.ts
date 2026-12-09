import { test, expect, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { SAME_ORIGIN } from "./api";
import { E2E_MONGODB_URI, GRANT_ID, PROJECT_KEY, SIBLING_TASK_ID, SIBLING_TASK_NUMBER, seed } from "./seed";
import { signIn } from "./session";

/**
 * BP-1180. A viewer reads the board; a commenter reads it, comments and watches. The seed's member
 * is moved to each role and walks the board, a task and the sprints page, and every control that
 * would write something their role is refused must be absent. The member, unchanged, is the
 * control: the same assertions turned around, so a page that simply failed to load cannot pass.
 */

async function grantRole(relation: "viewer" | "commenter" | "member") {
  await mongoose.connect(E2E_MONGODB_URI);
  try {
    await mongoose.connection.db!.collection("grants").updateOne({ _id: GRANT_ID }, { $set: { relation } });
  } finally {
    await mongoose.disconnect();
  }
}

async function openBoard(page: Page) {
  await page.goto(`/projects/${PROJECT_KEY}`);
  await expect(page.getByRole("link", { name: new RegExp(`${PROJECT_KEY}-${SIBLING_TASK_NUMBER}\\b`) }).first()).toBeVisible();
}

async function openTask(page: Page) {
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`);
  await expect(page.getByRole("textbox", { name: "Task title" })).toBeVisible();
}

test.beforeEach(seed);

for (const role of ["viewer", "commenter"] as const) {
  test(`a ${role} sees the board and the task with no control their role refuses`, async ({ page }) => {
    await grantRole(role);
    await signIn(page, "member");

    await openBoard(page);
    await expect(page.getByRole("button", { name: "New task" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Select/ })).toHaveCount(0);
    await expect(page.locator('[draggable="true"]')).toHaveCount(0);
    await expect(page.getByRole("link", { name: "PM agent" })).toHaveCount(0);

    await openTask(page);
    await expect(page.getByTestId("status-read-only")).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Status" })).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "Task title" })).not.toBeEditable();
    await expect(page.getByRole("button", { name: "Duplicate", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Archive task" })).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "Add criterion" })).toHaveCount(0);
    await expect(page.getByRole("combobox", { name: "Assignee" }).first()).toBeDisabled();

    const composer = page.getByRole("textbox", { name: /comment/i });
    const watch = page.getByRole("button", { name: /^Watch/ });
    if (role === "viewer") {
      await expect(composer).toHaveCount(0);
      await expect(watch).toHaveCount(0);
    } else {
      await expect(composer.first()).toBeVisible();
      await expect(watch).toBeVisible();
    }

    await page.goto(`/projects/${PROJECT_KEY}/sprints`);
    await expect(page.getByRole("heading", { name: "Sprints" })).toBeVisible();
    await expect(page.getByRole("button", { name: /New Sprint|Create your first sprint/ })).toHaveCount(0);
  });
}

test("a commenter's comment is posted, and a viewer's attempt is refused by the server", async ({ page }) => {
  await grantRole("commenter");
  await signIn(page, "member");
  await openTask(page);

  const composer = page.getByRole("textbox", { name: /comment/i }).first();
  await composer.fill("Reads well to me");
  const posted = page.waitForResponse((r) => r.url().includes("/comments") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  expect((await posted).status()).toBe(201);

  await grantRole("viewer");
  const refused = await page.request.post(`/api/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_ID}/comments`, {
    headers: SAME_ORIGIN,
    data: { body: "Should not land" },
  });
  expect(refused.status()).toBe(403);
});

test("a member, the control, is offered every one of those controls", async ({ page }) => {
  await signIn(page, "member");

  await openBoard(page);
  await expect(page.getByRole("button", { name: "New task" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Select/ })).toBeVisible();
  await expect(page.locator('[draggable="true"]').first()).toBeVisible();

  await openTask(page);
  await expect(page.getByRole("combobox", { name: "Status" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Task title" })).toBeEditable();
  await expect(page.getByRole("button", { name: "Duplicate", exact: true })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Assignee" }).first()).toBeEnabled();

  await page.goto(`/projects/${PROJECT_KEY}/sprints`);
  await expect(page.getByRole("button", { name: /New Sprint|Create your first sprint/ }).first()).toBeVisible();
});
