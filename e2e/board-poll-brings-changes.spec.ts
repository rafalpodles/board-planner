import { test, expect, type Page } from "@playwright/test";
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
import { cutBoardSignal } from "./board-poll";

/**
 * BP-1083. The rest of the suite silences the board's poll (`board-poll.ts`) so a refetch cannot
 * satisfy an assertion by accident. These tests leave it running and check its own job: another
 * person's change reaches an open board, a hidden tab asks nothing, and a refused board is asked
 * again only once a minute. Time is driven with `page.clock`, paused once the board is on screen.
 */

test.beforeEach(seed);
test.beforeEach(({ page }) => cutBoardSignal(page));

const BOARD = `/projects/${PROJECT_KEY}`;
const REFUSED_POLL_MS = 60_000;

const BOARD_READ = /\/api\/projects\/[^/]+\/tasks$/;

const card = (page: Page, column: string) => page.getByTestId(`column-${column}`).getByText(SIBLING_TASK_TITLE);

/**
 * Counted in the page, at the moment `fetch` is called. The poll's callback calls it synchronously,
 * so once `runFor` or a visibility change has returned the count is exact, with no event in flight.
 */
async function countBoardReads(page: Page) {
  await page.addInitScript((pattern) => {
    const boardRead = new RegExp(pattern);
    const original = window.fetch.bind(window);
    (window as unknown as { boardReads: number }).boardReads = 0;
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      if (method === "GET" && boardRead.test(url.pathname)) {
        const counted = window as unknown as { boardReads: number; boardReadAt: number };
        counted.boardReads++;
        counted.boardReadAt = Date.now();
      }
      return original(input, init);
    };
  }, BOARD_READ.source);
  return () => page.evaluate(() => (window as unknown as { boardReads: number }).boardReads);
}

async function openBoardOnAPausedClock(page: Page): Promise<() => Promise<number>> {
  await page.clock.install();
  const reads = await countBoardReads(page);
  await signIn(page);
  await page.goto(BOARD);
  await expect(card(page, SOURCE_COLUMN.id)).toBeVisible();
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 3_000);
  return reads;
}

async function setVisibility(page: Page, state: "visible" | "hidden") {
  await page.evaluate((next) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => next });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => next === "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
}

test("a card another person moves shows on an open board at the next poll, without a reload", async ({ page, request }) => {
  const reads = await openBoardOnAPausedClock(page);
  await page.evaluate(() => ((window as unknown as { notReloaded: boolean }).notReloaded = true));

  const moved = await request.put(`/api/projects/${PROJECT_ID}/tasks/${SIBLING_TASK_ID}`, {
    headers: { authorization: `Bearer ${MEMBER_API_TOKEN}` },
    data: { status: TARGET_COLUMN.id },
  });
  expect(moved.status(), await moved.text()).toBe(200);
  const beforePoll = await reads();

  await page.clock.runFor(BOARD_POLL_MS);

  expect(await reads(), "no poll in one period").toBe(beforePoll + 1);
  await expect(card(page, TARGET_COLUMN.id)).toBeVisible();
  await expect(card(page, SOURCE_COLUMN.id)).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { notReloaded?: boolean }).notReloaded)).toBe(true);
});

test("a hidden board asks nothing, and asks once at once when it is shown again", async ({ page }) => {
  const reads = await openBoardOnAPausedClock(page);
  await setVisibility(page, "hidden");
  const hidden = await reads();

  await page.clock.runFor(BOARD_POLL_MS * 3);
  expect(await reads(), "the board was read while hidden").toBe(hidden);

  await setVisibility(page, "visible");
  expect(await reads(), "the board was not read on being shown").toBe(hidden + 1);
});

test("a refused board is asked again only once a minute, and comes back when access does", async ({ page }) => {
  const reads = await openBoardOnAPausedClock(page);
  await page.route(
    (url) => BOARD_READ.test(url.pathname),
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ status: 403, json: { error: "Forbidden" } })
        : route.fallback()
  );

  const beforeRefusal = await reads();
  await page.clock.runFor(BOARD_POLL_MS);
  await expect(page.getByText(MISSING_PAGE_MESSAGE)).toBeVisible();
  // The refusal changes the period, and a new period starts with a read of its own
  await expect.poll(reads, { message: "the refusal did not start a new, longer period" }).toBe(beforeRefusal + 2);
  const refused = await reads();
  // Counted from the read that started the new period, wherever in the last advance that fell
  const untilAMinute = await page.evaluate(
    (period) => (window as unknown as { boardReadAt: number }).boardReadAt + period - Date.now(),
    REFUSED_POLL_MS
  );

  await page.clock.runFor(untilAMinute - 1);
  expect(await reads(), "a refused board was read again within a minute").toBe(refused);
  const answered = page.waitForResponse((response) => BOARD_READ.test(new URL(response.url()).pathname));
  await page.clock.runFor(1);
  expect(await reads(), "a refused board was not read again after a minute").toBe(refused + 1);
  // Refused by the route before access comes back, so the board's return is the next minute's read
  await answered;

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.clock.runFor(REFUSED_POLL_MS);
  await expect(card(page, SOURCE_COLUMN.id)).toBeVisible();
});
