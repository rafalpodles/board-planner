import { test, expect, type Page } from "@playwright/test";
import { PROJECT_KEY, PROJECT_NAME, TARGET_COLUMN, seed } from "./seed";
import { signInThroughForm } from "./session";
import { dragTo } from "./drag";

/**
 * BP-1088. Every other group runs `next dev`, so minification, tree-shaking, the server/client
 * bundle split, prerendered pages and the standalone server the image ships reach a browser only
 * here: the production-build job runs this spec against `node server.js`. One person's ordinary
 * day, each step through the screen and each write confirmed by the server's answer.
 */

test.beforeEach(seed);

const BOARD = `/projects/${PROJECT_KEY}`;
const TITLE = "Core journey task";
const COMMENT = "Core journey comment";
const RENAMED = `${PROJECT_NAME} renamed`;

function answered(page: Page, method: string, path: RegExp) {
  return page.waitForResponse(
    (r) => r.request().method() === method && path.test(new URL(r.url()).pathname)
  );
}

async function createTask(page: Page): Promise<number> {
  await page.getByRole("button", { name: "New task" }).click();
  const modal = page.getByRole("dialog", { name: "New Task" });
  await expect(modal.getByPlaceholder("Describe what you need")).toBeVisible();
  await modal.getByLabel("Title").fill(TITLE);

  const created = answered(page, "POST", /^\/api\/projects\/[^/]+\/tasks$/);
  await modal.getByRole("button", { name: "Create Task" }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  const { taskNumber } = (await response.json()) as { taskNumber: number };
  await expect(modal).toBeHidden();
  return taskNumber;
}

test("a person signs in, works a task on the board, saves a setting and signs out", async ({ page }) => {
  await signInThroughForm(page);

  await page.goto(BOARD);
  await expect(page.getByRole("heading", { name: PROJECT_NAME })).toBeVisible();

  const taskNumber = await createTask(page);
  const card = page.locator(`[data-column-body] a[href="${BOARD}/tasks/${taskNumber}"]`);
  await expect(card).toContainText(TITLE);

  const target = page.getByTestId(`column-${TARGET_COLUMN.id}`);
  const moved = answered(page, "PUT", /^\/api\/projects\/[^/]+\/tasks\/[^/]+$/);
  await dragTo(page, card, target.locator("[data-column-body]"));
  expect((await moved).ok()).toBe(true);
  await page.reload();
  await expect(target.locator(`a[href="${BOARD}/tasks/${taskNumber}"]`)).toBeVisible();

  await target.locator(`a[href="${BOARD}/tasks/${taskNumber}"]`).click();
  await expect(page).toHaveURL(new RegExp(`${BOARD}/tasks/${taskNumber}$`));
  await expect(page.getByRole("dialog").getByRole("textbox", { name: "Task title" })).toHaveValue(TITLE);

  const box = page.getByRole("textbox", { name: "Write a comment, @mention someone" });
  await box.fill(COMMENT);
  const commented = answered(page, "POST", /\/tasks\/[^/]+\/comments$/);
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  expect((await commented).ok()).toBe(true);
  await page.reload();
  await expect(page.getByRole("tabpanel", { name: /Comments/ }).getByText(COMMENT)).toBeVisible();

  await page.goto(`${BOARD}/settings`);
  await page.getByLabel("Project name").fill(RENAMED);
  const saved = answered(page, "PUT", /^\/api\/projects\/[^/]+$/);
  await page.getByRole("button", { name: "Save Changes" }).click();
  expect((await saved).status()).toBe(200);
  await page.reload();
  await expect(page.getByLabel("Project name")).toHaveValue(RENAMED);

  await page.getByRole("button", { name: /^Account menu:/ }).click();
  await page.getByRole("button", { name: "Sign Out" }).click();
  await expect(page).toHaveURL(/\/login/);
  await page.goto(BOARD);
  await expect(page).toHaveURL(/\/login/);
});
