import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { ADMIN_AUTH } from "./api";
import { ADMIN_ID, DECOY_TASK_ID, E2E_MONGODB_URI, HELD_TASK_ID, HELD_TASK_NUMBER, PROJECT_ID, PROJECT_KEY, WORKER_CREDENTIAL, WORKER_ID, WORKER_NAME, seed } from "./seed";
import { signIn } from "./session";

/**
 * BP-1288. The browser is the person and the requests are the machine's own, as worker/src/journal.ts
 * sends them: what the run does reaches an open task page with nobody reloading it.
 */

const RUN_ID = "e2e-run-0001";
const REPO = "https://github.com/e2e/run-journal";
const BLOCKS = [
  { key: "journal-step", kind: "step", name: "Implement" },
  { key: "journal-check", kind: "gate", name: "Tests pass" },
];

async function db() {
  if (mongoose.connection.readyState === 0) await mongoose.connect(E2E_MONGODB_URI);
  const handle = mongoose.connection.db;
  if (!handle) throw new Error("no database handle");
  return handle;
}

test.beforeEach(async () => {
  await seed();
  const handle = await db();
  await handle.collection("agentblocks").deleteMany({ key: { $in: BLOCKS.map(({ key }) => key) } });
  await handle.collection("agentblocks").insertMany(
    BLOCKS.map((block) => ({
      description: "", builtIn: false, params: {}, provider: "claude", model: "", fallbackModel: "", prompt: "", gateKind: "",
      capability: "read-only", deterministic: false, createdAt: new Date(), updatedAt: new Date(), ...block,
    }))
  );
  const identity = new mongoose.Types.ObjectId();
  await handle.collection("users").insertOne({
    _id: identity, username: "worker-run-journal", fullName: "rig · worker-run-journal", password: await bcrypt.hash("unused", 4),
    email: "", kind: "machine", role: "member", createdAt: new Date(),
  });
  await handle.collection("projects").updateOne(
    { _id: PROJECT_ID },
    { $set: { repositoryUrl: REPO, repositories: [] }, $unset: { githubRepo: "", gitlabRepo: "" } }
  );
  // The claim writes it, and the seed does not
  await handle.collection("tasks").updateOne({ _id: HELD_TASK_ID }, { $set: { "execution.lastRunId": RUN_ID } });
  await handle.collection("workers").updateOne(
    { _id: WORKER_ID },
    { $set: { identity, owner: ADMIN_ID, repos: [{ remote: `${REPO}.git`, path: "/e2e/run-journal" }] } }
  );
});

test.afterEach(async () => {
  const handle = await db();
  await handle.collection("agentblocks").deleteMany({ key: { $in: BLOCKS.map(({ key }) => key) } });
  await handle.collection("runjournals").deleteMany({});
  await mongoose.disconnect();
});

const asWorker = { Authorization: `Bearer ${WORKER_CREDENTIAL}`, "X-Worker-Id": String(WORKER_ID), "X-CP-Protocol": "1" };
const taskPath = `/api/projects/${PROJECT_ID}/tasks/${HELD_TASK_ID}`;

const post = (request: APIRequestContext, entries: object[], over = {}) =>
  request.post(`/api/workers/${WORKER_ID}/journal`, {
    headers: asWorker,
    data: { taskId: String(HELD_TASK_ID), runId: RUN_ID, entries: entries.map((entry) => ({ age: 0, ...entry })), ...over },
  });

async function sent(request: APIRequestContext, entries: object[]) {
  const answer = await post(request, entries);
  expect(answer.status(), await answer.text()).toBe(200);
  return answer.json();
}

const latest = (page: Page) => page.getByTestId("run-journal-latest");
const list = (page: Page) => page.getByRole("list", { name: /Run Journal/ });

async function openTask(page: Page) {
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${HELD_TASK_NUMBER}`);
  await expect(page.getByText(WORKER_NAME).first()).toBeVisible();
}

test("what a run does shows on its task within fifteen seconds, and stays there after the run", async ({ page, request }) => {
  await signIn(page, "admin");
  await openTask(page);
  await expect(page.getByRole("button", { name: "Show Journal" })).toHaveCount(0);

  const step = { seq: 1, kind: "step", key: "journal-step", state: "started" };
  const read = { seq: 2, kind: "file", state: "read", path: "src/invoices.ts" };
  await sent(request, [step, read]);
  await expect(latest(page)).toContainText("Read src/invoices.ts", { timeout: 15_000 });

  await page.getByRole("button", { name: "Show Journal" }).click();
  await expect(list(page).getByRole("listitem")).toHaveText([/Read src\/invoices\.ts$/, /Implement started$/]);

  // The answer to the first batch was lost, so the worker sends it again with what came after
  await sent(request, [
    step,
    read,
    { seq: 3, kind: "command", command: "npm" },
    { seq: 4, kind: "check", key: "journal-check", state: "failed" },
  ]);
  const all = [/Tests pass: failed$/, /Started npm$/, /Read src\/invoices\.ts$/, /Implement started$/];
  await expect(list(page).getByRole("listitem")).toHaveText(all, { timeout: 15_000 });

  const moved = await request.patch(`${taskPath}/status`, { headers: asWorker, data: { status: "needs_human_review" } });
  expect(moved.status(), await moved.text()).toBe(200);
  await expect(page.getByText(/^Last Run/)).toBeVisible({ timeout: 15_000 });
  await expect(list(page).getByRole("listitem")).toHaveText(all);

  await page.reload();
  await page.getByRole("button", { name: "Show Journal" }).click();
  await expect(list(page).getByRole("listitem")).toHaveText(all);
});

test("a run whose entries arrive only after its end still leaves its journal on the open page", async ({ page, request }) => {
  await signIn(page, "admin");
  await openTask(page);
  const moved = await request.patch(`${taskPath}/status`, { headers: asWorker, data: { status: "needs_human_review" } });
  expect(moved.status(), await moved.text()).toBe(200);
  await expect(page.getByText("Execution", { exact: true })).toHaveCount(0, { timeout: 15_000 });

  await sent(request, [{ seq: 1, kind: "command", command: "npm" }]);
  await expect(page.getByText(/^Last Run/)).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Show Journal" }).click();
  await expect(list(page).getByRole("listitem")).toHaveText([/Started npm$/]);
});

test("nothing but a path inside the repository and a program's name is ever stored", async ({ request }) => {
  await sent(request, [
    { seq: 1, kind: "file", state: "read", path: "/Users/ann/SECRET/a.ts" },
    { seq: 2, kind: "file", state: "read", path: "../SECRET/a.ts" },
    { seq: 3, kind: "command", command: "npm run SECRET" },
    { seq: 4, kind: "thought", text: "SECRET" },
    { seq: 5, kind: "command", command: "npm", arguments: "SECRET", output: "SECRET" },
    { seq: 6, kind: "step", key: "journal-step", state: "started", name: "SECRET" },
  ]);

  const rows = await (await db()).collection("runjournals").find({}).toArray();
  expect(JSON.stringify(rows)).not.toContain("SECRET");
  const answer = await (await request.get(`${taskPath}/journal`, { headers: ADMIN_AUTH })).json();
  expect(answer.entries.map(({ seq, name }: { seq: number; name?: string }) => [seq, name])).toEqual([[5, "npm"], [6, "Implement"]]);
  expect(JSON.stringify(answer)).not.toContain(RUN_ID);
});

test("only the machine that holds the run writes its journal, and deleting the task takes it", async ({ request }) => {
  const entry = { seq: 1, kind: "command", command: "npm" };
  expect((await post(request, [entry], { runId: "e2e-run-0009" })).status()).toBe(409);
  expect((await post(request, [entry], { taskId: String(DECOY_TASK_ID) })).status()).toBe(409);
  const asPerson = await request.post(`/api/workers/${WORKER_ID}/journal`, { headers: ADMIN_AUTH, data: { taskId: String(HELD_TASK_ID), runId: RUN_ID, entries: [entry] } });
  expect(asPerson.status()).toBe(401);
  expect(await (await db()).collection("runjournals").countDocuments({})).toBe(0);

  await sent(request, [entry]);
  await (await db()).collection("tasks").updateOne({ _id: HELD_TASK_ID }, { $set: { "execution.runId": "" } });
  const gone = await request.delete(taskPath, { headers: ADMIN_AUTH });
  expect(gone.status(), await gone.text()).toBe(200);
  expect(await (await db()).collection("runjournals").countDocuments({})).toBe(0);
});

test("the open journal fits a phone", async ({ page, request }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await sent(request, [
    { seq: 1, kind: "file", state: "written", path: `src/${"a-long-folder-name/".repeat(8)}invoices.ts` },
    { seq: 2, kind: "command", command: "npm" },
  ]);
  await signIn(page, "admin");
  await openTask(page);
  await page.getByRole("button", { name: "Show Journal" }).click();
  await expect(list(page).getByRole("listitem")).toHaveCount(2);

  const [inside, wide] = await list(page).evaluate((el) => [el.scrollWidth <= el.clientWidth, document.documentElement.scrollWidth <= window.innerWidth]);
  expect([inside, wide]).toEqual([true, true]);
});
