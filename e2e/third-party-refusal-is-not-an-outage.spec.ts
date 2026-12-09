import { test, expect, type Page, type Request } from "@playwright/test";
import mongoose from "mongoose";
import { E2E_MONGODB_URI, PROJECT_ID, PROJECT_KEY, seed } from "./seed";
import { signIn } from "./session";
import { MCP_SERVER_STUB_URL } from "../playwright.config";

/**
 * BP-1176. Seen on production: a saved PM MCP server whose credential had gone bad answered 401,
 * the probe project Settings sends for an instance admin came back 502, and the shell read that as
 * "Board Planner is having trouble reaching its database". The next answer below 500 took the
 * banner down again, so it flashed on and off while the database was fine.
 *
 * Any answer below 500 clears the banner, so every test here first lets the page's own requests
 * finish and leaves new ones unanswered. Otherwise a poll landing after the 502 would clear the
 * banner the bug raised, and the absence asserted below would hold with the fix deleted.
 */

const SETTINGS_URL = `/projects/${PROJECT_KEY}/settings?section=pm`;
const BANNER = /having trouble reaching its database/;
const isMcpTest = (url: URL) => url.pathname.endsWith("/pm/mcp-test");

async function saveRefusingServer() {
  if (mongoose.connection.readyState === 0) await mongoose.connect(E2E_MONGODB_URI);
  const db = mongoose.connection.db;
  if (!db) throw new Error("no database handle");
  const result = await db.collection("projects").updateOne(
    { _id: PROJECT_ID },
    {
      $set: {
        "pm.mcpServers": [
          {
            name: "figma",
            url: `${MCP_SERVER_STUB_URL}/refusing`,
            authType: "none",
            authToken: "",
            enabled: true,
            allowWrites: false,
            toolAllowlist: [],
          },
        ],
      },
    }
  );
  expect(result.matchedCount, "no project to save the server on").toBe(1);
}

/** Every /api request but the MCP test, from now on, is left unanswered once those on the wire have settled. */
async function silenceEverythingButTheMcpTest(page: Page, onTheWire: Set<Request>) {
  await page.route((url) => url.pathname.startsWith("/api/") && !isMcpTest(url), () => {});
  const alreadySent = [...onTheWire].filter((request) => !isMcpTest(new URL(request.url())));
  await expect.poll(() => alreadySent.filter((request) => onTheWire.has(request)).length).toBe(0);
}

function trackApiRequests(page: Page) {
  const onTheWire = new Set<Request>();
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/")) onTheWire.add(request);
  });
  const settled = (request: Request) => onTheWire.delete(request);
  page.on("requestfinished", settled);
  page.on("requestfailed", settled);
  return onTheWire;
}

const testButton = (page: Page) => page.getByRole("button", { name: "Test connection for figma" });

test.beforeEach(seed);
test.beforeEach(saveRefusingServer);

test("the probe an admin's visit sends to a refusing MCP server raises no outage banner", async ({ page }) => {
  const onTheWire = trackApiRequests(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  // The probe is held until the page has settled, so its 502 is the last answer the shell hears
  await page.route(isMcpTest, async (route) => {
    await held;
    await route.continue();
  });
  await signIn(page, "admin");
  await page.goto(SETTINGS_URL);
  await expect(testButton(page)).toBeVisible({ timeout: 60_000 });
  await silenceEverythingButTheMcpTest(page, onTheWire);

  const probed = page.waitForResponse((response) => isMcpTest(new URL(response.url())));
  release();
  // The refusal really travelled as a 502: the stub said 401 and the route relayed it
  expect((await probed).status()).toBe(502);

  await page.waitForTimeout(1_000);
  await expect(page.getByText(BANNER)).toHaveCount(0);
});

test("Test connection to a refusing MCP server says so on its row, and raises no outage banner", async ({
  page,
}) => {
  const onTheWire = trackApiRequests(page);
  await signIn(page, "admin");
  await page.goto(SETTINGS_URL);
  await expect(testButton(page)).toBeVisible({ timeout: 60_000 });
  await silenceEverythingButTheMcpTest(page, onTheWire);

  const tested = page.waitForResponse(
    (response) => isMcpTest(new URL(response.url())) && response.request().postDataJSON()?.name === "figma"
  );
  await testButton(page).click();
  expect((await tested).status()).toBe(502);

  // The row's own account of it is the positive this absence needs
  await expect(page.getByText(/^✗ /)).toBeVisible();
  await expect(page.getByText(BANNER)).toHaveCount(0, { timeout: 1_000 });
});

// The control: with the other requests silenced the same way, this instance's own 5xx from the
// same route still raises the banner, so the silence above is the fix and not the harness.
test("a 503 from the same route is this instance's own and still raises the banner", async ({ page }) => {
  const onTheWire = trackApiRequests(page);
  await signIn(page, "admin");
  await page.goto(SETTINGS_URL);
  await expect(testButton(page)).toBeVisible({ timeout: 60_000 });
  await silenceEverythingButTheMcpTest(page, onTheWire);
  await page.route(isMcpTest, (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "The database is unreachable" }),
    })
  );

  await testButton(page).click();

  await expect(page.getByText(BANNER)).toBeVisible();
});
