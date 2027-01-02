import { test, expect, type Page } from "@playwright/test";
import { randomBytes } from "crypto";
import { OIDC_STUB_LABEL, OIDC_STUB_URL } from "../playwright.config";
import { button, plantInvitation, sweep, withDb } from "./a11y";
import { seed } from "./seed";

/**
 * BP-703. The screens of `a11y-sweep.spec.ts` that a person reaches through an identity provider. Apart
 * from the rest because the provider is a stub on this machine, which a production build refuses to
 * call, so these need the dev server (BP-1333).
 */

const PROVIDER_ADDRESS = "newcomer@sweep.example.com";

async function nextProviderSignIn() {
  const answer = await fetch(`${OIDC_STUB_URL}/control`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sub: `sweep-${randomBytes(4).toString("hex")}`,
      email: PROVIDER_ADDRESS,
      email_verified: true,
      name: "Sweep Newcomer",
    }),
  });
  expect(answer.ok, "the OIDC stub refused its script").toBe(true);
}

// Disabled until the terms have answered, and axe skips a disabled control's contrast
const accountForm = (page: Page) => button(page, "Create My Account").and(page.locator(":enabled"));

test.beforeEach(seed);

sweep([
  {
    name: "invitation through a provider",
    signedOut: true,
    open: async (page) => {
      await nextProviderSignIn();
      await page.goto(`/invite?token=${await plantInvitation(PROVIDER_ADDRESS)}`);
      await button(page, `Accept with ${OIDC_STUB_LABEL}`).click();
      // The plain invitation has the same button, so the form alone would not prove the provider answered
      await page.waitForURL("**/invite/sso");
    },
    ready: accountForm,
  },
  {
    name: "sign-up through a provider",
    signedOut: true,
    prepare: () =>
      withDb((db) =>
        db
          .collection("settings")
          .updateOne({}, { $set: { signUpDomains: [PROVIDER_ADDRESS.split("@")[1]] } }, { upsert: true })
      ),
    open: async (page) => {
      await nextProviderSignIn();
      await page.goto("/login");
      await button(page, `Continue with ${OIDC_STUB_LABEL}`).click();
    },
    ready: accountForm,
  },
]);
