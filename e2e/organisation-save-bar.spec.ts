import { test, expect } from "@playwright/test";
import { seed } from "./seed";
import { signIn } from "./session";

test.beforeEach(seed);

// BP-1338: the name was compared with an empty field for a moment, and the bar opened for that
test("Settings → Organisation opens its save bar for an edit, and never while it loads", async ({ page }) => {
  await page.addInitScript(() => {
    const seen = { opened: 0 };
    Object.assign(window, { saveBar: seen });
    new MutationObserver((changes) => {
      seen.opened += changes.filter(({ target }) => (target as Element).hasAttribute("data-pinned-bottom-bar")).length;
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-pinned-bottom-bar"] });
  });
  const opened = () => page.evaluate(() => (window as unknown as { saveBar: { opened: number } }).saveBar.opened);

  await signIn(page);
  await page.goto("/settings/organisation");
  const name = page.getByLabel("Name", { exact: true });
  await expect(name).toHaveValue(/./);
  await expect(page.getByTestId("organisation-members")).toBeVisible();
  await page.waitForTimeout(1_000);
  expect(await opened()).toBe(0);

  await name.fill("Another Name");
  await expect(page.getByRole("button", { name: "Save Changes" })).toBeVisible();
  expect(await opened()).toBe(1);
});
