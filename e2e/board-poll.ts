import { expect, type Page } from "@playwright/test";
import { BOARD_POLL_MS } from "@/lib/board-poll";

export const BOARD_STREAM = /\/api\/projects\/[^/]+\/stream$/;

/**
 * Keeps the board from reading itself again on its own — neither its ten-second poll nor the
 * server's signal that it changed (BP-1284) — so a card that moves or vanishes was moved by the
 * code under test. The board's own reload after a write still runs. Call before the first navigation.
 */
export async function silenceBoardPoll(page: Page) {
  await dropBoardPoll(page);
  await cutBoardSignal(page);
}

/** Leaves the board its ten-second poll alone, for a spec about that poll or about counting reads. */
export async function cutBoardSignal(page: Page) {
  await page.route(BOARD_STREAM, (route) => route.abort());
}

/** Leaves the board the server's signal alone. Only intervals of exactly the poll's period are dropped. */
export async function dropBoardPoll(page: Page) {
  await page.addInitScript((period) => {
    const original = window.setInterval.bind(window);
    window.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) =>
      timeout === period ? 0 : original(handler, timeout, ...args)) as typeof window.setInterval;
  }, BOARD_POLL_MS);
}

/** Opens a board and waits past the read its first signal brings, so the next one can only be for a change made after it. */
export async function openPastTheFirstSignal(page: Page, open: () => Promise<void>): Promise<() => number> {
  let reads = 0;
  // Not "requestfinished": a 304 nobody reads the body of ends as a failed request
  page.on("response", (res) => {
    if (res.request().method() === "GET" && /\/api\/projects\/[^/]+\/tasks$/.test(new URL(res.url()).pathname)) reads++;
  });
  const followed = page.waitForResponse((res) => BOARD_STREAM.test(new URL(res.url()).pathname) && res.ok());
  await open();
  await followed;
  await expect.poll(() => reads, { message: "the board was not read on its first signal" }).toBeGreaterThan(1);
  return () => reads;
}
