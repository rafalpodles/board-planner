import { test, expect, type Locator, type Page } from "@playwright/test";
import { PROJECT_KEY, seed } from "./seed";
import { signIn } from "./session";

/**
 * BP-1199: scrollbars are hidden app-wide, and at a 768px-tall window with one project open the
 * sidebar's middle region cut the Machines list mid-row with nothing saying it went on. The region
 * now fades at its bottom edge while it can scroll further, and only then.
 */

test.beforeEach(async () => {
  await seed();
});

const middle = (page: Page) => page.locator("aside nav");

function read(nav: Locator) {
  return nav.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const row = element.querySelector('[data-testid="fleet-machine"]')?.getBoundingClientRect();
    return {
      overflows: element.scrollHeight - element.scrollTop - element.clientHeight > 1,
      mask: getComputedStyle(element).maskImage,
      rowCut: row ? row.bottom > box.bottom : null,
    };
  });
}

async function scrollToEnd(page: Page, nav: Locator) {
  await nav.hover();
  await page.mouse.wheel(0, 2_000);
  await expect.poll(async () => (await read(nav)).overflows).toBe(false);
}

test("a laptop-height sidebar fades the cut machine row, and stops fading at the end", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 768 });
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}`);
  const nav = middle(page);
  await expect(nav.getByTestId("fleet-machine")).toHaveCount(1);

  // The control: this window really does cut the machine row, which is what the fade is for
  await expect.poll(async () => (await read(nav)).rowCut).toBe(true);
  await expect.poll(async () => (await read(nav)).mask).toContain("gradient");

  await scrollToEnd(page, nav);
  await expect.poll(async () => (await read(nav)).mask).toBe("none");
  expect((await read(nav)).rowCut).toBe(false);
});

test("a sidebar with room for everything does not fade", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}`);
  const nav = middle(page);
  await expect(nav.getByTestId("fleet-machine")).toHaveCount(1);

  // The fade follows the content a frame later, so a read straight after the row arrives proves nothing
  await page.waitForTimeout(1_000);
  expect(await read(nav)).toEqual({ overflows: false, mask: "none", rowCut: false });
});

test("the phone drawer fades the same way", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}`);
  await page.getByRole("button", { name: "Open navigation" }).click();
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  await expect.poll(async () => (await drawer.boundingBox())?.x).toBe(0);
  const nav = drawer.locator("nav");

  await expect.poll(async () => (await read(nav)).overflows).toBe(true);
  await expect.poll(async () => (await read(nav)).mask).toContain("gradient");

  await scrollToEnd(page, nav);
  await expect.poll(async () => (await read(nav)).mask).toBe("none");
});
