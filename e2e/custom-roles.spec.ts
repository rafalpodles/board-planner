import { test, expect, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { ADMIN_AUTH } from "./api";
import {
  E2E_MONGODB_URI,
  GRANT_ID,
  MEMBER_USERNAME,
  OWNER_ID,
  OWNER_USERNAME,
  PROJECT_ID,
  PROJECT_KEY,
  SIBLING_TASK_NUMBER,
  seed,
} from "./seed";
import { signIn } from "./session";
import { e2eLicence, useLicenceKey } from "./licence-key";

/**
 * BP-1181. An admin composes a role of their own in Settings → Roles, the board's owner gives it to
 * the seed's member, and the member's screens follow it. A holder of a custom role that manages
 * members cannot hand out or take away more than they hold themselves. A role in use is deleted
 * only once its holders have somewhere to go.
 */

const BOARD_GENERAL = `/projects/${PROJECT_KEY}/settings?section=general`;

async function memberRelation(): Promise<string> {
  await mongoose.connect(E2E_MONGODB_URI);
  try {
    const grant = await mongoose.connection.db!.collection("grants").findOne({ _id: GRANT_ID });
    return String(grant?.relation);
  } finally {
    await mongoose.disconnect();
  }
}

async function createRole(page: Page, name: string, from: string, tick: string[]) {
  await page.getByRole("button", { name: "New Role" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Name" }).fill(name);
  await dialog.getByLabel("Start From").selectOption({ label: from });
  for (const label of tick) await dialog.getByLabel(label).check();
  const created = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/roles" && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Create Role" }).click();
  expect((await created).status()).toBe(201);
  await expect(page.getByText(name, { exact: true })).toBeVisible();
}

async function giveMember(page: Page, roleLabel: string) {
  await page.goto(BOARD_GENERAL);
  const access = page.getByLabel(`Access for ${MEMBER_USERNAME}`);
  await access.selectOption({ label: roleLabel });
  const saved = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/members") && r.request().method() === "PUT");
  await page.getByRole("button", { name: "Save Changes" }).click();
  expect((await saved).status()).toBe(200);
  await expect(page.getByText("Access updated")).toBeVisible();
}

test.beforeEach(async ({ request }) => {
  await seed();
  await useLicenceKey(request, undefined);
});

test.afterEach(async ({ request }) => {
  await useLicenceKey(request, undefined);
});

test("on the free plan Roles offers Pro and creating one answers 402", async ({ page, request }) => {
  await signIn(page, "admin");
  await page.goto("/settings/roles");

  await expect(page.getByTestId("pro-upsell")).toContainText("Roles of Your Own");
  await expect(page.getByRole("button", { name: "New Role" })).toHaveCount(0);

  const refused = await request.post("/api/roles", {
    headers: ADMIN_AUTH,
    data: { name: "Triager", basedOn: "member", permissions: ["project.read"] },
  });
  expect(refused.status()).toBe(402);
});

test("a custom role is created, given on a board, and the holder's screens follow its permissions", async ({ page, browser, request }) => {
  await useLicenceKey(request, e2eLicence());
  await signIn(page, "admin");
  await page.goto("/settings/roles");
  await createRole(page, "Triager", "Commenter", ["Move tasks between columns and approve their pull requests"]);
  await expect(page.getByText("4 permissions · Not in use")).toBeVisible();

  const ownerContext = await browser.newContext();
  const ownerPage = await ownerContext.newPage();
  await signIn(ownerPage, "owner");
  await giveMember(ownerPage, "Triager");
  expect(await memberRelation()).toMatch(/^[0-9a-f]{24}$/);
  await expect(ownerPage.getByLabel(`Access for ${MEMBER_USERNAME}`)).toHaveValue(await memberRelation());
  await ownerContext.close();

  const memberContext = await browser.newContext();
  const memberPage = await memberContext.newPage();
  await signIn(memberPage, "member");
  await memberPage.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`);
  await expect(memberPage.getByRole("textbox", { name: "Task title" })).toBeVisible();
  await expect(memberPage.getByRole("textbox", { name: "Task title" })).not.toBeEditable();
  await expect(memberPage.getByTestId("status-read-only")).toHaveCount(0);
  await expect(memberPage.getByRole("combobox", { name: "Status" }).first()).toBeVisible();
  await expect(memberPage.getByRole("button", { name: /^Watch/ })).toBeVisible();
  await memberContext.close();

  await page.reload();
  await expect(page.getByText("4 permissions · 1 on boards")).toBeVisible();
});

test("a member manager on a custom role cannot take an owner's role away, and a role in use is deleted with its holders moved", async ({
  page,
  browser,
  request,
}) => {
  await useLicenceKey(request, e2eLicence());
  await signIn(page, "admin");
  await page.goto("/settings/roles");
  await createRole(page, "Gatekeeper", "Member", ["Decide who has access, and with which role"]);

  const ownerContext = await browser.newContext();
  const ownerPage = await ownerContext.newPage();
  await signIn(ownerPage, "owner");
  await giveMember(ownerPage, "Gatekeeper");
  await ownerContext.close();

  const memberContext = await browser.newContext();
  const memberPage = await memberContext.newPage();
  await signIn(memberPage, "member");
  await memberPage.goto(BOARD_GENERAL);
  const ownerAccess = memberPage.getByLabel(`Access for ${OWNER_USERNAME}`);
  await expect(ownerAccess).toHaveValue("owner");
  await expect(ownerAccess).toBeDisabled();
  await expect(memberPage.getByLabel("Project name")).toHaveCount(0);
  const ownAccess = memberPage.getByLabel(`Access for ${MEMBER_USERNAME}`);
  await expect(ownAccess).toBeEnabled();
  await expect(ownAccess.locator("option")).toContainText(["Member", "Commenter", "Viewer", "Gatekeeper"]);
  await expect(ownAccess.locator("option", { hasText: /^Owner$/ })).toHaveCount(0);

  // The picker no longer offers it; the server refuses it whatever sends it
  const refused = await memberPage.evaluate(
    async ({ url, userId }) => {
      const res = await fetch(url, { method: "PUT", headers: { "x-e2e-direct": "1", "content-type": "application/json" }, body: JSON.stringify({ userId, relation: "viewer" }) });
      return { status: res.status, error: ((await res.json()) as { error?: string }).error };
    },
    { url: `/api/projects/${PROJECT_ID}/members`, userId: String(OWNER_ID) }
  );
  expect(refused.status).toBe(403);
  expect(refused.error).toMatch(/You can only give or take away a role whose every permission you hold/);
  await memberPage.reload();
  await expect(memberPage.getByLabel(`Access for ${OWNER_USERNAME}`)).toHaveValue("owner");
  await memberContext.close();

  await page.reload();
  await page.getByRole("button", { name: "Delete Gatekeeper" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("1 on boards");
  await dialog.getByLabel("Move Them To").selectOption({ label: "Commenter" });
  const deleted = page.waitForResponse((r) => new URL(r.url()).pathname.startsWith("/api/roles/") && r.request().method() === "DELETE");
  await dialog.getByRole("button", { name: "Delete Role" }).click();
  expect((await deleted).status()).toBe(200);
  await expect(page.getByText("Gatekeeper", { exact: true })).toHaveCount(0);
  expect(await memberRelation()).toBe("commenter");
});

test("Roles works on a phone", async ({ page, request }) => {
  await useLicenceKey(request, e2eLicence());
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, "admin");
  await page.goto("/settings/roles");
  await createRole(page, "Reader plus", "Viewer", ["Watch tasks"]);
  const row = page.getByRole("listitem").filter({ hasText: "Reader plus" });
  const box = await row.boundingBox();
  expect(box && box.x + box.width).toBeLessThanOrEqual(390);
});
