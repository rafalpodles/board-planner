import { test, expect, type Page } from "@playwright/test";
import { BASE_URL, PROXIED_BASE_URL, RUN_PROXIED_SERVER } from "../playwright.config";
import { ADMIN_PASSWORD, ADMIN_USERNAME, PROJECT_KEY, seed, setBoardReadiness } from "./seed";

/**
 * BP-1166. SETUP_GUIDE=off turns the sidebar's setup guide off for everybody on the instance. The
 * proxied server runs with it (see playwright.config.ts); the main server, on the same seeded
 * database, is the control that the same reader on the same board is shown one there.
 */

const SKIP_REASON =
  "needs the proxied app server — set E2E_PROXIED_SERVER=1 (see playwright.config.ts, PROXIED_BASE_URL)";
if (!RUN_PROXIED_SERVER) console.log(`setup-guide-off.spec.ts: skipping — ${SKIP_REASON}`);
test.skip(!RUN_PROXIED_SERVER, SKIP_REASON);

test.beforeEach(async () => {
  await seed();
  await setBoardReadiness({ workerEnabled: false });
});

async function openBoardAt(page: Page, origin: string) {
  const login = page.waitForResponse(
    (res) => res.url() === `${origin}/api/auth/login` && res.request().method() === "POST"
  );
  await page.goto(`${origin}/login`);
  await page.getByLabel("Username").fill(ADMIN_USERNAME);
  await page.getByLabel("Password").fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign In" }).click();
  expect((await login).status()).toBe(200);
  await expect(page).toHaveURL(new RegExp(`^${origin}/projects`));

  const read = page.waitForResponse(
    (res) => res.request().method() === "GET" && res.url().startsWith(origin) && res.url().endsWith("/setup-guide")
  );
  await page.goto(`${origin}/projects/${PROJECT_KEY}`);
  const response = await read;
  expect(response.status()).toBe(200);
  return response.json();
}

test("with SETUP_GUIDE=off the instance admin is shown no guide on the board", async ({ page }) => {
  const guide = await openBoardAt(page, PROXIED_BASE_URL);

  expect(guide).toEqual({ show: false, steps: [] });
  await expect(page.getByRole("link", { name: "Settings", exact: true }).first()).toBeVisible();
  await expect(page.getByTestId("setup-guide-card")).toHaveCount(0);
});

test("the control: the same admin on the same board is shown the guide where it is on", async ({ page }) => {
  const guide = await openBoardAt(page, BASE_URL);

  expect(guide.show).toBe(true);
  await expect(page.getByTestId("setup-guide-card")).toBeVisible();
});
