import { test, expect } from "@playwright/test";
import mongoose from "mongoose";
import { DEFAULT_ORGANISATION_ID } from "@/lib/organisation-field";
import { cutOffAtTheRight, expectNoHorizontalPageScroll, expectNothingClippedIn } from "./reachable";
import { ADMIN_ID, E2E_MONGODB_URI, PROJECT_ID, PROJECT_KEY, WORKER_ID, seed } from "./seed";
import { signIn } from "./session";
import { measureSection, missingWidth } from "./settings-measure";

/**
 * BP-1225. From 768px the app's own sidebar is part of the layout, and the settings sidebar used to
 * come in at the same width: a row was left about 160px, names vanished and controls ran out of
 * their card. The settings sidebar waits for 1024 now.
 */

const LONG_NAME = "Customer onboarding and billing platform";

const PROJECT_SECTIONS = {
  general: "Identity",
  board: "Columns",
  fields: "Categories",
  integrations: "Connections",
  workers: "Admin Lock",
  pm: "Availability & Usage",
  import: "Import Tasks",
  audit: "Recent Changes",
};

const PAGES: [path: string, card: string][] = [
  ...Object.entries(PROJECT_SECTIONS).map(
    ([section, card]) => [`/projects/${PROJECT_KEY}/settings?section=${section}`, card] as [string, string]
  ),
  ["/settings/profile", "Details"],
  ["/settings/notifications", "When to Tell You"],
  ["/settings/security", "Change Password"],
  ["/settings/tokens", "Create a Token"],
  ["/settings/machines", "Your Machines"],
  ["/settings/organisation", "Organisation"],
  ["/settings/workers", "Worker Fleet"],
  ["/settings/workers/runs", "Finished Runs"],
  [`/settings/workers/${WORKER_ID}/projects`, "Projects"],
];

test.beforeEach(async () => {
  await seed();
  if (mongoose.connection.readyState === 0) await mongoose.connect(E2E_MONGODB_URI);
  await mongoose.connection.db!
    .collection("projects")
    .updateOne({ _id: PROJECT_ID }, { $set: { name: LONG_NAME } });
  // A machine nobody owns reaches no project, and its page has no rows to measure
  await mongoose.connection.db!
    .collection("workers")
    .updateOne({ _id: WORKER_ID }, { $set: { owner: ADMIN_ID } });
});

test.afterAll(async () => {
  await mongoose.disconnect();
});

for (const [path, card] of PAGES) {
  test(`${path.replace(String(WORKER_ID), ":worker")} has room for its rows at 768px`, async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 1024 });
    await signIn(page);
    await page.goto(path);
    await expect(page.getByRole("heading", { name: card, exact: true })).toBeVisible();

    await expect(page.locator('[data-settings-nav="pills"]')).toBeVisible();
    await expect(page.locator('[data-settings-nav="sidebar"]')).toBeHidden();

    const measured = await measureSection(page);
    expect(measured.column).toBeGreaterThan(400);
    expect(measured.sideways).toBeLessThanOrEqual(0);
    expect(measured.pastTheCard).toEqual([]);
  });
}

test("the Skills tab of the Agents page has room for a long name at 768px", async ({ page }) => {
  await mongoose.connection.db!.collection("skills").insertOne({
    organisation: DEFAULT_ORGANISATION_ID,
    name: "m".repeat(64),
    description: "m".repeat(200),
    files: [{ path: "SKILL.md", text: "x" }],
    source: { kind: "manual", address: "", commit: "" },
    revision: 1,
    editedBy: ADMIN_ID,
    editedAt: new Date(),
    previous: null,
  });
  await page.setViewportSize({ width: 768, height: 1024 });
  await signIn(page);
  await page.goto("/agents");
  await page.getByRole("tab", { name: "Skills" }).click();
  await expect(page.getByTestId("skills-usage")).toBeVisible();

  await expectNoHorizontalPageScroll(page);
  expect(await cutOffAtTheRight(page)).toEqual([]);
  await expectNothingClippedIn(page.getByRole("tabpanel", { name: "Skills" }).getByRole("list"));
});

test("the settings sidebar comes back at 1024px, and the pills go", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/settings`);

  await expect(page.locator('[data-settings-nav="sidebar"]')).toBeVisible();
  await expect(page.locator('[data-settings-nav="pills"]')).toBeHidden();
});

test("turning a tablet upright shows the pill of the section it is on", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/settings?section=audit`);
  await expect(page.getByRole("heading", { name: "Recent Changes" })).toBeVisible();

  await page.setViewportSize({ width: 768, height: 1024 });
  await expect(page.locator('[data-settings-nav="pills"] [aria-current]')).toBeInViewport({ ratio: 1 });
});

test("the PM agent's paired fields each have room on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/settings?section=pm`);

  for (const name of ["New link label", "New link URL"]) {
    const field = page.getByRole("textbox", { name });
    await expect(field).toBeVisible();
    expect((await field.boundingBox())!.width, name).toBeGreaterThan(150);
  }
});

// "webhook secret revealed" and "webhook secret rotated" were cut to the same words
for (const path of [`/projects/${PROJECT_KEY}/settings?section=audit`, "/settings/audit"]) {
  test(`${path} shows whichever action is chosen whole`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await signIn(page);
    await page.goto(path);
    const action = page.getByRole("combobox", { name: "Action" });
    await expect(action).toBeVisible();

    expect(await action.locator("option").count()).toBeGreaterThan(5);
    expect(await missingWidth(action)).toBe(0);
  });
}

test("a machine's projects wait in the save bar, and Discard puts the ticks back", async ({ page }) => {
  await mongoose.connection.db!
    .collection("projects")
    .updateOne({ _id: PROJECT_ID }, { $set: { repositoryUrl: "https://github.com/acme/board" } });
  await page.setViewportSize({ width: 768, height: 1024 });
  await signIn(page);
  await page.goto(`/settings/workers/${WORKER_ID}/projects`);
  const box = page.locator("label").filter({ hasText: LONG_NAME }).getByRole("checkbox");
  await expect(box).toBeEnabled();
  const before = await box.isChecked();
  await expect(page.getByText(/unsaved change/)).toHaveCount(0);

  await box.click();
  await expect(page.getByText("1 unsaved change")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save Changes" })).toBeVisible();

  await page.getByRole("button", { name: "Discard" }).click();
  await expect(box).toBeChecked({ checked: before });
  await expect(page.getByRole("button", { name: "Save Changes" })).toHaveCount(0);
});
