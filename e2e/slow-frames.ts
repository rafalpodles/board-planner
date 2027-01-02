import type { Page } from "@playwright/test";

/** Frames that come late, so that the next key always comes before one */
export async function slowFrames(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const ask = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => ask(() => setTimeout(() => callback(performance.now()), 300));
  });
}

/** Keys with no delay between them, and one more once every late frame has come */
export async function typeFast(page: Page, text: string, later: string): Promise<void> {
  await page.keyboard.type(text);
  await page.waitForTimeout(700);
  await page.keyboard.type(later);
}
