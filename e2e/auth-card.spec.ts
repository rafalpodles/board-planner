import { test, expect, type Page } from "@playwright/test";
import { seed } from "./seed";

/**
 * BP-1203 — every page a person meets before they are signed in, and the OAuth consent page a
 * coding agent sends them to, share one layout: the mark above a 400px card with one title-xl
 * heading. The consent page is a server-rendered string with its own stylesheet, so it is the one
 * that can drift from the app's tokens and its light theme.
 */

test.beforeEach(seed);

const PAGES = [
  { path: "/login", heading: "Board Planner" },
  { path: "/forgot", heading: "Forgot your password?" },
  { path: "/reset", heading: "This link is incomplete" },
  { path: "/reset?token=not-a-real-token", heading: "Choose a new password" },
  { path: "/invite", heading: "This link is incomplete" },
  { path: "/confirm-email#token=not-a-real-token", heading: "Confirm this email address" },
];

async function cardOf(page: Page) {
  const card = page.locator("[data-auth-card]");
  await expect(card).toHaveCount(1);
  await expect(card.getByRole("heading", { level: 1 })).toHaveCount(1);
  const mark = card.locator("img").first();
  await expect(mark).toBeVisible();
  await expect.poll(() => mark.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(0);
  return card;
}

async function registerClient(page: Page): Promise<string> {
  const registration = await page.request.post("/oauth/register", {
    data: { client_name: "E2E AuthCard Client", redirect_uris: ["http://127.0.0.1:9/callback"] },
  });
  expect(registration.status(), await registration.text()).toBe(201);
  return (await registration.json()).client_id;
}

function authorizeUrl(clientId: string): string {
  return `/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: "http://127.0.0.1:9/callback",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSStw-cM",
    code_challenge_method: "S256",
    scope: "mcp",
    state: "s",
  })}`;
}

test("BP-1203: the public pages share one AuthCard, 400px wide and centred", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  for (const { path, heading } of PAGES) {
    await page.goto(path);
    const card = await cardOf(page);
    await expect(card.getByRole("heading", { level: 1, name: heading })).toBeVisible();

    const box = await card.locator("h1").evaluate((h1) => {
      const surface = h1.closest(".rounded-container") as HTMLElement;
      const rect = surface.getBoundingClientRect();
      const style = getComputedStyle(surface);
      return { width: rect.width, left: rect.left, radius: style.borderTopLeftRadius, padding: style.paddingTop };
    });
    expect(box, path).toEqual({ width: 400, left: 440, radius: "12px", padding: "32px" });
  }

  await page.goto("/login");
  const signIn = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(signIn).toBeVisible();
  expect((await signIn.boundingBox())?.height).toBe(48);
});

test("BP-1203: the consent page wears the app's tokens in the reader's colour scheme", async ({ page }) => {
  const clientId = await registerClient(page);
  const surfaces = async () =>
    page.evaluate(() => ({
      ground: getComputedStyle(document.body).backgroundColor,
      card: getComputedStyle(document.querySelector(".card")!).backgroundColor,
      text: getComputedStyle(document.body).color,
    }));

  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(authorizeUrl(clientId));
  await cardOf(page);
  await expect(page.getByRole("heading", { level: 1, name: "Sign in to Board Planner" })).toBeVisible();
  expect(await surfaces()).toEqual({ ground: "rgb(250, 250, 250)", card: "rgb(255, 255, 255)", text: "rgb(23, 23, 23)" });

  await page.emulateMedia({ colorScheme: "dark" });
  expect(await surfaces()).toEqual({ ground: "rgb(20, 20, 21)", card: "rgb(32, 32, 35)", text: "rgb(237, 237, 237)" });

  // The sign-in form behind the look still answers: a wrong password is refused on the same page
  await page.fill("#u", "admin");
  await page.fill("#p", "not-the-password");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.locator(".err")).toContainText(/Invalid username or password|Too many failed attempts/);
  await cardOf(page);
});
