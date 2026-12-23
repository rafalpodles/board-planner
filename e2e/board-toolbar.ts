import { expect, type Page } from "@playwright/test";

/** The phone's View button; its name gains the selection count while selecting */
export const viewButton = (page: Page) => page.getByRole("button", { name: /^View( \d+)?$/ });

/**
 * Below md the board's grouping, sort, columns and Select are folded into the View panel
 * (BP-1211). Runs `act` with them reachable at any width, and closes the panel again if it opened
 * it, so it is not left over the board.
 */
export async function withViewOptions(page: Page, act: () => Promise<void>) {
  const view = viewButton(page);
  const folded = await view.isVisible();
  if (folded) {
    await view.click();
    await expect(view).toHaveAttribute("aria-expanded", "true");
  }
  await act();
  if (folded && (await view.getAttribute("aria-expanded")) === "true") {
    await page.keyboard.press("Escape");
    await expect(view).toHaveAttribute("aria-expanded", "false");
  }
}

/** Opens the phone's View panel where there is one, and leaves it open */
export async function revealViewOptions(page: Page) {
  if (await viewButton(page).isVisible()) await openViewOptions(page);
}

/** Opens the phone's View panel and leaves it open, for a test that works inside it */
export async function openViewOptions(page: Page) {
  const view = viewButton(page);
  await view.click();
  await expect(view).toHaveAttribute("aria-expanded", "true");
}
