import { test, expect, type APIRequestContext } from "@playwright/test";
import { ORGANISATION_DOMAIN, ORGANISATIONS_PORT, RUN_ORGANISATIONS_SERVER } from "../playwright.config";
import { signPlatformRequest } from "../src/lib/platform-request";
import { E2E_PLATFORM_REQUEST_KEY } from "./licence-key";
import { ACME, GLOBEX, ORGANISATIONS_API, PLATFORM_HOST, asOrganisation, originOf, seedTwoOrganisations } from "./organisations";
import { e2eRoute } from "./dev-only";

test.skip(!RUN_ORGANISATIONS_SERVER, "needs the ORGANISATION_DOMAIN server — set E2E_ORGANISATIONS_SERVER=1");

const SIGN_IN = `http://login.${ORGANISATION_DOMAIN}:${ORGANISATIONS_PORT}`;

function suspend(request: APIRequestContext) {
  const path = `/api/platform/organisations/${GLOBEX.organisation.toHexString()}/suspend`;
  const body = Buffer.from(JSON.stringify({ reason: "unpaid" }));
  const headers = signPlatformRequest({ method: "POST", host: PLATFORM_HOST, path, body }, E2E_PLATFORM_REQUEST_KEY);
  return request.post(`${ORGANISATIONS_API}${path}`, { headers: { host: PLATFORM_HOST, "content-type": "application/json", ...headers }, data: body });
}

const forgetHosts = (request: APIRequestContext) => request.post(e2eRoute("/api/e2e/organisation-cache", ORGANISATIONS_API), { headers: asOrganisation(ACME) });

test.beforeEach(async ({ request }) => {
  await seedTwoOrganisations();
  await forgetHosts(request);
});

test.afterEach(async ({ request }) => {
  await forgetHosts(request);
});

// BP-921: these pages took a 404 from a host with no organisation for "passwords are on" and offered a form that could only fail
test.describe("BP-921: public pages on a host that serves no organisation", () => {
  for (const path of ["/login", "/forgot", "/reset?token=x", "/invite?token=x"]) {
    test(`${path} on an address with no organisation says so and points at the sign-in by e-mail`, async ({ page }) => {
      await page.goto(`${originOf("nosuch")}${path}`);
      const screen = page.getByTestId("no-organisation-here");
      await expect(screen.getByRole("heading")).toHaveText("Right tool. Wrong address.");
      await expect(screen.getByRole("link", { name: "Find My Organisation" })).toHaveAttribute("href", `${SIGN_IN}/?switch`);
      await expect(page.getByLabel("Password")).toHaveCount(0);
    });
  }

  test("the platform's own /login sends people to its front page", async ({ page }) => {
    await page.goto(`${SIGN_IN}/login`);
    await expect(page.getByTestId("no-organisation-here").getByRole("link")).toHaveAttribute("href", "/?switch");
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`${originOf("nosuch")}/login`);
    await expect(page.getByTestId("no-organisation-here")).toBeVisible();
    await page.screenshot({ path: "e2e/.artifacts/bp921-no-organisation-phone.png" });
  });

  test("an unknown route on an unknown organisation has branded recovery and keeps its 404", async ({ page }) => {
    const response = await page.goto(`${originOf("nosuch")}/not-a-route-bp262`);
    expect(response?.status()).toBe(404);
    const screen = page.getByTestId("no-organisation-here");
    await expect(screen.getByRole("heading", { name: "Right tool. Wrong address." })).toBeVisible();
    await expect(screen.getByRole("link", { name: "Find My Organisation" })).toHaveAttribute("href", `${SIGN_IN}/?switch`);
    await expect(page.locator("aside")).toHaveCount(0);
  });

  test("a suspended organisation's public pages say it is suspended, and so do its public endpoints", async ({ page, request }) => {
    expect((await suspend(request)).status()).toBe(200);

    for (const path of ["/login", "/forgot", "/invite?token=x", "/not-a-route-bp262"]) {
      await page.goto(`${originOf(GLOBEX)}${path}`);
      await expect(page.getByRole("heading", { name: "This organisation is suspended" })).toBeFocused();
      await expect(page.getByRole("status")).toContainText("ORGANISATION / ON PAUSE");
      await expect(page.getByRole("status")).not.toContainText("404");
    }
    const instance = await request.get(`${ORGANISATIONS_API}/api/auth/instance`, { headers: asOrganisation(GLOBEX) });
    expect(instance.status()).toBe(503);
    for (const [endpoint, data] of [["/api/invitations/lookup", { token: "x" }], ["/api/auth/forgot", { identifier: "boss" }]] as const) {
      const answer = await request.post(`${ORGANISATIONS_API}${endpoint}`, { headers: asOrganisation(GLOBEX), data });
      expect(answer.status(), endpoint).toBe(503);
      expect(await answer.json()).toMatchObject({ suspended: true });
    }
  });
});
