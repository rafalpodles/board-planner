import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { JIRA_STUB_URL } from "../playwright.config";
import { E2E_MONGODB_URI, PROJECT_ID, PROJECT_KEY, seed } from "./seed";
import { signIn } from "./session";
import { SAME_ORIGIN } from "./api";
import { e2eLicence, useLicenceKey } from "./licence-key";

/**
 * BP-686. A board connected to a Jira project: its issues come in as tasks and keep up with Jira.
 * Jira is `jira-stub.mjs`, built from Atlassian's public documentation, not a real site.
 */

const SETTINGS = `/projects/${PROJECT_KEY}/settings?section=integrations`;
const PROJECT = `/api/projects/${PROJECT_KEY}`;
const SYNC = `${PROJECT}/jira/sync`;
const STATUSES = `${PROJECT}/jira/statuses`;
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

interface Issue {
  id: string;
  key: string;
  type?: string;
  summary: string;
  status?: string;
  priority?: string;
  description?: string;
  duedate?: string;
  updated: string;
  resolutiondate?: string;
}

const LOGIN: Issue = {
  id: "90001",
  key: "ABC-1",
  summary: "Fix the login",
  status: "In Progress",
  priority: "Highest",
  description: "h2. Steps\nOpen the page",
  duedate: "2027-05-01",
  updated: minutesAgo(50),
};
const CALL: Issue = { id: "90002", key: "ABC-2", summary: "Call the customer back", status: "Waiting For Customer", updated: minutesAgo(40) };
const OLD: Issue = { id: "90003", key: "ABC-3", summary: "Finished long ago", status: "Done", updated: minutesAgo(60 * 24 * 90) };

async function db() {
  if (mongoose.connection.readyState === 0) await mongoose.connect(E2E_MONGODB_URI);
  const handle = mongoose.connection.db;
  if (!handle) throw new Error("no database handle");
  return handle;
}

const fromJira = async () => (await db()).collection("tasks").find({ "externalRef.source": "Jira" }).sort({ taskNumber: 1 }).toArray();
const inJira = (request: APIRequestContext, issues: Issue[], over: object = {}) => request.post(`${JIRA_STUB_URL}/control`, { data: { issues, ...over } });

async function openJira(page: Page) {
  await page.goto(SETTINGS);
  const picker = page.getByRole("button", { name: /Add Integration/ });
  const jira = page.getByRole("button", { name: /^Jira/ });
  await expect(picker.or(jira).first()).toBeVisible();
  await expect(async () => {
    if (!(await jira.first().isVisible())) await picker.click();
    if (!(await page.getByRole("button", { name: /^Jira/, expanded: true }).isVisible())) await jira.first().click();
    await expect(page.getByRole("button", { name: /^Jira/, expanded: true })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
}

async function save(page: Page) {
  const saved = page.waitForResponse((r) => r.url().endsWith(PROJECT) && r.request().method() === "PUT");
  await page.getByRole("button", { name: "Save Changes" }).click();
  expect((await saved).status()).toBe(200);
}

async function connect(page: Page, token = "jira-e2e-token") {
  await openJira(page);
  await page.getByLabel("Site").fill(JIRA_STUB_URL);
  await page.getByLabel("Jira Project Key").fill("ABC");
  await page.getByLabel("Account E-Mail").fill("sync@example.com");
  await page.getByLabel("API Token").fill(token);
  await save(page);
}

async function syncNow(page: Page) {
  const answered = page.waitForResponse((r) => r.url().endsWith(SYNC) && r.request().method() === "POST");
  await page.getByRole("button", { name: "Sync Now" }).click();
  return (await answered).status();
}

test.beforeEach(async ({ request }) => {
  await seed();
  for (const name of ["trackerlinks", "trackersyncs"]) await (await db()).collection(name).deleteMany({});
  await useLicenceKey(request, e2eLicence());
  await inJira(request, [LOGIN, CALL, OLD]);
});

test.afterEach(async ({ request }) => {
  await useLicenceKey(request, undefined);
  await inJira(request, []);
  for (const name of ["trackerlinks", "trackersyncs"]) await (await db()).collection(name).deleteMany({});
  await (await db()).collection("users").deleteMany({ username: "connector-jira" });
  await mongoose.disconnect();
});

test("a free instance is refused at every door, and nothing is asked of Jira", async ({ page, request }) => {
  await useLicenceKey(request, undefined);
  await signIn(page);
  await openJira(page);
  await expect(page.getByTestId("pro-upsell").filter({ hasText: "Jira Sync" })).toContainText("Importing a Jira export file is free");
  await expect(page.getByLabel("Jira Project Key")).toHaveCount(0);

  const refusals = [
    await page.request.post(SYNC, { headers: SAME_ORIGIN, data: {} }),
    await page.request.get(STATUSES),
    await page.request.put(PROJECT, { headers: SAME_ORIGIN, data: { jiraProjectKey: "ABC" } }),
  ];
  for (const refused of refusals) {
    expect(refused.status()).toBe(402);
    expect(await refused.json()).toMatchObject({ feature: "integrations.jira", plan: "free" });
  }
  expect(await (await request.get(`${JIRA_STUB_URL}/log`)).json()).toEqual([]);
});

test("issues come in as tasks where their status points, and a later change in Jira follows", async ({ page, request }) => {
  await signIn(page);
  await connect(page);

  const column = page.getByLabel("Column for Waiting For Customer");
  await expect(column).toHaveValue("");
  await column.selectOption("needs_human_review");
  await save(page);
  expect(await syncNow(page)).toBe(200);
  await expect(page.getByTestId("toast").last()).toHaveText("2 tasks created and 0 updated from Jira");

  const [login, call] = await fromJira();
  expect(login).toMatchObject({
    title: "Fix the login",
    status: "in_progress",
    priority: "urgent",
    description: expect.stringContaining("## Steps"),
    externalRef: { source: "Jira", id: "ABC-1" },
  });
  expect(login.dueDate.toISOString().slice(0, 10)).toBe("2027-05-01");
  expect(call).toMatchObject({ title: "Call the customer back", status: "needs_human_review" });
  expect(await fromJira()).toHaveLength(2);

  await page.goto(`/projects/${PROJECT_KEY}`);
  await expect(page.getByText("Fix the login")).toBeVisible();

  const finished = minutesAgo(0);
  await inJira(request, [{ ...LOGIN, summary: "Fix the login page", status: "Done", updated: finished, resolutiondate: finished }, CALL, OLD]);
  await openJira(page);
  expect(await syncNow(page)).toBe(200);
  await expect(page.getByTestId("toast").last()).toHaveText("0 tasks created and 1 updated from Jira");

  const after = await fromJira();
  expect(after).toHaveLength(2);
  expect(after[0]).toMatchObject({ _id: login._id, title: "Fix the login page", status: "done" });

  await page.goto(`/projects/${PROJECT_KEY}/tasks/${login.taskNumber}`);
  await page.getByRole("tab", { name: /History/ }).click();
  await expect(page.getByText("Jira Sync").first()).toBeVisible();

  await openJira(page);
  expect(await syncNow(page)).toBe(200);
  await expect(page.getByTestId("toast").last()).toHaveText("No changes since the last sync");
});

test("changes made on the board go to Jira, and a new task becomes an issue once a type is chosen", async ({ page, request }) => {
  const inJiraNow = async (): Promise<Issue[]> => (await request.get(`${JIRA_STUB_URL}/issues`)).json();
  const create = (title: string) => page.request.post(`${PROJECT}/tasks`, { headers: SAME_ORIGIN, data: { title, description: "**Why** it matters", status: "in_progress" } });
  await signIn(page);
  await connect(page);
  expect(await syncNow(page)).toBe(200);
  const [login] = await fromJira();

  await page.goto(`/projects/${PROJECT_KEY}/tasks/${login.taskNumber}`);
  const renamed = page.waitForResponse((r) => r.url().endsWith(`/tasks/${login._id}`) && r.request().method() === "PUT");
  await page.getByLabel("Task title").fill("Fix the login for everybody");
  expect((await renamed).status()).toBe(200);
  expect((await create("Older than the choice")).status()).toBe(201);

  await openJira(page);
  await page.getByLabel("New Tasks in Jira").selectOption("Bug");
  await save(page);
  expect((await create("Made on the board")).status()).toBe(201);
  expect(await syncNow(page)).toBe(200);
  await expect(page.getByTestId("toast").last()).toHaveText("2 tasks sent to Jira");

  const issues = await inJiraNow();
  expect(issues.find(({ key }) => key === "ABC-1")).toMatchObject({ summary: "Fix the login for everybody", status: "In Progress", priority: "Highest" });
  expect(issues).toHaveLength(4);
  expect(issues[3]).toMatchObject({ key: "ABC-4", type: "Bug", summary: "Made on the board", status: "In Progress", description: "*Why* it matters" });
  const [, , made] = await fromJira();
  expect(made).toMatchObject({ title: "Made on the board", externalRef: { source: "Jira", id: "ABC-4" } });

  expect(await syncNow(page)).toBe(200);
  await expect(page.getByTestId("toast").last()).toHaveText("No changes since the last sync");
  expect(await fromJira()).toHaveLength(3);
  expect(await inJiraNow()).toHaveLength(4);
});

test("a move the workflow in Jira does not allow is listed with its task until it goes through", async ({ page, request }) => {
  await signIn(page);
  await connect(page);
  await expect(page.getByTestId("jira-sync-state")).toHaveText("Not synced yet.");
  expect(await syncNow(page)).toBe(200);
  await expect(page.getByTestId("jira-sync-state")).toContainText("Last synced just now.");
  const [login] = await fromJira();
  const move = (status: string) => page.request.patch(`${PROJECT}/tasks/${login._id}/status`, { headers: SAME_ORIGIN, data: { status } });

  await inJira(request, [LOGIN, CALL], { ways: ["To Do"] });
  expect((await move("done")).status()).toBe(200);
  expect(await syncNow(page)).toBe(200);
  const state = page.getByTestId("jira-sync-state");
  await expect(state).toContainText("Not in Step With Jira (1)");
  await expect(state).toContainText("no way from In Progress");
  await expect(state.getByRole("link", { name: `${PROJECT_KEY}-${login.taskNumber} Fix the login` })).toHaveAttribute("href", `/projects/${PROJECT_KEY}/tasks/${login.taskNumber}`);

  await inJira(request, [LOGIN, CALL]);
  expect((await move("in_progress")).status()).toBe(200);
  expect(await syncNow(page)).toBe(200);
  await expect(state).not.toContainText("Not in Step");
});

test("what Jira refuses is said in words, and its own trouble is not taken for this server's", async ({ page, request }) => {
  await signIn(page);
  await connect(page, "wrong-token");

  await expect(page.getByRole("alert").filter({ hasText: "did not accept the account e-mail and API token" })).toBeVisible();
  expect(await syncNow(page)).toBe(502);
  await expect(page.getByTestId("toast").last()).toContainText("did not accept the account e-mail and API token");

  await page.getByLabel("API Token").fill("jira-e2e-token");
  await save(page);
  await expect(page.getByLabel("Column for In Progress")).toBeVisible();
  await inJira(request, [LOGIN], { refuseWith: 429 });
  expect(await syncNow(page)).toBe(502);
  await expect(page.getByTestId("toast").last()).toContainText("Try again in 30 seconds");
  expect(await fromJira()).toEqual([]);

  const stored = await (await db()).collection("projects").findOne({ _id: PROJECT_ID });
  expect(stored?.jiraToken).toBeTruthy();
  expect(JSON.stringify(stored)).not.toContain("jira-e2e-token");
});
