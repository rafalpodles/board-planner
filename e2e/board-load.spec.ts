import { test, expect, type Page, type Response, type Route } from "@playwright/test";
import { BOARD_POLL_MS } from "@/lib/board-poll";
import {
  ADMIN_USERNAME,
  API_TOKEN,
  HELD_TASK_ID,
  PROJECT_ID,
  PROJECT_KEY,
  SECOND_PROJECT_KEY,
  SECOND_PROJECT_NAME,
  SIBLING_TASK_ID,
  SIBLING_TASK_TITLE,
  SOURCE_COLUMN,
  seed,
  seedSecondProject,
  setTaskRow,
} from "./seed";
import { signIn } from "./session";
import { cutBoardSignal } from "./board-poll";

/**
 * What a board costs to load (BP-1230) and what happens when that takes longer than the poll
 * (BP-1229), and coming back to one (BP-1234). The poll is driven with `page.clock`, paused once the read under test has been made.
 */

test.beforeEach(seed);
test.beforeEach(({ page }) => cutBoardSignal(page));

const BOARD = `/projects/${PROJECT_KEY}`;
const isBoardRead = (url: URL) => /\/api\/projects\/[^/]+\/tasks$/.test(url.pathname);
const card = (page: Page) => page.getByTestId(`column-${SOURCE_COLUMN.id}`).getByText(SIBLING_TASK_TITLE);

const boardRead = (page: Page) =>
  page.waitForResponse((res: Response) => res.request().method() === "GET" && isBoardRead(new URL(res.url())));

async function pauseClock(page: Page) {
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 3_000);
}

test("the board reads a compressed list without what no card shows, and nothing again while nothing changes", async ({
  page,
  request,
}) => {
  const described = await request.put(`/api/projects/${PROJECT_ID}/tasks/${SIBLING_TASK_ID}`, {
    headers: { authorization: `Bearer ${API_TOKEN}` },
    data: {
      description: "Nobody reads this on a card",
      checklist: [
        { text: "Nor this", done: true },
        { text: "Nor that", done: false },
      ],
      assignee: ADMIN_USERNAME,
    },
  });
  expect(described.status(), await described.text()).toBe(200);
  await setTaskRow(HELD_TASK_ID, { execution: null });
  // As the oldest links are stored: Mongoose makes up an _id and an updatedAt for it at every read
  await setTaskRow(SIBLING_TASK_ID, {
    linkedPRs: [{ number: 7, title: "An old link", state: "open", url: "https://github.com/owner/repo/pull/7" }],
  });

  await page.clock.install();
  await signIn(page);
  const first = boardRead(page);
  await page.goto(BOARD);
  const loaded = await first;
  expect(loaded.status()).toBe(200);
  expect(await loaded.headerValue("content-encoding")).toBe("gzip");
  const text = await loaded.text();
  expect(text).toContain(SIBLING_TASK_TITLE);
  expect(text).not.toContain("Nobody reads this on a card");
  expect(text).not.toContain("Nor this");

  await expect(card(page)).toBeVisible();
  await expect(page.getByTestId(`column-${SOURCE_COLUMN.id}`)).toContainText("1/2");

  await pauseClock(page);
  const polled = boardRead(page);
  await page.clock.runFor(BOARD_POLL_MS);
  expect((await polled).status()).toBe(304);
  await expect(card(page)).toBeVisible();
});

test("a board with a run on it is read whole only when the run's state changes, however often it reports", async ({ page }) => {
  await page.clock.install();
  await signIn(page);
  await page.goto(BOARD);
  await expect(card(page)).toBeVisible();
  await expect(page.getByTestId("card-run-live")).toHaveCount(1);

  await pauseClock(page);
  const poll = async () => {
    const polled = boardRead(page);
    await page.clock.runFor(BOARD_POLL_MS);
    return (await polled).status();
  };
  await setTaskRow(HELD_TASK_ID, { "execution.phaseAt": new Date() });
  expect(await poll()).toBe(304);
  await expect(page.getByTestId("card-run-live")).toHaveCount(1);

  await setTaskRow(HELD_TASK_ID, { "execution.phaseAt": new Date(Date.now() - 6 * 60_000) });
  expect(await poll()).toBe(200);
  await expect(page.getByTestId("card-run-quiet")).toHaveCount(1);
  expect(await poll()).toBe(304);
});

test("a first load slower than the poll still ends with the board on screen", async ({ page }) => {
  await page.clock.install();
  await signIn(page);

  const held: Route[] = [];
  await page.route(isBoardRead, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    held.push(route);
  });
  await page.goto(BOARD);
  await expect.poll(() => held.length).toBeGreaterThan(0);
  await pauseClock(page);
  await page.clock.runFor(BOARD_POLL_MS * 2);

  await held[0].continue();
  await expect(card(page), "the slow load was thrown away").toBeVisible();
  expect(held.length, "a poll asked again while the first load was on its way").toBe(1);

  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a board gone back to shows its cards before the server answers, then what changed meanwhile", async ({ page }) => {
  await seedSecondProject();
  await setTaskRow(HELD_TASK_ID, { execution: null });
  await signIn(page);
  await page.goto(BOARD);
  await expect(card(page)).toBeVisible();

  await page.locator(`a[href="/projects/${SECOND_PROJECT_KEY}"]`).first().click();
  await expect(page.getByRole("heading", { name: SECOND_PROJECT_NAME })).toBeVisible();
  await expect(card(page)).toHaveCount(0);

  await setTaskRow(SIBLING_TASK_ID, { title: "Renamed while away" });
  const held: Route[] = [];
  let holding = true;
  await page.route(isBoardRead, (route) => {
    if (!holding || route.request().method() !== "GET") return route.fallback();
    held.push(route);
  });
  await page.locator(`a[href="${BOARD}"]`).first().click();

  await expect(card(page), "nothing was kept of the board").toBeVisible();
  await expect.poll(() => held.length).toBeGreaterThan(0);
  expect(held[0].request().headers()["if-none-match"]).toMatch(/^W\//);

  holding = false;
  await Promise.all(held.map((route) => route.continue()));
  await expect(page.getByText("Renamed while away")).toBeVisible();
  await expect(card(page)).toHaveCount(0);

  await page.unrouteAll({ behavior: "ignoreErrors" });
});
