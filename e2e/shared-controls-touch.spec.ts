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

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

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

/** A tap this far from the middle still lands on the control, on every side at once */
async function takesAFinger(control: Locator) {
  await control.scrollIntoViewIfNeeded();
  return control.evaluate((el, reach) => {
    const box = el.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    return [[0, 0], [-reach, 0], [reach, 0], [0, -reach], [0, reach]].every(([dx, dy]) =>
      el.contains(document.elementFromPoint(x + dx, y + dy))
    );
  }, FINGER / 2 - 2);
}

test("on a phone each chip in the project wizard is removed by its own 44px tap", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await signIn(page);
  await page.goto("/projects/new?by=hand");
  // The field is only wired once React has the page, and the key it derives says that it has
  await expect(async () => {
    await page.getByLabel("Project Name").fill("Touch Targets");
    await expect(page.getByLabel("Project Key")).not.toHaveValue("", { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await page.getByRole("button", { name: /^Next: Workflow/ }).click();
  await page.getByRole("button", { name: /^Next: Task Fields/ }).click();

  const modes = page.getByRole("group", { name: "Categories to start with" });
  await modes.getByRole("button", { name: "Edit" }).click();
  await expect(modes.getByRole("button", { name: "Edit" })).toHaveAttribute("aria-current", "true");

  const removes = page.getByRole("region", { name: "Categories" }).getByRole("button", { name: /^Remove / });
  await expect(removes).toHaveCount(4);
  for (const remove of await removes.all()) {
    expect(await takesAFinger(remove), (await remove.getAttribute("aria-label")) ?? "").toBe(true);
  }

  await page.getByRole("button", { name: "Remove doc" }).click();
  await expect(removes).toHaveCount(3);
  await expect(page.getByRole("button", { name: "Remove doc" })).toHaveCount(0);
});

test("on a phone the PM panel's controls each take a 44px tap", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}`);
  await page.getByRole("button", { name: "Open PM chat" }).click();

  const panel = page.getByTestId("pm-chat-panel");
  await panel.locator('input[type="file"]').setInputFiles(
    ["one.png", "two.png"].map((name) => ({ name, mimeType: "image/png", buffer: PNG }))
  );
  const removes = panel.getByRole("button", { name: "Remove attachment" });
  await expect(removes).toHaveCount(2);
  // The second thumbnail is painted after the first one's button, which hangs over its edge
  for (const remove of await removes.all()) expect(await takesAFinger(remove)).toBe(true);
  await removes.first().click();
  await expect(removes).toHaveCount(1);

  expect(await takesAFinger(panel.getByRole("link", { name: "Open Full Page" }))).toBe(true);
  expect(await takesAFinger(panel.getByRole("button", { name: "Attach an image" }))).toBe(true);
  const close = panel.getByRole("button", { name: "Close PM chat" });
  expect(await takesAFinger(close)).toBe(true);
  await close.click();
  await expect(panel).toHaveCount(0);
});

/** BP-1232. From sm up the hit area was hidden, which left a link-style button its 16px line of text. */
test("on a desktop a link-style button takes a click 24px tall and still reads as text", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`);
  await page.getByRole("tab", { name: /^History/ }).click();

  const showAll = page.locator("#task-panel-history").getByRole("button", { name: /show all \d+ entries/i });
  await expect(showAll).toBeVisible();
  expect((await showAll.boundingBox())!.height).toBeLessThan(24);
  const height = await tappableHeight(showAll);
  expect(height).toBeGreaterThanOrEqual(22);
  expect(height).toBeLessThan(FINGER - 2);
});

test("the Slack mark is drawn in the text colour on the dark theme, not in an aubergine nobody can see", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/settings?section=integrations`);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  const add = page.getByRole("button", { name: "+ Add Integration" });
  const tile = page.getByRole("button", { name: /^Team Channels/ });
  await expect(add.or(tile).first()).toBeVisible();
  if (await add.isVisible()) await add.click();
  await expect(tile).toBeVisible();
  const [mark, text] = await tile.evaluate((el) => [
    getComputedStyle(el.querySelector("svg")!).fill,
    getComputedStyle(el).color,
  ]);
  expect(mark).toBe(text);
});
