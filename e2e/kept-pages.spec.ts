import { test, expect, type Page } from "@playwright/test";
import { RUN_AGAINST_PRODUCTION_BUILD } from "../playwright.config";
import {
  ADMIN_ID,
  HELD_TASK_ID,
  PROJECT_KEY,
  SECOND_PROJECT_KEY,
  SECOND_PROJECT_NAME,
  SIBLING_TASK_ID,
  SIBLING_TASK_NUMBER,
  SIBLING_TASK_TITLE,
  SOURCE_COLUMN,
  seed,
  seedSecondProject,
  setTaskRow,
} from "./seed";
import { signIn } from "./session";

/** A page already visited in this tab is drawn again without being fetched (BP-1238). */

test.skip(!RUN_AGAINST_PRODUCTION_BUILD, "next dev prefetches no route, so there these clicks ask for the page");

const BOARD = `/projects/${PROJECT_KEY}`;
const card = (page: Page) => page.getByTestId(`column-${SOURCE_COLUMN.id}`).getByText(SIBLING_TASK_TITLE);
const sidebarLink = (page: Page, href: string) => page.locator(`a[href="${href}"]`).first();

test.beforeEach(async ({ page }) => {
  await seed();
  await seedSecondProject();
  await setTaskRow(HELD_TASK_ID, { execution: null });
  await setTaskRow(SIBLING_TASK_ID, { assignee: ADMIN_ID });
  await signIn(page);
});

async function leaveForTheOtherBoard(page: Page) {
  await sidebarLink(page, `/projects/${SECOND_PROJECT_KEY}`).click();
  await expect(page.getByRole("heading", { name: SECOND_PROJECT_NAME })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
}

for (const [when, minutes] of [
  ["at once", 0],
  ["half an hour later", 30],
] as const) {
  test(`a sidebar click back to a board, ${when}, does not wait for its page`, async ({ page }) => {
    await page.clock.install();
    await page.goto(BOARD);
    await expect(card(page)).toBeVisible();
    await leaveForTheOtherBoard(page);
    await setTaskRow(SIBLING_TASK_ID, { title: "Renamed while away" });
    await page.clock.fastForward(minutes * 60_000);

    // Left unanswered, so a click that needs the page never gets past it
    await page.route(
      (url) => url.pathname === BOARD,
      () => {}
    );
    await sidebarLink(page, BOARD).click();

    await expect(page.getByText("Renamed while away"), "the click waited for the page").toBeVisible();
    await expect(page).toHaveURL(new RegExp(`${BOARD}$`));
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });
}

test("a kept task is the window over the board and the page from elsewhere, each time it is opened", async ({ page }) => {
  const title = page.getByLabel("Task title");
  const dialog = page.getByRole("dialog");
  const taskUrl = new RegExp(`${BOARD}/tasks/${SIBLING_TASK_NUMBER}$`);
  await page.goto(BOARD);

  for (let time = 0; time < 2; time++) {
    await card(page).click();
    await expect(dialog.getByLabel("Task title")).toHaveValue(SIBLING_TASK_TITLE);
    await expect(page).toHaveURL(taskUrl);
    await page.getByRole("button", { name: "Close task" }).click();
    await expect(card(page)).toBeVisible();
    await expect(dialog).toHaveCount(0);

    await sidebarLink(page, "/my-tasks").click();
    await expect(page).toHaveURL(/\/my-tasks$/);
    await page.getByText(SIBLING_TASK_TITLE).first().click();
    await expect(page).toHaveURL(taskUrl);
    await expect(title).toHaveValue(SIBLING_TASK_TITLE);
    await expect(dialog).toHaveCount(0);

    await sidebarLink(page, BOARD).click();
    await expect(card(page)).toBeVisible();
    await expect(dialog).toHaveCount(0);
  }
});

for (const [exit, leave] of [
  ["the link out", (page: Page) => page.getByRole("link", { name: "Go to Projects" }).click()],
  ["Back", (page: Page) => page.goBack()],
] as const) {
  test(`a page whose code failed to load is not kept broken after leaving it by ${exit}`, async ({ page }) => {
    const insights = `${BOARD}/insights`;
    const failure = page.getByTestId("error-boundary");
    await page.goto(BOARD);
    await expect(card(page)).toBeVisible();

    await page.route(/\/_next\/static\/chunks\/.*\.js/, (route) => route.abort());
    await sidebarLink(page, insights).click();
    await expect(failure).toContainText("Failed to load chunk");
    await page.unrouteAll({ behavior: "ignoreErrors" });

    await leave(page);
    await expect(failure).toHaveCount(0);
    if (exit === "the link out") await sidebarLink(page, BOARD).click();
    await expect(card(page)).toBeVisible();
    await sidebarLink(page, insights).click();

    await expect(page.getByRole("heading", { name: "Insights", exact: true })).toBeVisible();
    await expect(failure).toHaveCount(0);
  });
}

test("Back from a page whose code failed to load shows the board with no network, and the page once it returns", async ({
  page,
  context,
}) => {
  const failure = page.getByTestId("error-boundary");
  await page.goto(BOARD);
  await expect(card(page)).toBeVisible();
  await page.route(/\/_next\/static\/chunks\/.*\.js/, (route) => route.abort());
  await sidebarLink(page, `${BOARD}/insights`).click();
  await expect(failure).toContainText("Failed to load chunk");
  await page.unrouteAll({ behavior: "ignoreErrors" });

  await context.setOffline(true);
  await page.goBack();
  await expect(card(page)).toBeVisible();
  await page.waitForTimeout(1_500);
  await expect(card(page), "the browser's own offline page took the board's place").toBeVisible({ timeout: 1_000 });

  // The sidebar loaded its projects with no network, so it has no link to click
  const forgotten = page.waitForRequest((request) => new URL(request.url()).pathname === BOARD);
  await context.setOffline(false);
  await forgotten;
  await page.goForward();
  await expect(page.getByRole("heading", { name: "Insights", exact: true })).toBeVisible();
  await expect(failure).toHaveCount(0);
});
