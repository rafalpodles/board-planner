import crypto from "crypto";
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { GITHUB_STUB_URL } from "../playwright.config";
import { E2E_MONGODB_URI, PROJECT_ID, PROJECT_KEY, SIBLING_TASK_ID, SIBLING_TASK_NUMBER, seed, seedRepository } from "./seed";
import { signIn } from "./session";

/**
 * BP-1256. An owner sets the webhook up on the settings screen, and the deliveries here are signed with
 * the secret that screen showed, as GitHub signs them. GitHub's answers come from the stub, so a delivery
 * that claims something else is how a replayed one looks.
 */

const REPOSITORY = "e2e-org/webhook-board";
const REPO_URL = `https://github.com/${REPOSITORY}`;
const SHA = "c0ffee".padEnd(40, "0");
const SETTINGS = `/projects/${PROJECT_KEY}/settings?section=integrations`;

const pull = (over: Record<string, unknown> = {}) => ({
  number: 41,
  title: "Keep the header visible",
  state: "open",
  html_url: `${REPO_URL}/pull/41`,
  merged_at: null,
  head: { ref: `${PROJECT_KEY}-${SIBLING_TASK_NUMBER}/keep-the-header`, sha: SHA },
  updated_at: "2026-09-01T00:00:00Z",
  ...over,
});
const ran = (conclusion: string | null) => ({
  [SHA]: { check_runs: [{ name: "e2e", status: conclusion ? "completed" : "in_progress", conclusion }] },
});
const opened = { action: "opened", repository: { html_url: REPO_URL }, pull_request: pull() };
const checkRun = (conclusion: string) => ({
  action: "completed",
  repository: { html_url: REPO_URL },
  check_run: { head_sha: SHA, conclusion, pull_requests: [{ number: 41 }] },
});

async function github(request: APIRequestContext, control: Record<string, unknown>) {
  const response = await request.post(`${GITHUB_STUB_URL}/control`, { data: { repository: REPOSITORY, ...control } });
  expect(response.status()).toBe(200);
}
const pullReads = async (request: APIRequestContext) =>
  ((await (await request.get(`${GITHUB_STUB_URL}/asked`)).json()) as string[]).filter((path) => path.endsWith("/pulls/41")).length;

async function deliver(address: string, secret: string, event: string, payload: object | string) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const response = await fetch(address, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`,
    },
    body,
  });
  return { status: response.status, body: await response.json() };
}

async function storedTask() {
  if (mongoose.connection.readyState === 0) await mongoose.connect(E2E_MONGODB_URI);
  return (await mongoose.connection.db!.collection("tasks").findOne({ _id: SIBLING_TASK_ID }))!;
}

const shown = (page: Page, label: string) => page.getByRole("group", { name: label }).locator("code");
const section = (page: Page) => page.getByRole("region", { name: "GitHub Webhook" });

async function openGithub(page: Page) {
  await page.goto(SETTINGS);
  await page.getByRole("button", { name: "Configure GitHub" }).click();
  await expect(section(page)).toBeVisible();
}

async function setUp(page: Page) {
  await openGithub(page);
  await page.getByRole("button", { name: "Set Up Webhook" }).click();
  await expect(shown(page, "Secret")).toHaveText(/^[0-9a-f]{64}$/);
  await expect(section(page).getByRole("status")).toHaveText("Last delivery: never");
  return { address: (await shown(page, "Payload URL").textContent())!, secret: (await shown(page, "Secret").textContent())! };
}

test.beforeEach(async () => {
  await seed();
  await seedRepository({ repositoryUrl: REPO_URL, githubToken: "e2e-webhook-token" });
});
test.afterAll(() => mongoose.disconnect());

test("a delivery puts a pull request and its CI on the board without a sync, and never moves the task", async ({ page, request }) => {
  await github(request, { pulls: [pull()], checks: ran(null) });
  await signIn(page);
  const { address, secret } = await setUp(page);
  expect(new URL(address).pathname).toBe(`/api/projects/${PROJECT_ID}/github/webhook`);
  const { status } = await storedTask();

  expect(await deliver(address, secret, "ping", { zen: "Speak like a human." })).toEqual({ status: 200, body: { result: "ping" } });
  expect((await deliver(address, secret, "pull_request", opened)).status).toBe(202);
  await expect.poll(async () => (await storedTask()).linkedPRs, { timeout: 15_000 }).toMatchObject([{ number: 41, ci: "running" }]);

  await github(request, { pulls: [pull()], checks: ran("success") });
  const burst = await Promise.all(Array.from({ length: 12 }, () => deliver(address, secret, "check_run", checkRun("failure"))));
  expect(burst.map((answer) => answer.status)).toEqual(Array(12).fill(202));
  await expect.poll(async () => (await storedTask()).linkedPRs, { timeout: 10_000 }).toMatchObject([{ ci: "success", ciPassed: true }]);
  expect(await pullReads(request), "one reread for the whole burst").toBe(1);

  await github(request, { pulls: [pull({ state: "closed", merged_at: "2026-09-02T00:00:00Z", updated_at: "2026-09-02T00:00:00Z" })], checks: ran("success") });
  await deliver(address, secret, "pull_request", { ...opened, action: "closed" });
  await expect.poll(async () => (await storedTask()).linkedPRs, { timeout: 15_000 }).toMatchObject([{ state: "merged", ci: "success" }]);
  expect((await storedTask()).status, "no person asked for a move").toBe(status);

  await openGithub(page);
  await expect(section(page).getByRole("status")).toHaveText(/^Last delivery: .+ \(pull_request\)\. The pull request on the board is up to date\.$/);
  await expect(shown(page, "Secret")).toHaveCount(0);
});

test("a delivery nobody signed with this board's secret is refused alike, and asks GitHub nothing", async ({ page, request }) => {
  await github(request, { pulls: [pull()], checks: ran("success") });
  await signIn(page);
  const { address, secret } = await setUp(page);
  const nowhere = address.replace(String(PROJECT_ID), "e2e0000000000000000fffff");

  const refused = { status: 401, body: { error: "Invalid signature" } };
  expect(await deliver(address, "0".repeat(64), "pull_request", opened)).toEqual(refused);
  expect(await deliver(nowhere, secret, "pull_request", opened)).toEqual(refused);
  expect((await deliver(address, secret, "pull_request", "x".repeat(1024 * 1024 + 1))).status).toBe(413);

  await page.getByRole("button", { name: "Replace Secret" }).click();
  await page.getByRole("dialog", { name: "Replace Webhook Secret" }).getByRole("button", { name: "Replace" }).click();
  await expect(shown(page, "Secret")).not.toHaveText(secret);
  expect(await deliver(address, secret, "pull_request", opened)).toEqual(refused);

  const replaced = (await shown(page, "Secret").textContent())!;
  const elsewhere = { ...opened, repository: { html_url: "https://github.com/e2e-org/another" } };
  expect(await deliver(address, replaced, "pull_request", elsewhere)).toEqual({ status: 200, body: { result: "other_repository" } });

  await page.getByRole("button", { name: "Remove Webhook" }).click();
  await page.getByRole("dialog", { name: "Remove Webhook" }).getByRole("button", { name: "Remove" }).click();
  await expect(page.getByRole("button", { name: "Set Up Webhook" })).toBeVisible();
  expect(await deliver(address, replaced, "pull_request", opened)).toEqual(refused);

  expect(await pullReads(request)).toBe(0);
  expect((await storedTask()).linkedPRs ?? []).toEqual([]);
});
