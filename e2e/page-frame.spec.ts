import { test, expect, type Locator, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { ADMIN_ID, DECOY_TASK_TITLE, E2E_MONGODB_URI, MEMBER_ID, PROJECT_ID, PROJECT_KEY, seed } from "./seed";
import { signIn } from "./session";
import { expectNoHorizontalPageScroll } from "./reachable";

/**
 * BP-1213. A page's header spans the whole main column, the content under it sits on one
 * content width and on the header's own 24px gutter, and Search and Notifications draw their
 * results as one row: key, status, title, trailing meta.
 */

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const CONTENT_NARROW = 768;
const CONTENT_DEFAULT = 1152;
const CONTENT_WIDE = 1280;

const UNREAD = `${PROJECT_KEY}-3 assigned to you`;
const READ = `${PROJECT_KEY}-2 moved to review`;

async function seedNotifications() {
  const dbName = new URL(E2E_MONGODB_URI.replace(/^mongodb/, "http")).pathname.slice(1);
  if (!dbName.endsWith("_e2e")) throw new Error(`Refusing to touch database "${dbName}"`);
  await mongoose.connect(E2E_MONGODB_URI);
  try {
    const now = Date.now();
    const row = (title: string, read: boolean, ago: number) => ({
      recipient: ADMIN_ID,
      type: "task_assigned",
      project: PROJECT_ID,
      actor: MEMBER_ID,
      title,
      body: "",
      read,
      inApp: true,
      createdAt: new Date(now - ago),
      updatedAt: new Date(now - ago),
    });
    await mongoose.connection.db!.collection("notifications").insertMany([
      row(UNREAD, false, 0),
      row(READ, true, 60_000),
    ]);
  } finally {
    await mongoose.disconnect();
  }
}

test.beforeEach(seed);

async function box(locator: Locator) {
  const b = await locator.boundingBox();
  if (!b) throw new Error("not rendered");
  return b;
}

/** The main column's inner width: what a header that spans it is as wide as */
async function mainInnerWidth(page: Page): Promise<number> {
  return page.locator("#main-content").evaluate((el) => {
    const style = getComputedStyle(el);
    return el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  });
}

async function expectFrame(page: Page, firstContent: Locator, cap: number) {
  const header = page.locator("#main-content header").first();
  expect((await box(header)).width).toBeCloseTo(await mainInnerWidth(page), 0);

  const title = await box(header.locator("h1"));
  const content = await box(firstContent);
  expect(content.x, "the content starts on the header's gutter").toBeCloseTo(title.x, 0);
  expect(content.width).toBeLessThanOrEqual(cap);
}

const pages = [
  {
    name: "search",
    path: "/search?q=review",
    first: (page: Page) => page.locator("#main-content form"),
    landmark: (page: Page) => page.locator("#main-content").getByText(DECOY_TASK_TITLE),
    cap: CONTENT_NARROW,
  },
  {
    name: "notifications",
    path: "/notifications",
    first: (page: Page) => page.getByRole("link", { name: new RegExp(UNREAD) }),
    landmark: (page: Page) => page.getByRole("link", { name: new RegExp(UNREAD) }),
    cap: CONTENT_NARROW,
  },
  {
    name: "projects",
    path: "/projects",
    first: (page: Page) => page.locator("#main-content").getByRole("link", { name: new RegExp(PROJECT_KEY) }).first(),
    landmark: (page: Page) => page.getByRole("heading", { name: "Projects", level: 1 }),
    cap: CONTENT_DEFAULT,
  },
  ...["Dashboard", "Insights"].map((title) => ({
    name: title.toLowerCase(),
    path: `/projects/${PROJECT_KEY}/${title.toLowerCase()}`,
    first: (page: Page) => page.locator("#main-content > header + div > div"),
    landmark: (page: Page) => page.getByRole("heading", { name: title, level: 1 }),
    cap: CONTENT_WIDE,
  })),
];

for (const target of pages) {
  test(`${target.name}: the header spans the main column and the content sits on its gutter`, async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    if (target.name === "notifications") await seedNotifications();
    await signIn(page);
    await page.goto(target.path);
    await expect(target.landmark(page)).toBeVisible();

    await expectFrame(page, target.first(page), target.cap);
  });
}

test("search: a narrow page's content takes the narrow width, not the whole column", async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await signIn(page);
  await page.goto("/search");
  await expect(page.getByRole("textbox", { name: "Search tasks and projects" })).toBeVisible();

  expect((await box(page.locator("#main-content form"))).width).toBeCloseTo(CONTENT_NARROW, 0);
});

/** The row's own parts, in the order they are drawn left to right */
async function partsInOrder(row: Locator) {
  const parts = row.locator(":scope > span");
  const count = await parts.count();
  const drawn: { text: string; x: number; y: number }[] = [];
  for (let i = 0; i < count; i++) {
    const b = await box(parts.nth(i));
    drawn.push({ text: (await parts.nth(i).innerText()).trim(), x: b.x, y: b.y + b.height / 2 });
  }
  return drawn.sort((a, b) => a.x - b.x);
}

test("search: a task row reads key, status, title, priority", async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await signIn(page);
  await page.goto("/search?q=review");

  const row = page.locator("#main-content").getByRole("link", { name: new RegExp(DECOY_TASK_TITLE) });
  await expect(row).toBeVisible();

  const parts = await partsInOrder(row);
  expect(parts.map((p) => p.text)).toHaveLength(4);
  expect(parts[0].text).toMatch(new RegExp(`^${PROJECT_KEY}-\\d+$`));
  expect(parts[2].text).toBe(DECOY_TASK_TITLE);
  // One line on a desktop
  for (const part of parts) expect(part.y).toBeCloseTo(parts[0].y, -1);
});

test("notifications: rows are the same bordered row, and only the unread one has the dot and the strong title", async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await seedNotifications();
  await signIn(page);
  await page.goto("/notifications");

  const unread = page.getByRole("link", { name: new RegExp(UNREAD) });
  const read = page.getByRole("link", { name: new RegExp(READ) });
  await expect(unread).toBeVisible();
  await expect(read).toBeVisible();

  const keyAt: number[] = [];
  for (const row of [unread, read]) {
    const parts = await partsInOrder(row);
    const key = parts.find((p) => p.text === PROJECT_KEY);
    expect(key, "the row leads with its board's key").toBeTruthy();
    keyAt.push(key!.x);
    const border = await row.evaluate((el) => getComputedStyle(el).borderTopWidth);
    expect(border).toBe("1px");
  }
  expect(keyAt[1], "a read row's key lines up with an unread one's").toBeCloseTo(keyAt[0], 0);

  await expect(unread.locator("span.rounded-full")).toHaveCount(1);
  await expect(read.locator("span.rounded-full")).toHaveCount(0);

  const weight = (row: Locator, title: string) =>
    row.getByText(title, { exact: true }).evaluate((el) => getComputedStyle(el).fontWeight);
  expect(await weight(unread, UNREAD)).toBe("500");
  expect(await weight(read, READ)).toBe("400");
});

test("on a phone a result's title takes its own line under key and status", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await signIn(page);
  await page.goto("/search?q=review");

  const row = page.locator("#main-content").getByRole("link", { name: new RegExp(DECOY_TASK_TITLE) });
  await expect(row).toBeVisible();

  const key = await box(row.getByText(new RegExp(`^${PROJECT_KEY}-\\d+$`)));
  const title = await box(row.getByText(DECOY_TASK_TITLE, { exact: true }));
  expect(title.y).toBeGreaterThanOrEqual(key.y + key.height);
  expect(title.x).toBeCloseTo(key.x, 0);
  await expectNoHorizontalPageScroll(page);
});
