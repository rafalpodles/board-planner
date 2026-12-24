import { test, expect, type Locator } from "@playwright/test";
import { db } from "./notification-grid";
import { ADMIN_ID, PROJECT_KEY, SIBLING_TASK_ID, SIBLING_TASK_NUMBER, seed } from "./seed";
import { signIn } from "./session";

/**
 * BP-1222. A finger needs 44px. An icon button grows to it; a button that looks like a link keeps the
 * height of its text and widens only what a finger can hit, which nothing but the browser can measure.
 */

const PHONE = { width: 375, height: 812 };
const FINGER = 44;

/** How far up and down from the middle of the control a tap still reaches it */
async function tappableHeight(control: Locator) {
  await control.scrollIntoViewIfNeeded();
  return control.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const middle = box.top + box.height / 2;
    const reaches = (y: number) => el.contains(document.elementFromPoint(x, y));
    let above = 0;
    let below = 0;
    while (above < 60 && reaches(middle - above - 1)) above++;
    while (below < 60 && reaches(middle + below + 1)) below++;
    return above + below;
  });
}

test.beforeEach(async () => {
  await seed();
  await (await db()).collection("activitylogs").insertMany(
    Array.from({ length: 8 }, (_, i) => ({
      task: SIBLING_TASK_ID,
      user: ADMIN_ID,
      action: "updated",
      field: "priority",
      oldValue: i % 2 ? "high" : "low",
      newValue: i % 2 ? "low" : "high",
      customField: false,
      fieldType: "",
      createdAt: new Date(Date.now() - i * 3_600_000),
    }))
  );
});

test("on a phone a link-style button takes a tap 44px tall and still reads as text", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`);
  await page.getByRole("tab", { name: /^History/ }).click();

  const showAll = page.locator("#task-panel-history").getByRole("button", { name: /show all \d+ entries/i });
  await expect(showAll).toBeVisible();
  expect((await showAll.boundingBox())!.height).toBeLessThan(24);
  expect(await tappableHeight(showAll)).toBeGreaterThanOrEqual(FINGER - 2);

  await showAll.click();
  await expect(page.locator("#task-panel-history").getByRole("button", { name: /show less/i })).toBeVisible();
});

test("a dialog's close button is 44px square on a phone, and closes it", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`);
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("option", { name: /delete task/i }).click();

  const dialog = page.getByRole("dialog");
  const close = dialog.getByRole("button", { name: "Close dialog" });
  await expect(close).toBeVisible();
  const box = (await close.boundingBox())!;
  expect([box.width, box.height]).toEqual([FINGER, FINGER]);

  await close.click();
  await expect(dialog).toHaveCount(0);
});
