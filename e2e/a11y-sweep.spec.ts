import { test, expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { createHash, randomBytes } from "crypto";
import mongoose from "mongoose";
import { DEFAULT_ORGANISATION_ID } from "@/lib/organisation-field";
import { OIDC_STUB_LABEL, OIDC_STUB_URL } from "../playwright.config";
import { ADMIN_AUTH, SAME_ORIGIN } from "./api";
import { boardWithHistory } from "./insights-board";
import {
  ADMIN_ID,
  E2E_MONGODB_URI,
  MEMBER_ID,
  MINE_ACTIVE_TITLE,
  PLANNING_SPRINT_NAME,
  PROJECT_ID,
  PROJECT_KEY,
  PROJECT_NAME,
  SIBLING_TASK_ID,
  SIBLING_TASK_NUMBER,
  SIBLING_TASK_TITLE,
  WORKER_NAME,
  seed,
  seedMyTasks,
  seedRepository,
  seedReviewQueue,
  seedSecondProject,
  seedSprintPlanning,
} from "./seed";
import { signIn } from "./session";

/**
 * BP-703. An axe sweep beside the hand-written accessibility specs, which cover the screens
 * somebody thought about; this one covers every main screen and the dialogs opened from them.
 *
 * WCAG 2.0 and 2.1, levels A and AA — axe's `best-practice` rules are left out, being advice
 * rather than conformance. Nothing is baselined: every screen must report zero violations, so a
 * new one fails the job that introduced it instead of joining a list nobody reads.
 *
 * Each screen waits for something only its loaded state can show, because a spinner has nothing
 * on it to violate.
 *
 * Every screen is swept again in dark for the two rules that compare colours (BP-1090); the rest
 * read the markup, which the theme does not touch. `dark-theme.spec.ts` keeps the assertions axe
 * cannot make, such as a surface that should be dark and a colour that is project data.
 */

const WCAG_A_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

async function violations(page: Page, axe = new AxeBuilder({ page }).withTags(WCAG_A_AA)): Promise<string[]> {
  const { violations } = await axe.analyze();
  return violations.map(
    (v) =>
      `${v.id}: ${v.help}\n${v.nodes
        .map((n) => `    ${n.target.join(" ")} — ${n.failureSummary?.split("\n")[1]?.trim()}`)
        .join("\n")}`
  );
}

async function withDb<T>(fn: (db: mongoose.mongo.Db) => Promise<T>): Promise<T> {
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

async function seedCatalog() {
  const { seedAgents } = await import("@/lib/agent-seed");
  const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
  await withDb(() => seedAgents(scopedToDefaultOrganisation()));
}

const COMMENT_LINK = "the guide";

async function seedCommentWithLink(request: APIRequestContext) {
  const posted = await request.post(`/api/projects/${PROJECT_ID}/tasks/${SIBLING_TASK_ID}/comments`, {
    headers: ADMIN_AUTH,
    data: { body: `Start from [${COMMENT_LINK}](https://example.com/guide) before anything else.` },
  });
  expect(posted.status(), await posted.text()).toBe(201);
}

const SKILL_NAME = "release-notes";

async function seedSkill() {
  const now = new Date();
  await withDb((db) =>
    db.collection("skills").insertOne({
      organisation: DEFAULT_ORGANISATION_ID,
      name: SKILL_NAME,
      description: "Writes the release notes",
      files: [
        { path: "SKILL.md", text: "One line for each change." },
        { path: "references/format.md", text: "- New: ..." },
      ],
      source: { kind: "manual", address: "", commit: "" },
      revision: 1,
      editedBy: ADMIN_ID,
      editedAt: now,
      previous: null,
      createdAt: now,
      updatedAt: now,
    })
  );
}

async function openSkills(page: Page) {
  await page.goto("/agents");
  await page.getByRole("tab", { name: "Skills" }).click();
}

const INSIGHTS_KEY = "AXE";

async function seedInsights(request: APIRequestContext) {
  await withDb((db) =>
    db
      .collection("organisations")
      .updateOne(
        { _id: DEFAULT_ORGANISATION_ID },
        { $set: { "entitlements.plan": "pro", "entitlements.features": [] } },
        { upsert: true }
      )
  );
  await boardWithHistory(request, INSIGHTS_KEY);
}

async function plantInvitation(email: string) {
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

async function machineAsksToEnrol(page: Page) {
  const asked = await page.request.post("/api/workers/enrolment/device", {
    headers: { ...SAME_ORIGIN, "x-cp-protocol": "1" },
    data: { name: "sweep-laptop", host: "sweep-laptop.local" },
  });
  expect(asked.status(), await asked.text()).toBe(201);
  const { verificationUrl } = (await asked.json()) as { verificationUrl: string };
  await page.goto(new URL(verificationUrl).pathname);
}

const NOTIFICATION_TITLE = `${PROJECT_KEY}-${SIBLING_TASK_NUMBER} assigned to you`;

async function seedNotification() {
  await withDb((db) =>
    db.collection("notifications").insertOne({
      recipient: ADMIN_ID,
      type: "task_assigned",
      project: PROJECT_ID,
      actor: MEMBER_ID,
      title: NOTIFICATION_TITLE,
      body: SIBLING_TASK_TITLE,
      read: false,
      inApp: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
  );
}

const BOARD = `/projects/${PROJECT_KEY}`;

const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
// The sidebar's machines panel links a held task too; a card is the page's own
const firstCard = (page: Page) => page.locator(`#main-content a[href^="${BOARD}/tasks/"]`).first();
const statusPicker = (page: Page) => page.getByRole("combobox", { name: "Status", exact: true });

async function onTheBoard(page: Page) {
  await page.goto(BOARD);
  await expect(firstCard(page)).toBeVisible();
}

interface Screen {
  name: string;
  signedOut?: boolean;
  prepare?: (request: APIRequestContext) => Promise<unknown>;
  open: (page: Page) => Promise<unknown>;
  ready: (page: Page) => Locator;
}

const at = (path: string) => async (page: Page) => page.goto(path);

const SCREENS: Screen[] = [
  { name: "sign-in", signedOut: true, open: at("/login"), ready: (page) => button(page, "Sign In") },
  {
    name: "forgotten password",
    signedOut: true,
    open: at("/forgot"),
    ready: (page) => heading(page, "Forgot Your Password?"),
  },
  {
    name: "new password",
    signedOut: true,
    open: at("/reset?token=cpr_read-only-when-the-form-is-sent"),
    ready: (page) => heading(page, "Choose a New Password"),
  },
  {
    name: "confirm an address",
    signedOut: true,
    open: at("/confirm-email#token=cpe_read-only-when-the-button-is-pressed"),
    ready: (page) => button(page, "Confirm This Address"),
  },
  {
    name: "invitation",
    signedOut: true,
    open: async (page) => page.goto(`/invite?token=${await plantInvitation("invited@sweep.example.com")}`),
    ready: (page) => button(page, `Accept with ${OIDC_STUB_LABEL}`),
  },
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
  {
    name: "connecting a machine",
    prepare: () => seedRepository({ repositoryUrl: "https://github.com/owner/repo" }),
    open: machineAsksToEnrol,
    ready: (page) => page.getByRole("radio"),
  },
  { name: "projects", open: at("/projects"), ready: (page) => page.getByRole("link", { name: PROJECT_NAME }).first() },
  { name: "new project", open: at("/projects/new?by=hand"), ready: (page) => heading(page, "New Project") },
  { name: "agent setup", open: at("/projects/new"), ready: (page) => heading(page, "Let Your Coding Agent Set This Up") },
  { name: "agent setup for a board", open: at(`/setup/agent?project=${PROJECT_KEY}`), ready: (page) => heading(page, `Let Your Coding Agent Connect This Mac to ${PROJECT_KEY}`) },
  { name: "board", open: at(BOARD), ready: firstCard },
  {
    name: "list",
    open: async (page) => {
      await onTheBoard(page);
      await button(page, "List").click();
    },
    ready: (page) => page.getByRole("row").filter({ hasText: SIBLING_TASK_TITLE }),
  },
  {
    name: "new task dialog",
    open: async (page) => {
      await onTheBoard(page);
      await page.getByRole("button", { name: "New Task" }).click();
    },
    // AI Assist renders last, once its availability check has answered
    ready: (page) => page.getByRole("dialog", { name: "New Task" }).getByPlaceholder("Describe what you need"),
  },
  {
    name: "board filters",
    open: async (page) => {
      await onTheBoard(page);
      await page.getByRole("button", { name: /Filters/ }).first().click();
    },
    ready: (page) => page.getByRole("dialog", { name: "Filters" }),
  },
  {
    name: "keyboard shortcuts",
    open: async (page) => {
      await onTheBoard(page);
      await page.keyboard.press("?");
    },
    ready: (page) => page.getByRole("dialog", { name: "Keyboard Shortcuts" }),
  },
  {
    name: "search layer",
    open: async (page) => {
      await onTheBoard(page);
      await page.keyboard.press("ControlOrMeta+k");
      await expect(page.getByRole("dialog", { name: "Search" })).toBeVisible();
      await page.keyboard.type("free");
    },
    ready: (page) => page.getByRole("dialog", { name: "Search" }).getByText(SIBLING_TASK_TITLE),
  },
  {
    name: "task over the board",
    open: async (page) => {
      await onTheBoard(page);
      await firstCard(page).click();
    },
    ready: statusPicker,
  },
  {
    name: "task page",
    open: at(`${BOARD}/tasks/${SIBLING_TASK_NUMBER}`),
    ready: (page) => statusPicker(page).filter({ visible: true }).first(),
  },
  {
    name: "a comment with a link",
    prepare: seedCommentWithLink,
    open: at(`${BOARD}/tasks/${SIBLING_TASK_NUMBER}`),
    ready: (page) => page.getByRole("main").getByRole("link", { name: COMMENT_LINK, exact: true }).first(),
  },
  {
    name: "sprints",
    prepare: seedSprintPlanning,
    open: at(`${BOARD}/sprints`),
    ready: (page) => page.getByText(PLANNING_SPRINT_NAME).first(),
  },
  {
    name: "new sprint dialog",
    prepare: seedSprintPlanning,
    open: async (page) => {
      await page.goto(`${BOARD}/sprints`);
      await button(page, "New Sprint").click();
    },
    ready: (page) => page.getByRole("dialog").filter({ has: page.getByText("Start Date") }),
  },
  {
    name: "search page",
    open: at("/search?q=free"),
    ready: (page) => page.getByRole("main").getByText(SIBLING_TASK_TITLE).first(),
  },
  { name: "dashboard", open: at(`${BOARD}/dashboard`), ready: (page) => heading(page, "Status Breakdown") },
  { name: "insights on Free", open: at(`${BOARD}/insights`), ready: (page) => page.getByTestId("insights-upsell") },
  {
    name: "insights with data",
    prepare: seedInsights,
    open: at(`/projects/${INSIGHTS_KEY}/insights`),
    // The upsell draws tiles too, over sample data: a plotted task is what only a live board has
    ready: (page) => page.getByTestId("insights-live").getByTestId("insights-scatter").locator("circle").first(),
  },
  ...(
    [
      ["general", "General"],
      ["board", "Board"],
      ["fields", "Task Fields"],
      ["notifications", "My Notifications"],
      ["integrations", "Integrations"],
      ["workers", "Workers"],
      ["pm", "PM Agent"],
      ["import", "Import"],
      ["audit", "Audit Log"],
    ] as const
  ).map(([section, title]) => ({
    name: `project settings: ${section}`,
    open: at(`${BOARD}/settings?section=${section}`),
    ready: (page: Page) => heading(page, title),
  })),
  {
    name: "my tasks",
    prepare: seedMyTasks,
    open: at("/my-tasks"),
    ready: (page) => page.getByText(MINE_ACTIVE_TITLE),
  },
  {
    name: "my tasks: waiting for me",
    prepare: async () => {
      await seedSecondProject();
      await seedReviewQueue();
    },
    open: async (page) => {
      await page.goto("/my-tasks");
      await page.getByRole("button", { name: /^Answer / }).click({ timeout: 90_000 });
      // A press is not taken while the list moves, and the question moves it when it opens
      await expect(page.getByTestId("question-panel")).toBeVisible();
      await page.getByRole("button", { name: /^Review Change / }).click();
    },
    ready: (page) => page.getByTestId("decision-panel"),
  },
  {
    name: "notifications",
    prepare: seedNotification,
    open: at("/notifications"),
    ready: (page) => page.getByText(NOTIFICATION_TITLE),
  },
  {
    name: "agents",
    prepare: seedCatalog,
    open: at("/agents"),
    ready: (page) => page.getByRole("link", { name: /Default/ }).first(),
  },
  {
    name: "agent editor",
    prepare: seedCatalog,
    open: async (page) => {
      await page.goto("/agents");
      await page.getByRole("link", { name: /Default/ }).first().click();
    },
    ready: (page) => page.getByRole("heading", { name: /^Default/ }).first(),
  },
  { name: "skills", prepare: seedSkill, open: openSkills, ready: (page) => page.getByRole("button", { name: SKILL_NAME, exact: true }) },
  {
    name: "skill editor",
    prepare: seedSkill,
    open: async (page) => {
      await openSkills(page);
      await page.getByRole("button", { name: SKILL_NAME, exact: true }).click();
    },
    ready: (page) => page.getByRole("dialog").getByLabel("File Name"),
  },
  { name: "PM chat", open: at(`${BOARD}/pm`), ready: (page) => page.getByPlaceholder(/Message the PM/) },
  {
    name: "settings: users",
    open: at("/settings/users"),
    ready: (page) => page.getByText("@member", { exact: true }),
  },
  { name: "settings: email", open: at("/settings/email"), ready: (page) => heading(page, "Mail Server") },
  {
    name: "settings: worker fleet",
    open: at("/settings/workers"),
    ready: (page) => page.getByRole("row").filter({ hasText: WORKER_NAME }).first(),
  },
  { name: "settings: run history", open: at("/settings/workers/runs"), ready: (page) => heading(page, "Run History") },
  { name: "settings: machines", open: at("/settings/machines"), ready: (page) => heading(page, "Machines") },
  { name: "settings: audit", open: at("/settings/audit"), ready: (page) => heading(page, "Audit Log") },
  { name: "settings: agents", open: at("/settings/agents"), ready: (page) => page.getByRole("switch", { name: /^PM agent for / }).first() },
  { name: "settings: profile", open: at("/settings/profile"), ready: (page) => heading(page, "Details") },
  { name: "settings: tokens", open: at("/settings/tokens"), ready: (page) => heading(page, "Create a Token") },
  {
    name: "settings: notifications",
    open: at("/settings/notifications"),
    ready: (page) => heading(page, "When to Tell You"),
  },
  { name: "settings: security", open: at("/settings/security"), ready: (page) => heading(page, "Change Password") },
  { name: "settings: preferences", open: at("/settings/preferences"), ready: (page) => page.getByRole("switch", { name: "Collapse Empty Columns" }) },
  { name: "settings: AI key", open: at("/settings/ai-keys"), ready: (page) => heading(page, "OpenRouter Key") },
  { name: "settings: export", open: at("/settings/export"), ready: (page) => heading(page, "Export") },
  // The licence screen is the organisation's: /settings/licence redirects there
  { name: "settings: organisation", open: at("/settings/organisation"), ready: (page) => heading(page, "Licence") },
  { name: "settings: single sign-on", open: at("/settings/sso"), ready: (page) => heading(page, "Single Sign-On") },
];

test.beforeEach(seed);

async function arrive(page: Page, request: APIRequestContext, screen: Screen) {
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

const inDark = (page: Page) => page.addInitScript(() => localStorage.setItem("theme", "dark"));

const contrast = (page: Page) => violations(page, new AxeBuilder({ page }).withRules(["color-contrast", "link-in-text-block"]));

for (const screen of SCREENS) {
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

test("the sweep reports an unlabelled button, so a clean result means something", async ({ page }) => {
  await signIn(page);
  await onTheBoard(page);
  expect(await violations(page)).toEqual([]);

  await page.getByRole("main").evaluate((main) => {
    const unlabelled = document.createElement("button");
    unlabelled.innerHTML = '<svg width="16" height="16" aria-hidden="true"></svg>';
    main.prepend(unlabelled);
  });
  expect((await violations(page)).map((v) => v.split(":")[0])).toEqual(["button-name"]);
});

test("the dark pass reports unreadable text, so a clean result means something", async ({ page }) => {
  await inDark(page);
  await signIn(page);
  await onTheBoard(page);
  expect(await contrast(page)).toEqual([]);

  await page.getByRole("main").evaluate((main) => {
    const unreadable = document.createElement("p");
    unreadable.textContent = "Nearly the colour of the page";
    // Not the page's own colour: axe calls an exact 1:1 undecided rather than a violation
    unreadable.style.color = "#3f3f46";
    main.prepend(unreadable);
  });
  expect((await contrast(page)).map((v) => v.split(":")[0])).toEqual(["color-contrast"]);
});
