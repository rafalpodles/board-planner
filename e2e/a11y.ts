import { test, expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { createHash, randomBytes } from "crypto";
import mongoose from "mongoose";
import { ADMIN_ID, E2E_MONGODB_URI, PROJECT_ID } from "./seed";
import { signIn } from "./session";

/** What a11y-sweep.spec.ts and a11y-sweep-provider.spec.ts share: the axe runs, and a pair of tests for each screen. */

export const WCAG_A_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

export async function violations(page: Page, axe = new AxeBuilder({ page }).withTags(WCAG_A_AA)): Promise<string[]> {
  const { violations } = await axe.analyze();
  return violations.map(
    (v) =>
      `${v.id}: ${v.help}\n${v.nodes
        .map((n) => `    ${n.target.join(" ")} — ${n.failureSummary?.split("\n")[1]?.trim()}`)
        .join("\n")}`
  );
}

export async function withDb<T>(fn: (db: mongoose.mongo.Db) => Promise<T>): Promise<T> {
  const dbName = new URL(E2E_MONGODB_URI.replace(/^mongodb/, "http")).pathname.slice(1);
  if (!dbName.endsWith("_e2e")) {
    throw new Error(`Refusing to touch database "${dbName}": this fixture only runs against *_e2e`);
  }
  await mongoose.connect(E2E_MONGODB_URI);
  try {
    return await fn(mongoose.connection.db!);
  } finally {
    await mongoose.disconnect();
  }
}

export async function plantInvitation(email: string) {
  const token = `cpi_${randomBytes(32).toString("hex")}`;
  await withDb((db) =>
    db.collection("invitations").insertOne({
      email,
      role: "member",
      boards: [{ project: PROJECT_ID, relation: "member", addedBy: ADMIN_ID }],
      invitedBy: ADMIN_ID,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      status: "pending",
      acceptedBy: null,
      acceptedAt: null,
      deliveredAs: "email",
      createdAt: new Date(),
      updatedAt: new Date(),
    })
  );
  return token;
}

export const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });
export const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

export interface Screen {
  name: string;
  signedOut?: boolean;
  prepare?: (request: APIRequestContext) => Promise<unknown>;
  open: (page: Page) => Promise<unknown>;
  ready: (page: Page) => Locator;
}

export const at = (path: string) => async (page: Page) => page.goto(path);

export async function arrive(page: Page, request: APIRequestContext, screen: Screen) {
  await screen.prepare?.(request);
  if (!screen.signedOut) await signIn(page);
  await screen.open(page);
  // Turbopack compiles a route on its first visit, and a click is not covered by navigationTimeout
  await expect(screen.ready(page)).toBeVisible({ timeout: 90_000 });
  // A heading can stand while what it heads is still a spinner or a "Loading…" line
  const main = page.getByRole("main");
  await expect(main.getByText(/^Loading…?$/).filter({ visible: true })).toHaveCount(0, { timeout: 30_000 });
  await expect(main.locator(".animate-spin").filter({ visible: true })).toHaveCount(0, { timeout: 30_000 });
}

export const inDark = (page: Page) => page.addInitScript(() => localStorage.setItem("theme", "dark"));

export const contrast = (page: Page) => violations(page, new AxeBuilder({ page }).withRules(["color-contrast", "link-in-text-block"]));

/** Two tests for each screen: every rule in light, and the two that compare colours again in dark */
export function sweep(screens: readonly Screen[]) {
  for (const screen of screens) {
    test(`${screen.name} has no WCAG A or AA violations`, async ({ page, request }) => {
      await arrive(page, request, screen);
      expect(await violations(page)).toEqual([]);
    });

    test(`${screen.name} reads at AA in dark`, async ({ page, request }) => {
      await inDark(page);
      await arrive(page, request, screen);
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      expect(await contrast(page)).toEqual([]);
    });
  }
}
