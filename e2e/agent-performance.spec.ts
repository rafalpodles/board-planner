import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { signIn } from "./session";
import {
  CODEX_AGENT_NAME,
  DELETED_AGENT_NAME,
  E2E_MONGODB_URI,
  HELD_TASK_ID,
  HELD_TASK_KEY,
  MEMBER_API_TOKEN,
  OWNER_SESSION_TOKEN,
  PROJECT_ID,
  PROJECT_KEY,
  RENAMED_AGENT,
  WORKER_CREDENTIAL,
  WORKER_ID,
  seed,
  seedAgentPerformance,
  seedRuns,
} from "./seed";

const HELD_RUN = "e2e-run-0001";
const SETTINGS = `/projects/${PROJECT_KEY}/settings?section=workers`;

const rowOf = (page: Page, name: string) =>
  page.getByTestId("agent-performance").filter({ has: page.getByText(name, { exact: true }) });
const figureOf = (page: Page, name: string, label: string) =>
  rowOf(page, name).locator("dl > div").filter({ has: page.getByText(label, { exact: true }) }).locator("dd");

// The seeded machine has none, and every route a worker writes through refuses it without one
async function giveWorkerAnIdentity() {
  if (mongoose.connection.readyState === 0) await mongoose.connect(E2E_MONGODB_URI);
  const db = mongoose.connection.db!;
  const identity = new mongoose.Types.ObjectId();
  await db.collection("users").insertOne({
    _id: identity,
    username: "worker-agent-performance",
    fullName: "rig · worker-agent-performance",
    password: await bcrypt.hash("unused-agent-performance", 4),
    email: "",
    kind: "machine",
    role: "member",
    createdAt: new Date(),
  });
  await db.collection("workers").updateOne({ _id: WORKER_ID }, { $set: { identity } });
}

test.beforeEach(async () => {
  await seed();
});

test("each agent's row counts every run of the period and says what became of what it delivered", async ({ page }) => {
  await seedAgentPerformance();
  await signIn(page, "owner");
  await page.goto(SETTINGS);

  await expect(page.getByTestId("agent-performance")).toHaveCount(3);
  await expect(page.getByTestId("agent-performance").filter({ hasText: RENAMED_AGENT.formerly })).toHaveCount(0);
  await expect(figureOf(page, RENAMED_AGENT.name, "Delivered")).toHaveText("6 of 114" + "2 stopped at the merge");
  await expect(figureOf(page, RENAMED_AGENT.name, "Merged")).toHaveText("5" + "2 as delivered" + "1 changed first" + "2 unknown");
  await expect(figureOf(page, RENAMED_AGENT.name, "Questions")).toHaveText("3");
  await expect(figureOf(page, RENAMED_AGENT.name, "Median Time")).toHaveText("14 min");
  await expect(figureOf(page, RENAMED_AGENT.name, "Cost")).toHaveText("$57.00+");
  await expect(rowOf(page, RENAMED_AGENT.name).getByRole("listitem")).toHaveText([
    "Refused: review-gate (60)",
    "Refused: diff-size (40)",
    "Went to a human (3)",
    "Back in the queue (2)",
    "Released (1)",
    "Didn't finish (1)",
    "Failed (1)",
  ]);

  await expect(figureOf(page, CODEX_AGENT_NAME, "Cost")).toHaveText("Not reported");
  await expect(rowOf(page, DELETED_AGENT_NAME)).toContainText("Deleted");
  await expect(figureOf(page, DELETED_AGENT_NAME, "Delivered")).toHaveText("0 of 2");
  await expect(figureOf(page, DELETED_AGENT_NAME, "Cost")).toHaveText("$2.20+");

  await page.getByLabel("Period").selectOption({ label: "Last 365 Days" });
  await expect(figureOf(page, DELETED_AGENT_NAME, "Delivered")).toHaveText("0 of 3");
});

for (const width of [1280, 375]) {
  test(`every number can be reached at ${width} px`, async ({ page }) => {
    await seedAgentPerformance();
    await page.setViewportSize({ width, height: 900 });
    await signIn(page, "owner");
    await page.goto(SETTINGS);

    const row = rowOf(page, CODEX_AGENT_NAME);
    await expect(row).toBeVisible();
    const box = (await row.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);

    // By the wheel, as a person would: scrollIntoView also moves a box that only clips
    const runs = page.getByRole("region", { name: "Recent Runs" });
    await runs.hover();
    await page.mouse.wheel(1000, 0);
    const cost = runs.getByText("$0.50+");
    await expect
      .poll(async () => {
        const box = (await cost.boundingBox())!;
        return box.x + box.width;
      })
      .toBeLessThanOrEqual(width);
  });
}

test("a record with the new fields and one from an older worker are both counted", async ({ page, request }) => {
  await giveWorkerAnIdentity();
  const record = (over: Record<string, unknown>) =>
    request.post(`/api/projects/${PROJECT_ID}/runs`, {
      headers: { Authorization: `Bearer ${WORKER_CREDENTIAL}`, "X-Worker-Id": String(WORKER_ID), "X-CP-Protocol": "1" },
      data: {
        taskId: String(HELD_TASK_ID),
        taskKey: HELD_TASK_KEY,
        agentName: "Default",
        workerId: String(WORKER_ID),
        startedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
        finishedAt: new Date().toISOString(),
        ...over,
      },
    });
  const url = "https://github.com/acme/board/pull/12";
  const older = await record({ outcome: "delivered", detail: url, costUsd: 1 });
  expect(older.status(), await older.text()).toBe(201);
  const newer = await record({
    outcome: "failed",
    detail: "the merge did not go through",
    costUsd: 2,
    costReported: true,
    stoppedAtMerge: true,
    pullRequests: [{ url, commit: "c".repeat(40) }],
  });
  expect(newer.status(), await newer.text()).toBe(201);

  await signIn(page, "owner");
  await page.goto(SETTINGS);

  await expect(figureOf(page, "Default", "Delivered")).toHaveText("2 of 2" + "1 stopped at the merge");
  await expect(figureOf(page, "Default", "Cost")).toHaveText("$3.00+");
  const list = page.getByRole("row").filter({ hasText: HELD_TASK_KEY });
  await expect(list.filter({ hasText: "Pull request open, not merged" })).toContainText("$2.00");
  await expect(list.filter({ hasText: "$1.00+" })).toHaveCount(1);
});

test("a run's detail is for who manages the board's workers, and how it ended for every member", async ({ request }) => {
  await seedRuns();
  const read = async (api: APIRequestContext, token: string) => {
    const response = await api.get(`/api/projects/${PROJECT_ID}/runs`, { headers: { Authorization: `Bearer ${token}` } });
    expect(response.status(), await response.text()).toBe(200);
    return response.json();
  };

  const [refused] = await read(request, MEMBER_API_TOKEN);
  expect(refused).toMatchObject({ outcome: "refused", refusedBy: "review-gate", costUsd: null });
  expect(refused).not.toHaveProperty("detail");

  const asOwner = await request.get(`/api/projects/${PROJECT_ID}/runs`, {
    headers: { Cookie: `__Host-bp_session=${OWNER_SESSION_TOKEN}` },
  });
  expect((await asOwner.json())[0]).toMatchObject({ detail: "the diff is too large" });
});

// BP-1257
test("a record keeps each check beside the commit it judged, and says when no worker sent it", async ({ request }) => {
  await giveWorkerAnIdentity();
  const asWorker = { Authorization: `Bearer ${WORKER_CREDENTIAL}`, "X-Worker-Id": String(WORKER_ID), "X-CP-Protocol": "1" };
  const asMember = { Authorization: `Bearer ${MEMBER_API_TOKEN}` };
  const api = { url: "https://github.com/acme/api/pull/3", commit: "a".repeat(40) };
  const web = { url: "https://github.com/acme/web/pull/9", commit: "b".repeat(40) };
  const build = { name: "build", result: "passed" };
  const review = { name: "review", result: "refused" };
  const post = async (headers: Record<string, string>, minutesAgo: number, pullRequests: unknown, over: { runId?: string; status?: number } = {}) => {
    const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const response = await request.post(`/api/projects/${PROJECT_ID}/runs`, {
      headers,
      data: { taskId: String(HELD_TASK_ID), taskKey: HELD_TASK_KEY, outcome: "delivered", fromWorker: true, startedAt: at, finishedAt: at, pullRequests, runId: over.runId },
    });
    expect(response.status(), await response.text()).toBe(over.status ?? 201);
  };
  await post(asWorker, 1, [{ ...api, checks: [build] }, { ...web, checks: [build, review] }], { runId: HELD_RUN });
  await post(asWorker, 1, [{ ...api, checks: [] }], { runId: HELD_RUN, status: 200 });
  await post(asWorker, 2, [{ ...api, checks: [] }]);
  await post(asWorker, 3, [api]);
  await post(asMember, 4, [{ ...api, checks: [build] }]);

  const response = await request.get(`/api/projects/${PROJECT_ID}/runs?limit=4`, { headers: asMember });
  expect(response.status(), await response.text()).toBe(200);
  const runs = (await response.json()) as { fromWorker: boolean; pullRequests: unknown }[];

  expect(runs.map(({ fromWorker, pullRequests }) => ({ fromWorker, pullRequests }))).toEqual([
    { fromWorker: true, pullRequests: [{ ...api, checks: [build] }, { ...web, checks: [build, review] }] },
    { fromWorker: true, pullRequests: [{ ...api, checks: [] }] },
    { fromWorker: true, pullRequests: [api] },
    { fromWorker: false, pullRequests: [{ ...api, checks: [build] }] },
  ]);
});
