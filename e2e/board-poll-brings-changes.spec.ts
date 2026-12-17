import { test, expect, type Page, type Request } from "@playwright/test";
import { BOARD_POLL_MS } from "@/lib/board-poll";
import { MISSING_PAGE_MESSAGE } from "@/lib/board-load-failure";
import {
  MEMBER_API_TOKEN,
  PROJECT_ID,
  PROJECT_KEY,
  SIBLING_TASK_ID,
  SIBLING_TASK_TITLE,
  SOURCE_COLUMN,
  TARGET_COLUMN,
  seed,
} from "./seed";
import { signIn } from "./session";

/**
 * BP-1083. The rest of the suite silences the board's poll (`board-poll.ts`) so a refetch cannot
 * satisfy an assertion by accident. These tests leave it running and check its own job: another
 * person's change reaches an open board, a hidden tab asks nothing, and a refused board is asked
 * again only once a minute. Time is driven with `page.clock`, paused once the board is on screen.
 */

test.beforeEach(seed);

const BOARD = `/projects/${PROJECT_KEY}`;
const REFUSED_POLL_MS = 60_000;

const isBoardRead = (request: Request) =>
  request.method() === "GET" && /\/api\/projects\/[^/]+\/tasks$/.test(new URL(request.url()).pathname);

const card = (page: Page, column: string) => page.getByTestId(`column-${column}`).getByText(SIBLING_TASK_TITLE);

async function openBoardOnAPausedClock(page: Page): Promise<() => number> {
  await page.clock.install();
  await signIn(page);
  let reads = 0;
  page.on("request", (request) => {
    if (isBoardRead(request)) reads++;
  });
  await page.goto(BOARD);
  await expect(card(page, SOURCE_COLUMN.id)).toBeVisible();
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);
  return () => reads;
}

/** Advances the page's clock, then waits for the board read that advance must have caused */
async function runUntilBoardRead(page: Page, ms: number) {
  const read = page.waitForResponse((response) => isBoardRead(response.request()));
  await page.clock.runFor(ms);
  await read;
}

async function setVisibility(page: Page, state: "visible" | "hidden") {
  await page.evaluate((next) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => next });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => next === "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
}

test("a card another person moves shows on an open board at the next poll, without a reload", async ({ page, request }) => {
  await openBoardOnAPausedClock(page);
  await page.evaluate(() => ((window as unknown as { notReloaded: boolean }).notReloaded = true));

  const moved = await request.put(`/api/projects/${PROJECT_ID}/tasks/${SIBLING_TASK_ID}`, {
    headers: { authorization: `Bearer ${MEMBER_API_TOKEN}` },
    data: { status: TARGET_COLUMN.id },
  });
  expect(moved.status(), await moved.text()).toBe(200);
  await expect(card(page, SOURCE_COLUMN.id), "the board moved the card before any poll").toBeVisible();

  await runUntilBoardRead(page, BOARD_POLL_MS);

  await expect(card(page, TARGET_COLUMN.id)).toBeVisible();
  await expect(card(page, SOURCE_COLUMN.id)).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { notReloaded?: boolean }).notReloaded)).toBe(true);
});

test("a hidden board asks nothing, and asks once at once when it is shown again", async ({ page }) => {
  const reads = await openBoardOnAPausedClock(page);
  await setVisibility(page, "hidden");
  const beforeHiding = reads();

  await page.clock.runFor(BOARD_POLL_MS * 3);

  const shown = page.waitForResponse((response) => isBoardRead(response.request()));
  await setVisibility(page, "visible");
  await shown;
  // Any read made while hidden was issued before this one, so it is already counted
  expect(reads(), "the board was read while hidden, or not once on being shown").toBe(beforeHiding + 1);
});

test("a refused board is asked again only once a minute, and comes back when access does", async ({ page }) => {
  const reads = await openBoardOnAPausedClock(page);
  await page.route(
    (url) => /\/api\/projects\/[^/]+\/tasks$/.test(url.pathname),
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ status: 403, json: { error: "Forbidden" } })
        : route.fallback()
  );

  const beforeRefusal = reads();
  await runUntilBoardRead(page, BOARD_POLL_MS);
  await expect(page.getByText(MISSING_PAGE_MESSAGE)).toBeVisible();
  // The refusal changes the period, and a new period starts with a read of its own
  await expect.poll(reads, { message: "the refusal did not start a new, longer period" }).toBe(beforeRefusal + 2);
  const refused = reads();

  await page.clock.runFor(BOARD_POLL_MS * 2);
  await runUntilBoardRead(page, REFUSED_POLL_MS);
  expect(reads(), "a refused board was read more often than once a minute").toBe(refused + 1);

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await runUntilBoardRead(page, REFUSED_POLL_MS);
  await expect(card(page, SOURCE_COLUMN.id)).toBeVisible();
});
