import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { McpSession } from "./mcp";
import { signIn } from "./session";
import {
  DECOY_TASK_ID,
  E2E_MONGODB_URI,
  HELD_TASK_ID,
  MEMBER_API_TOKEN,
  MEMBER_ID,
  OWNER_ID,
  PROJECT_ID,
  PROJECT_KEY,
  WORKER_CREDENTIAL,
  WORKER_ID,
  WORKER_NAME,
  seed,
  taskFactory,
} from "./seed";

// BP-1291
const REPO = "https://github.com/acme/board";
const HEAD = "a1b2c3d".padEnd(40, "0");
const OLDER = "0f0f0f0".padEnd(40, "1");
// A report follows its commit to every pull request that has it as its head
const headOf = (number: number) => `a1b2c${number}`.padEnd(40, "0");
const SECOND_WORKER_ID = new mongoose.Types.ObjectId("e2e00000000000000012b101");
const SECOND_WORKER_NAME = "build-mini";
const TASK_NUMBER = 1291;
const TASK_ID = new mongoose.Types.ObjectId("e2e00000000000000012d001");
const TASK_KEY = `${PROJECT_KEY}-${TASK_NUMBER}`;

const build = { name: "build", result: "passed" };
const tests = { name: "test-run", result: "passed" };
const reviewRefused = { name: "review", result: "refused" };

const pull = (number: number, over: Record<string, unknown> = {}) => ({
  provider: "github",
  number,
  title: `Keep the header visible ${number}`,
  state: "open",
  url: `${REPO}/pull/${number}`,
  mergedAt: null,
  updatedAt: new Date(),
  ci: "success",
  ciLabel: null,
  ciPassed: true,
  ciReadAt: new Date(),
  headSha: HEAD,
  baseBranch: "main",
  headRepository: "acme/board",
  ...over,
});

async function database() {
  if (mongoose.connection.readyState === 0) await mongoose.connect(E2E_MONGODB_URI);
  return mongoose.connection.db!;
}

// A seeded worker has no identity, and every route a worker writes through refuses it without one
async function twoMachines() {
  const db = await database();
  const seeded = (await db.collection("workers").findOne({ _id: WORKER_ID }))!;
  await db.collection("workers").insertOne({ ...seeded, _id: SECOND_WORKER_ID, name: SECOND_WORKER_NAME });
  for (const [worker, owner, username] of [
    [WORKER_ID, OWNER_ID, "worker-proof-one"],
    [SECOND_WORKER_ID, MEMBER_ID, "worker-proof-two"],
  ] as const) {
    const identity = new mongoose.Types.ObjectId();
    await db.collection("users").insertOne({
      _id: identity,
      username,
      fullName: `rig · ${username}`,
      password: await bcrypt.hash(`unused-${username}`, 4),
      email: "",
      kind: "machine",
      role: "member",
      createdAt: new Date(),
      organisation: seeded.organisation,
    });
    await db.collection("workers").updateOne({ _id: worker }, { $set: { identity, owner, repos: [{ remote: `${REPO}.git`, path: "/made/up/board" }] } });
  }
}

async function taskWith(linkedPRs: unknown[], checklist: unknown[] = []) {
  const db = await database();
  const project = (await db.collection("projects").findOne({ _id: PROJECT_ID }))!;
  await db.collection("projects").updateOne({ _id: PROJECT_ID }, { $set: { repositoryUrl: REPO }, $max: { taskCounter: TASK_NUMBER } });
  await db.collection("tasks").insertOne({
    ...taskFactory(new Date())({
      _id: TASK_ID,
      taskNumber: TASK_NUMBER,
      title: "Keep the header visible while scrolling",
      status: "in_progress",
      linkedPRs,
      checklist,
    }),
    organisation: project.organisation,
  });
}

const asMachine = (id: mongoose.Types.ObjectId) => ({
  Authorization: `Bearer ${WORKER_CREDENTIAL}`,
  "X-Worker-Id": String(id),
  "X-CP-Protocol": "1",
});
const asMember = { Authorization: `Bearer ${MEMBER_API_TOKEN}` };

async function report(
  request: APIRequestContext,
  headers: Record<string, string>,
  minutesAgo: number,
  over: Record<string, unknown>
) {
  const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const response = await request.post(`/api/projects/${PROJECT_ID}/runs`, {
    headers,
    data: { taskId: String(TASK_ID), taskKey: TASK_KEY, outcome: "delivered", startedAt: at, finishedAt: at, ...over },
  });
  expect(response.status(), await response.text()).toBe(201);
}

const open = (page: Page) => page.goto(`/projects/${PROJECT_KEY}/tasks/${TASK_NUMBER}`);
const proofs = (page: Page) => page.getByTestId("pr-proof");
const firstLine = (page: Page, at = 0) => proofs(page).nth(at).locator("p").first();
const reports = (page: Page) => page.getByTestId("check-report");

test.beforeEach(async () => {
  await seed();
  await twoMachines();
});

test.afterAll(async () => {
  await mongoose.disconnect();
});

test("the first line answers for the commit to be merged, and a refusal stays beside a later pass", async ({ page, request }) => {
  await taskWith([pull(12)], [{ text: "The header stays", done: true }]);
  await signIn(page, "member");
  await open(page);
  await expect(firstLine(page)).toHaveText("✓ Proven: CI passed on a1b2c3d");
  await expect(proofs(page)).not.toContainText("Agent Checks");
  await expect(page.getByText("Nothing checks these ticks.")).toBeVisible();

  await report(request, asMachine(WORKER_ID), 60, {});
  await page.reload();
  await expect(proofs(page)).toContainText("Agent ChecksNot Reported");

  const url = `${REPO}/pull/12`;
  await report(request, asMachine(WORKER_ID), 30, { pullRequests: [{ url, commit: HEAD, checks: [build, reviewRefused] }] });
  await report(request, asMachine(SECOND_WORKER_ID), 5, { pullRequests: [{ url, commit: HEAD, checks: [build, tests] }] });
  await page.reload();

  await expect(firstLine(page)).toHaveText("✕ Not Proven: CI passed on a1b2c3d, but a check refused it");
  await expect(reports(page)).toHaveCount(2);
  await expect(reports(page).nth(0)).toContainText("review refused");
  await expect(reports(page).nth(0)).toContainText(`a1b2c3d · ${WORKER_NAME} (owner) · 30m ago`);
  await expect(reports(page).nth(1)).toContainText("test-run passed");
  await expect(reports(page).nth(1)).toContainText(`a1b2c3d · ${SECOND_WORKER_NAME} (member) · 5m ago`);
});

test("the proof line opens what CI said: the failed check's page, else the pull request's checks", async ({ page, context }) => {
  const failedPage = "https://ci.example.test/build/7";
  await context.route(/ci\.example\.test|github\.com/, (route) => route.fulfill({ contentType: "text/html", body: "the failed check" }));
  await taskWith([
    pull(12, { ci: "failure", ciLabel: "e2e", ciUrl: failedPage }),
    pull(13, { ci: "failure", ciLabel: "unit" }),
    pull(14),
    pull(15, { ci: "running", ciLabel: "e2e", ciUrl: failedPage }),
    pull(16, { ci: "none" }),
  ]);
  await signIn(page, "member");
  await open(page);

  await expect(proofs(page).nth(0)).toContainText("Not Proven: CI failed in e2e");
  for (const [at, name, href] of [
    [0, "e2e (opens in a new tab)", failedPage],
    [1, "unit (opens in a new tab)", `${REPO}/pull/13/checks`],
    [2, "CI passed (opens in a new tab)", `${REPO}/pull/14/checks`],
    [3, "CI is running (opens in a new tab)", `${REPO}/pull/15/checks`],
  ] as const) {
    await expect(proofs(page).nth(at).getByRole("link")).toHaveCount(1);
    await expect(proofs(page).nth(at).getByRole("link", { name })).toHaveAttribute("href", href);
  }
  await expect(proofs(page).nth(4)).toContainText("no CI result for a1b2c3d");
  await expect(proofs(page).nth(4).getByRole("link")).toHaveCount(0);

  await proofs(page).nth(0).getByRole("link").focus();
  const opened = context.waitForEvent("page");
  await page.keyboard.press("Enter");
  const tab = await opened;
  await expect(tab).toHaveURL(failedPage);
  await expect(tab.getByText("the failed check")).toBeVisible();
  await expect(proofs(page)).toHaveCount(5);
});

test("nothing that is missing, late or a person's own word reads as a pass", async ({ page, request }) => {
  await taskWith([12, 13, 14, 15].map((number) => pull(number, { ci: "none", headSha: headOf(number) })));
  const at = (number: number) => `${REPO}/pull/${number}`;
  await report(request, asMachine(WORKER_ID), 20, { pullRequests: [{ url: at(12), commit: OLDER, checks: [build] }] });
  await report(request, asMachine(WORKER_ID), 15, { pullRequests: [{ url: at(13), commit: headOf(13), checks: [] }] });
  await report(request, asMachine(WORKER_ID), 10, { pullRequests: [{ url: at(14), commit: headOf(14) }] });
  await report(request, asMember, 5, { pullRequests: [{ url: at(15), commit: headOf(15), checks: [build, tests] }] });
  await signIn(page, "member");
  await open(page);

  await expect(proofs(page)).toHaveCount(4);
  await expect(reports(page)).toHaveCount(4);
  for (const [at, number] of [12, 13, 14, 15].entries()) {
    await expect(firstLine(page, at)).toHaveText(`Not Proven: no CI result for a1b2c${number}`);
  }
  await expect(reports(page).nth(0)).toContainText("Out of Date✓ build passed");
  await expect(reports(page).nth(0)).toContainText("0f0f0f0 · ");
  await expect(reports(page).nth(1)).toContainText("No Result");
  await expect(reports(page).nth(2)).toContainText("Not Reported");
  await expect(reports(page).nth(3)).toContainText("Posted by a person");
});

test("a green commit is not proven while the board knows of something later, or cannot vouch for it", async ({ page, request }) => {
  const anHourAgo = new Date(Date.now() - 60 * 60_000);
  await taskWith([
    pull(12, { updatedAt: anHourAgo }),
    pull(13, { headSha: headOf(13), ciPassed: false }),
    pull(14, { headSha: headOf(14), headRepository: "mallory/board" }),
    pull(15, { headSha: headOf(15), ci: "none", ciPassed: false, ciReadAt: null }),
  ]);
  await report(request, asMachine(WORKER_ID), 90, { pullRequests: [{ url: `${REPO}/pull/12`, commit: HEAD, checks: [build] }] });
  await report(request, asMachine(WORKER_ID), 30, { outcome: "refused", refusedBy: "review", pullRequests: [{ url: `${REPO}/pull/12`, commit: OLDER, checks: [build, reviewRefused] }] });
  const db = await database();
  await db.collection("projects").updateOne({ _id: PROJECT_ID }, { $set: { "githubConnection.rejectedAt": anHourAgo } });
  await signIn(page, "member");
  await open(page);

  await expect(firstLine(page)).toHaveText("Not Proven: CI passed on a1b2c3d, but a run has a newer commit");
  await expect(reports(page)).toHaveCount(2);
  await expect(reports(page).nth(1)).toContainText("Newer Commit✓ build passed✕ review refused");
  await expect(firstLine(page, 1)).toHaveText("Not Proven: nothing ran in CI on a1b2c13");
  await expect(firstLine(page, 2)).toHaveText("Not Proven: CI passed on a1b2c14, but it is from a fork");
  await expect(firstLine(page, 3)).toHaveText("Not Proven: CI not read for a1b2c15");
  await expect(page.getByText("GitHub not read since")).toBeVisible();

  // Somebody pushes again, and the board reads it
  await db.collection("tasks").updateOne({ _id: TASK_ID }, { $set: { "linkedPRs.0.headSha": "c".repeat(40), "linkedPRs.0.updatedAt": new Date() } });
  await page.reload();
  await expect(firstLine(page)).toHaveText("✓ Proven: CI passed on ccccccc");
});

test("a refused run that says too little still keeps a commit from reading proven", async ({ page, request }) => {
  await taskWith([pull(12, { updatedAt: new Date(Date.now() - 60 * 60_000) })]);
  await report(request, asMachine(WORKER_ID), 30, { outcome: "refused", refusedBy: "review", pullRequests: [] });
  await signIn(page, "member");
  await open(page);
  await expect(firstLine(page)).toHaveText("Not Proven: CI passed on a1b2c3d, but a later run was refused");

  await report(request, asMachine(WORKER_ID), 20, { outcome: "refused", refusedBy: "review", pullRequests: [{ url: `${REPO}/pull/12`, commit: HEAD }] });
  await page.reload();
  await expect(firstLine(page)).toHaveText("✕ Not Proven: CI passed on a1b2c3d, but the agent's run was refused");
  await expect(reports(page)).toContainText("Run Refused: review");
});

test("a rerun that pushed its commit and was refused counts against the pull request that now carries it", async ({ page, request }) => {
  await taskWith([pull(12, { updatedAt: new Date(Date.now() - 31 * 60_000) })]);
  await report(request, asMachine(WORKER_ID), 30, {
    outcome: "refused",
    refusedBy: "review",
    pullRequests: [],
    pushedCommits: [{ commit: HEAD, checks: [build, reviewRefused] }],
  });
  await signIn(page, "member");
  await open(page);
  await expect(firstLine(page)).toHaveText("✕ Not Proven: CI passed on a1b2c3d, but a check refused it");
  await expect(reports(page)).toContainText("review refused");
});

test("a pull request the board has not read shows, and so does a last run that has none", async ({ page, request }) => {
  await taskWith([]);
  await report(request, asMachine(WORKER_ID), 20, { outcome: "refused", refusedBy: "review", detail: "src/private.ts: 3 lines", pullRequests: [] });
  await signIn(page, "member");
  await open(page);
  await expect(page.getByTestId("last-run")).toContainText("Last Run Refused: review");
  await expect(page.getByTestId("last-run")).toContainText(`${WORKER_NAME} (owner) · 20m ago`);
  await expect(page.getByText("src/private.ts")).toHaveCount(0);
  await expect(proofs(page)).toHaveCount(0);

  await report(request, asMachine(WORKER_ID), 2, {
    pullRequests: [
      { url: `${REPO}/pull/40`, commit: HEAD, checks: [build] },
      { url: "https://elsewhere.example/acme/board/pull/41", commit: HEAD, checks: [build] },
    ],
  });
  await page.reload();
  await expect(proofs(page)).toHaveCount(1);
  await expect(proofs(page)).toContainText("Not Proven: the board has not read it yet");
  await expect(page.getByRole("link", { name: "acme/board/pull/40" })).toBeVisible();
  await expect(page.getByTestId("last-run")).toHaveCount(0);
});

test("a task with no pull request and no run shows none of it", async ({ page }) => {
  const db = await database();
  await db.collection("tasks").updateOne({ _id: DECOY_TASK_ID }, { $set: { checklist: [{ text: "A criterion", done: true }] } });
  const decoy = (await db.collection("tasks").findOne({ _id: DECOY_TASK_ID }))!;
  await signIn(page, "member");
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${decoy.taskNumber}`);
  await expect(page.getByText("A criterion")).toBeVisible();
  await expect(page.getByText("Linked Work")).toBeVisible();
  await expect(proofs(page)).toHaveCount(0);
  await expect(page.getByTestId("last-run")).toHaveCount(0);
  await expect(page.getByText("Nothing checks these ticks.")).toHaveCount(0);
});

test("at 375 px it all fits, and older reports open from the keyboard", async ({ page, request }) => {
  await taskWith([pull(12)]);
  const url = `${REPO}/pull/12`;
  await report(request, asMachine(WORKER_ID), 60, { pullRequests: [{ url, commit: OLDER, checks: [build, reviewRefused] }] });
  await report(request, asMachine(WORKER_ID), 5, {
    pullRequests: [{ url, commit: HEAD, checks: [build, tests, { name: "a-gate-with-a-very-long-name-that-has-no-place-to-break-on-a-phone", result: "passed" }] }],
  });
  await page.setViewportSize({ width: 375, height: 812 });
  await signIn(page, "member");
  await open(page);

  await expect(reports(page)).toHaveCount(1);
  const older = page.getByRole("button", { name: "Show 1 Out of Date, 1 Refused" });
  await older.focus();
  await page.keyboard.press("Enter");
  await expect(reports(page)).toHaveCount(2);
  await expect(reports(page).nth(1)).toContainText("review refused");
  const box = (await proofs(page).boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(375);
  expect(await proofs(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});

test("get_task answers the facts the page shows, and none of a record's own text", async ({ request }) => {
  await taskWith([pull(12)]);
  await report(request, asMachine(WORKER_ID), 5, {
    detail: "src/private.ts: 3 lines",
    pullRequests: [{ url: `${REPO}/pull/12`, commit: HEAD, checks: [build, reviewRefused] }],
  });
  const session = new McpSession(request, MEMBER_API_TOKEN);
  await session.open();
  const { parsed, text } = await session.callTool("get_task", { taskKey: TASK_KEY });
  const overRest = await request.get(`/api/projects/${PROJECT_ID}/tasks/${TASK_ID}`, { headers: asMember });

  expect(parsed.proof).toEqual({
    pullRequests: [
      {
        url: `${REPO}/pull/12`,
        state: "open",
        commit: HEAD,
        verdict: "notProven",
        against: ["checkRefused"],
        baseBranch: "main",
        headRepository: "acme/board",
        ci: "success",
        ciUrl: `${REPO}/pull/12/checks`,
        reports: [
          {
            commit: HEAD,
            standing: "current",
            checks: [build, reviewRefused],
            fromWorker: true,
            machine: WORKER_NAME,
            owner: expect.any(String),
            at: expect.any(String),
          },
        ],
      },
    ],
    expectsReports: true,
    lastRunWithoutPullRequest: null,
  });
  expect((await overRest.json()).proof).toEqual(parsed.proof);
  expect(text).not.toContain("src/private.ts");

  const held = await request.get(`/api/projects/${PROJECT_ID}/tasks/${HELD_TASK_ID}`, { headers: asMember });
  expect(held.status()).toBe(200);
  expect(await held.json()).not.toHaveProperty("proof");
});
