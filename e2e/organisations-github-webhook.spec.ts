import crypto from "crypto";
import { test, expect, type APIRequestContext } from "@playwright/test";
import { RUN_ORGANISATIONS_SERVER } from "../playwright.config";
import { signPlatformRequest } from "../src/lib/platform-request";
import { E2E_PLATFORM_REQUEST_KEY } from "./licence-key";
import { ACME, GLOBEX, ORGANISATIONS_API, PLATFORM_HOST, asOrganisation, originOf, seedTwoOrganisations, type OrganisationFixture } from "./organisations";

/** BP-1256. GitHub's deliveries arrive on the organisation's own host, and only there. */

test.skip(!RUN_ORGANISATIONS_SERVER, "needs the ORGANISATION_DOMAIN server — set E2E_ORGANISATIONS_SERVER=1");

const session = (who: OrganisationFixture) => ({
  ...asOrganisation(who),
  cookie: `__Host-bp_session=${who.sessionToken}`,
  origin: originOf(who),
  "content-type": "application/json",
});

async function webhookOf(request: APIRequestContext, who: OrganisationFixture): Promise<{ address: string; secret: string }> {
  const response = await request.post(`${ORGANISATIONS_API}/api/projects/${who.projectId}/github/webhook-secret`, { headers: session(who), data: {} });
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

async function ping(request: APIRequestContext, host: OrganisationFixture, board: OrganisationFixture, secret: string): Promise<number> {
  const body = JSON.stringify({ zen: "Keep it logically awesome." });
  const response = await request.post(`${ORGANISATIONS_API}/api/projects/${board.projectId}/github/webhook`, {
    headers: {
      ...asOrganisation(host),
      "content-type": "application/json",
      "x-github-event": "ping",
      "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`,
    },
    data: Buffer.from(body),
  });
  return response.status();
}

async function platform(request: APIRequestContext, action: "suspend" | "resume") {
  const path = `/api/platform/organisations/${ACME.organisation.toHexString()}/${action}`;
  const body = action === "suspend" ? Buffer.from(JSON.stringify({ reason: "unpaid" })) : Buffer.alloc(0);
  const response = await request.post(`${ORGANISATIONS_API}${path}`, {
    headers: {
      host: PLATFORM_HOST,
      "content-type": "application/json",
      ...signPlatformRequest({ method: "POST", host: PLATFORM_HOST, path, body }, E2E_PLATFORM_REQUEST_KEY),
    },
    data: body,
  });
  expect(response.status(), await response.text()).toBe(200);
}

test.beforeEach(seedTwoOrganisations);

test("a board's deliveries are taken on its organisation's host alone, and 503 while it is suspended", async ({ request }) => {
  const acme = await webhookOf(request, ACME);
  const globex = await webhookOf(request, GLOBEX);
  expect(acme.address).toBe(`${originOf(ACME)}/api/projects/${ACME.projectId}/github/webhook`);

  expect(await ping(request, ACME, ACME, acme.secret)).toBe(200);
  expect(await ping(request, GLOBEX, ACME, acme.secret), "another organisation's host does not know the board").toBe(401);
  expect(await ping(request, ACME, ACME, globex.secret), "another board's secret").toBe(401);

  await platform(request, "suspend");
  try {
    expect(await ping(request, ACME, ACME, acme.secret)).toBe(503);
    expect(await ping(request, GLOBEX, GLOBEX, globex.secret)).toBe(200);
  } finally {
    await platform(request, "resume");
  }
  expect(await ping(request, ACME, ACME, acme.secret)).toBe(200);
});
