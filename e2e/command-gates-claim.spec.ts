import { test, expect, type APIRequestContext } from "@playwright/test";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { ADMIN_ID, E2E_MONGODB_URI, PROJECT_ID, WORKER_CREDENTIAL, WORKER_ID, seed } from "./seed";

/**
 * BP-1164. A checkout with no package-lock.json or no build and test scripts — an Xcode project, a
 * pnpm monorepo — used to stop its machine claiming anything from the board. The machine now says on
 * the claim which gates its checkout cannot run, and the board steps over only the agents that carry
 * them. Claimed over HTTP with a worker credential, because the filter is a query MongoDB evaluates.
 */

const APPROVED = "todo";
const BUILDS = new mongoose.Types.ObjectId();
const TESTS = new mongoose.Types.ObjectId();
const PLAIN = new mongoose.Types.ObjectId();
const REPO = "https://github.com/e2e-owner/command-gates";
const CANNOT = ["build", "test-run"];

async function db() {
  if (mongoose.connection.readyState === 0) await mongoose.connect(E2E_MONGODB_URI);
  const handle = mongoose.connection.db;
  if (!handle) throw new Error("no database handle");
  return handle;
}

test.afterEach(async () => {
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
});

const compose = (verification: unknown[]) => ({ analysis: [], implementation: [{ key: "cg-step" }], verification, delivery: [{ key: "cg-push" }] });

async function seedGates() {
  await seed();
  const handle = await db();
  const base = { description: "", builtIn: false, params: {}, provider: "claude", model: "", fallbackModel: "", createdAt: new Date(), updatedAt: new Date() };
  const keys = ["cg-step", "cg-push", "cg-build", "cg-tests", "cg-review"];
  await handle.collection("agentblocks").deleteMany({ key: { $in: keys } });
  await handle.collection("agentblocks").insertMany([
    { ...base, key: "cg-step", kind: "step", name: "Step", prompt: "make the change", capability: "edit", gateKind: "", deterministic: false },
    { ...base, key: "cg-push", kind: "step", name: "Push", prompt: "", capability: "read-only", gateKind: "", deterministic: true },
    { ...base, key: "cg-build", kind: "gate", name: "Builds", prompt: "", capability: "read-only", gateKind: "build", deterministic: false },
    { ...base, key: "cg-tests", kind: "gate", name: "Tests pass", prompt: "", capability: "read-only", gateKind: "test-run", deterministic: false },
    { ...base, key: "cg-review", kind: "gate", name: "Reviewed", prompt: "", capability: "read-only", gateKind: "review", deterministic: false },
  ]);
  const agent = (_id: mongoose.Types.ObjectId, name: string, composition: unknown) => ({
    _id, name, description: "", scope: "user", owner: ADMIN_ID, project: null, composition, builtIn: false,
  });
  await handle.collection("agents").deleteMany({ _id: { $in: [BUILDS, TESTS, PLAIN] } });
  await handle.collection("agents").insertMany([
    agent(BUILDS, "Builds", compose([{ key: "cg-build" }])),
    agent(TESTS, "Runs the tests", compose([{ key: "cg-tests" }])),
    agent(PLAIN, "Reviewed only", compose([{ key: "cg-review" }])),
  ]);
  await handle.collection("tasks").deleteMany({ project: PROJECT_ID, status: APPROVED });
  await handle.collection("projects").updateOne(
    { _id: PROJECT_ID },
    { $set: { repositoryUrl: REPO, repositories: [] }, $unset: { githubRepo: "", gitlabRepo: "" } }
  );
  const identity = new mongoose.Types.ObjectId();
  await handle.collection("users").insertOne({
    _id: identity,
    username: "worker-command-gates",
    fullName: "rig · worker-command-gates",
    password: await bcrypt.hash("unused-worker-command-gates", 4),
    email: "",
    kind: "machine",
    role: "member",
    createdAt: new Date(),
  });
  await handle.collection("workers").updateOne(
    { _id: WORKER_ID },
    { $set: { owner: ADMIN_ID, identity, repos: [{ remote: `${REPO}.git`, path: "/e2e/command-gates" }], lastSeenAt: new Date() } }
  );
}

let nextNumber = 3400;
async function addTask(agent: mongoose.Types.ObjectId) {
  const handle = await db();
  const _id = new mongoose.Types.ObjectId();
  const taskNumber = nextNumber++;
  await handle.collection("tasks").insertOne({
    _id, project: PROJECT_ID, taskNumber, title: `gates ${taskNumber}`, description: "", priority: "medium", category: "user-story",
    status: APPROVED, assignee: ADMIN_ID, assignedBy: ADMIN_ID, agent, checklist: [], linkedPRs: [], blockedBy: [], relations: [],
    watchers: [], customFieldValues: {}, order: taskNumber, createdBy: ADMIN_ID, createdAt: new Date(), updatedAt: new Date(),
    execution: { attempts: 0 },
  });
  return _id;
}

const stored = async (_id: mongoose.Types.ObjectId) => (await db()).collection("tasks").findOne({ _id });

const asWorker = { authorization: `Bearer ${WORKER_CREDENTIAL}`, "x-worker-id": String(WORKER_ID), "x-cp-protocol": "1" };

const claim = (request: APIRequestContext, cannotRunGates?: unknown) =>
  request.post(`/api/projects/${PROJECT_ID}/tasks/claim`, {
    headers: asWorker,
    data: { runId: randomUUID(), ...(cannotRunGates !== undefined ? { cannotRunGates } : {}) },
  });

test.describe("a checkout that cannot run the build or test gate", () => {
  test.beforeEach(seedGates);

  test("is still claimed from, for an agent with neither gate, past the tasks whose agent has one", async ({ request }) => {
    const builds = await addTask(BUILDS);
    const tests = await addTask(TESTS);
    const plain = await addTask(PLAIN);

    const taken = await claim(request, CANNOT);
    expect(taken.status(), await taken.text()).toBe(200);
    expect((await taken.json())._id).toBe(String(plain));
    expect(taken.headers()["x-gates-stepped-over"]).toBe(JSON.stringify(CANNOT));

    expect((await claim(request, CANNOT)).status()).toBe(204);
    for (const _id of [builds, tests]) {
      const left = await stored(_id);
      expect(left?.status).toBe(APPROVED);
      expect(left?.execution.attempts).toBe(0);
    }
  });

  // The control: the same tasks, asked for by a machine whose checkout runs every gate
  test("a machine whose checkout can run them takes the task with the build gate first", async ({ request }) => {
    const builds = await addTask(BUILDS);
    await addTask(PLAIN);

    const taken = await claim(request);
    expect(taken.status(), await taken.text()).toBe(200);
    expect((await taken.json())._id).toBe(String(builds));
    expect(taken.headers()["x-gates-stepped-over"]).toBeUndefined();
  });

  test("a value that is not a list of gates is refused, and takes no task", async ({ request }) => {
    const plain = await addTask(PLAIN);

    const answer = await claim(request, "build");

    expect(answer.status()).toBe(400);
    expect((await stored(plain))?.status).toBe(APPROVED);
  });
});
