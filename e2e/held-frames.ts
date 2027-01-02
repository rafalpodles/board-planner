import type { Page } from "@playwright/test";

/** Holds every frame the page asks for from now on, until the answered function runs them all and lets later ones through */
async function holdFrames(page: Page): Promise<() => Promise<void>> {
  await page.evaluate(() => {
    const ask = window.requestAnimationFrame;
    const held: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (callback) => held.push(callback);
    Object.assign(window, {
      releaseFrames: () => {
        window.requestAnimationFrame = ask;
        held.forEach((callback) => callback(performance.now()));
      },
    });
  });
  return () => page.evaluate(() => (window as unknown as { releaseFrames: () => void }).releaseFrames());
}

/** `act`, then `text` before any frame has come, and `later` once every frame `act` asked for has */
export async function typeAheadOfFrames(page: Page, act: () => Promise<void>, text: string, later: string): Promise<void> {
  const release = await holdFrames(page);
  await act();
  await page.keyboard.type(text);
  await release();
  await page.keyboard.type(later);
}
