import { test, expect, request as newRequest } from "@playwright/test";
import { BASE_URL, RUN_ORGANISATIONS_SERVER } from "../playwright.config";
import { ORGANISATIONS_API } from "./organisations";

const RAILWAY_HEALTHCHECK_HOST = "healthcheck.railway.app";

async function healthcheck(origin: string) {
  const anonymous = await newRequest.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const response = await anonymous.get(`${origin}/api/health`, { headers: { host: RAILWAY_HEALTHCHECK_HOST } });
    return { status: response.status(), uncached: /\bno-store\b/.test(response.headers()["cache-control"] ?? ""), body: await response.json() };
  } finally {
    await anonymous.dispose();
  }
}

test("BP-1194: Railway's healthcheck gets 200 with no credentials, from its own host", async () => {
  expect(await healthcheck(BASE_URL)).toEqual({ status: 200, uncached: true, body: { ok: true } });
});

test("BP-1194: with ORGANISATION_DOMAIN set, a host that names no organisation still gets 200", async () => {
  test.skip(!RUN_ORGANISATIONS_SERVER, "needs the ORGANISATION_DOMAIN server — set E2E_ORGANISATIONS_SERVER=1");
  expect(await healthcheck(ORGANISATIONS_API)).toEqual({ status: 200, uncached: true, body: { ok: true } });
});
