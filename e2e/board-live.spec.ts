import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { MISSING_PAGE_MESSAGE } from "@/lib/board-load-failure";
import { BOARD_STREAM, cutBoardSignal, dropBoardPoll } from "./board-poll";
import { McpSession } from "./mcp";
import {
  API_TOKEN,
  MEMBER_API_TOKEN,
  PROJECT_ID,
  PROJECT_KEY,
  SIBLING_TASK_ID,
  SIBLING_TASK_NUMBER,
  SIBLING_TASK_TITLE,
  SOURCE_COLUMN,
  SPARE_COLUMN,
  TARGET_COLUMN,
  removeNonOwnerGrants,
  seed,
} from "./seed";
import { signIn } from "./session";

/**
 * BP-1284. An open board is told that it changed, over one stream, and reads itself at once. The
 * ten-second poll is dropped wherever it could bring the change instead.
 */

test.beforeEach(seed);

const BOARD = `/projects/${PROJECT_KEY}`;
const STREAMS_PER_BROWSER = 4;
const isBoardRead = (url: string) => /\/api\/projects\/[^/]+\/tasks$/.test(new URL(url).pathname);
const isStream = (url: string) => BOARD_STREAM.test(new URL(url).pathname);

const card = (page: Page, column: string) => page.getByTestId(`column-${column}`).getByText(SIBLING_TASK_TITLE);

const answeredStream = (page: Page) => page.waitForResponse((res) => isStream(res.url()) && res.ok());

// A change that follows another read by less than that waits up to five seconds for its own
const SIGNALLED = { timeout: 10_000 };

/** Open, and past the read its first signal brings, so the next one can only be for a change made after it. */
async function openFollowedBoard(page: Page) {
  let reads = 0;
  page.on("requestfinished", (req) => {
    if (req.method() === "GET" && isBoardRead(req.url())) reads++;
  });
  const followed = answeredStream(page);
  await page.goto(BOARD);
  await expect(card(page, SOURCE_COLUMN.id)).toBeVisible();
  await followed;
  await expect.poll(() => reads, { message: "the board was not read on its first signal" }).toBeGreaterThan(1);
  return () => reads;
}

async function moveOverTheApi(request: APIRequestContext, status: string) {
  const moved = await request.put(`/api/projects/${PROJECT_ID}/tasks/${SIBLING_TASK_ID}`, {
    headers: { authorization: `Bearer ${MEMBER_API_TOKEN}` },
    data: { status },
  });
  expect(moved.status(), await moved.text()).toBe(200);
}

async function setVisibility(page: Page, state: "visible" | "hidden") {
  await page.evaluate((next) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => next });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => next === "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
}

test("a change made over the API, then one made over MCP, shows on an open board without its poll", async ({ page, request }) => {
  await dropBoardPoll(page);
  await signIn(page);
  await openFollowedBoard(page);

  await moveOverTheApi(request, TARGET_COLUMN.id);
  await expect(card(page, TARGET_COLUMN.id)).toBeVisible(SIGNALLED);
  await expect(card(page, SOURCE_COLUMN.id)).toHaveCount(0);

  const mcp = new McpSession(request, API_TOKEN);
  await mcp.open();
  const moved = await mcp.callTool("change_task_status", {
    taskKey: `${PROJECT_KEY}-${SIBLING_TASK_NUMBER}`,
    status: SPARE_COLUMN.id,
  });
  expect(moved.status).toBe(200);
  expect(moved.raw.result?.isError, moved.text).toBeFalsy();
  await expect(card(page, SPARE_COLUMN.id)).toBeVisible(SIGNALLED);
  await expect(card(page, TARGET_COLUMN.id)).toHaveCount(0);
});

test("a followed board switched to the list reads it at once, not at its slow poll", async ({ page }) => {
  await signIn(page);
  await openFollowedBoard(page);
  const read = page.waitForResponse((res) => isBoardRead(res.url()) && !res.url().includes("doneWindow"), { timeout: 5_000 });
  await page.keyboard.press("v");
  await read;
});

test("the stream says only that the board changed, and no proxy may hold or keep it", async ({ request, baseURL }) => {
  const reading = new AbortController();
  const stream = await fetch(`${baseURL}/api/projects/${PROJECT_ID}/stream`, {
    headers: { authorization: `Bearer ${API_TOKEN}` },
    signal: reading.signal,
  });
  try {
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    expect(stream.headers.get("cache-control")).toBe("private, no-store, no-transform");
    expect(stream.headers.get("x-accel-buffering")).toBe("no");
    expect(stream.headers.get("content-encoding")).toBeNull();

    let said = "";
    const listening = (async () => {
      const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
      for (let read = await reader.read(); !read.done; read = await reader.read()) said += read.value;
    })().catch(() => {});
    const changes = () => said.split("event: changed").length - 1;
    await expect.poll(changes).toBe(1);
    await moveOverTheApi(request, TARGET_COLUMN.id);
    await expect.poll(changes).toBeGreaterThan(1);
    expect(said.replaceAll("event: changed\ndata: {}\n\n", "").replaceAll(": ping\n\n", "")).toBe(": open\n\n");

    reading.abort();
    await listening;
  } finally {
    reading.abort();
  }
});

test("a hidden board holds no stream, and catches up once it is shown", async ({ page, request }) => {
  await signIn(page);
  const reads = await openFollowedBoard(page);

  const ended = page.waitForEvent("requestfailed", (req) => isStream(req.url()));
  await setVisibility(page, "hidden");
  await ended;
  const whenHidden = reads();
  await moveOverTheApi(request, TARGET_COLUMN.id);
  await page.waitForTimeout(2_500);
  expect(reads(), "a hidden board was read").toBe(whenHidden);

  const followedAgain = answeredStream(page);
  await setVisibility(page, "visible");
  await followedAgain;
  await expect(card(page, TARGET_COLUMN.id)).toBeVisible();
});

test("seven open boards all load, and one past the limit still gets a change from its poll", async ({ page, context, request }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const pages = [page];
  while (pages.length < 7) pages.push(await context.newPage());

  const answers: number[] = [];
  for (const [index, board] of pages.entries()) {
    const answered = board.waitForResponse((res) => isStream(res.url()));
    await board.goto(BOARD);
    await expect(card(board, SOURCE_COLUMN.id), `board ${index + 1} did not load`).toBeVisible();
    answers.push((await answered).status());
  }
  expect(answers).toEqual(pages.map((_, index) => (index < STREAMS_PER_BROWSER ? 200 : 429)));

  await moveOverTheApi(request, TARGET_COLUMN.id);
  for (const board of pages) await expect(card(board, TARGET_COLUMN.id)).toBeVisible({ timeout: 15_000 });
  for (const board of pages.slice(1)) await board.close();
});

test("a board that lost its signal polls, and is followed again by itself", async ({ page, request }) => {
  await cutBoardSignal(page);
  await signIn(page);
  await page.goto(BOARD);
  await expect(card(page, SOURCE_COLUMN.id)).toBeVisible();
  await moveOverTheApi(request, TARGET_COLUMN.id);
  await expect(card(page, TARGET_COLUMN.id)).toBeVisible({ timeout: 15_000 });

  const followed = page.waitForResponse((res) => isStream(res.url()) && res.ok(), { timeout: 45_000 });
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await followed;
});

test("access taken away while the board is open ends its stream at the next ping, and the board says so", async ({ page }) => {
  test.setTimeout(90_000);
  await dropBoardPoll(page);
  await signIn(page, "member");
  await openFollowedBoard(page);

  await removeNonOwnerGrants();
  await expect(page.getByText(MISSING_PAGE_MESSAGE)).toBeVisible({ timeout: 40_000 });
  await expect(card(page, SOURCE_COLUMN.id)).toHaveCount(0);
});
