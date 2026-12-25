import { test, expect, type Locator } from "@playwright/test";
import { db } from "./notification-grid";
import { PROJECT_ID, PROJECT_KEY, SIBLING_TASK_NUMBER, seed } from "./seed";
import { signIn } from "./session";

/**
 * BP-1231. Three controls a person could see and not press: the comment's Post button under the PM
 * launcher on a tablet, the launcher over the open drawer's scrim on a phone, and the first and last
 * column dots of a wide board, off either edge. What a tap reaches is asked of the browser.
 */

const PHONE = { width: 375, height: 812 };
const TABLET = { width: 768, height: 1024 };

test.beforeEach(seed);

const takesATapAtItsCentre = (control: Locator) =>
  control.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  });

test("on a tablet the comment's Post button and the PM launcher each keep their own tap", async ({ page }) => {
  await page.setViewportSize(TABLET);
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`);

  const post = page.getByRole("button", { name: "Post comment" });
  const launcher = page.getByTestId("pm-chat-launcher");
  await expect(launcher).toBeVisible();
  // A disabled button takes no pointer, so the browser would name what is behind it. Retried: a fill
  // before React has the page is dropped
  await expect(async () => {
    await page.getByLabel("Add a comment").fill("a draft");
    await expect(post).toBeEnabled({ timeout: 1_000 });
  }).toPass();

  expect(await takesATapAtItsCentre(post)).toBe(true);
  expect(await takesATapAtItsCentre(launcher)).toBe(true);
  const postBox = (await post.boundingBox())!;
  const launcherBox = (await launcher.boundingBox())!;
  expect(launcherBox.y + launcherBox.height).toBeLessThanOrEqual(postBox.y);
});

test("on a phone the open drawer's scrim covers the PM launcher, and gives it back", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}`);

  const launcher = page.getByTestId("pm-chat-launcher");
  await expect(launcher).toBeVisible();
  expect(await takesATapAtItsCentre(launcher)).toBe(true);
  const { x, y, width, height } = (await launcher.boundingBox())!;

  const drawer = page.getByRole("dialog");
  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect.poll(async () => (await drawer.boundingBox())?.x).toBe(0);
  expect(await takesATapAtItsCentre(launcher)).toBe(false);

  await page.mouse.click(x + width / 2, y + height / 2);
  await expect(drawer).toHaveCount(0);
  await expect(page.getByTestId("pm-chat-panel")).toHaveCount(0);
  expect(await takesATapAtItsCentre(launcher)).toBe(true);
});

test("on a phone every dot of a nine-column board is on the screen and opens its column", async ({ page }) => {
  const columns = Array.from({ length: 9 }, (_, i) => ({
    id: `stage_${i + 1}`,
    label: `Stage ${i + 1}`,
    color: "#3b82f6",
    role: i === 0 ? "backlog" : i === 8 ? "done" : "active",
    order: i,
    triggersPmReview: false,
  }));
  const database = await db();
  await database.collection("projects").updateOne({ _id: PROJECT_ID }, { $set: { columns } });
  await database.collection("tasks").updateMany({ project: PROJECT_ID }, { $set: { status: "stage_1" } });

  await page.setViewportSize(PHONE);
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}`);

  const dots = page.getByRole("group", { name: "Board columns" }).getByRole("button");
  await expect(dots).toHaveCount(9);
  for (const dot of await dots.all()) {
    const box = (await dot.boundingBox())!;
    const name = (await dot.getAttribute("aria-label"))!;
    expect(box.x, `${name} starts on the screen`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `${name} ends on it`).toBeLessThanOrEqual(PHONE.width);
    expect(await takesATapAtItsCentre(dot), name).toBe(true);
  }

  for (const label of ["Stage 9", "Stage 1"]) {
    await page.getByRole("button", { name: `Show ${label}`, exact: true }).click();
    await expect(page.getByRole("heading", { name: label, exact: true })).toBeInViewport({ ratio: 1 });
  }
});
