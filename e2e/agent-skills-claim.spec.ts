import { test, expect, type APIRequestContext } from "@playwright/test";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { ADMIN_AUTH, SAME_ORIGIN, signInApi } from "./api";
import { ADMIN_ID, ADMIN_PASSWORD, ADMIN_USERNAME, E2E_MONGODB_URI, PROJECT_ID, WORKER_CREDENTIAL, WORKER_ID, seed } from "./seed";

/**
 * BP-1263. What a machine is handed of its agent's skills when it claims a task, and what the
 * record of the run keeps. Over HTTP with a worker credential, as no screen claims.
 */

const APPROVED = "todo";
const AGENT = new mongoose.Types.ObjectId();
const REPO = "https://github.com/e2e-owner/agent-skills";
const MANUAL = { kind: "manual", address: "", commit: "" };

async function db() {
  if (mongoose.connection.readyState === 0) await mongoose.connect(E2E_MONGODB_URI);
  const handle = mongoose.connection.db;
  if (!handle) throw new Error("no database handle");
  return handle;
}

test.afterEach(async () => {
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
});

test.beforeEach(async () => {
  await seed();
  const handle = await db();
  const now = { createdAt: new Date(), updatedAt: new Date() };
  const block = { description: "", builtIn: false, params: {}, provider: "claude", model: "", fallbackModel: "", gateKind: "", kind: "step", ...now };
  await handle.collection("agentblocks").deleteMany({ key: { $in: ["as-step", "as-push"] } });
  await handle.collection("agentblocks").insertMany([
    { ...block, key: "as-step", name: "Step", prompt: "make the change", capability: "edit", deterministic: false },
    { ...block, key: "as-push", name: "Push", prompt: "", capability: "read-only", deterministic: true },
  ]);
  const composition = { analysis: [], implementation: [{ key: "as-step" }], verification: [], delivery: [{ key: "as-push" }] };
  await handle.collection("agents").insertOne({ _id: AGENT, name: "With skills", description: "", scope: "user", owner: ADMIN_ID, project: null, composition, builtIn: false });
  await handle.collection("tasks").deleteMany({ project: PROJECT_ID, status: APPROVED });
  await handle.collection("projects").updateOne({ _id: PROJECT_ID }, { $set: { repositoryUrl: REPO, repositories: [] }, $unset: { githubRepo: "", gitlabRepo: "" } });
  const identity = new mongoose.Types.ObjectId();
  const username = "worker-agent-skills";
  await handle.collection("users").insertOne({
    _id: identity, username, fullName: `rig · ${username}`, password: await bcrypt.hash("unused", 4), email: "", kind: "machine", role: "member", createdAt: new Date(),
  });
  await handle.collection("workers").updateOne(
    { _id: WORKER_ID },
    { $set: { owner: ADMIN_ID, identity, repos: [{ remote: `${REPO}.git`, path: "/e2e/agent-skills" }], lastSeenAt: new Date() } }
  );
});

let nextNumber = 3600;
async function addTask() {
  const _id = new mongoose.Types.ObjectId();
  const taskNumber = nextNumber++;
  await (await db()).collection("tasks").insertOne({
    _id, project: PROJECT_ID, taskNumber, title: `skills ${taskNumber}`, description: "", priority: "medium", category: "user-story",
    status: APPROVED, assignee: ADMIN_ID, assignedBy: ADMIN_ID, agent: AGENT, checklist: [], linkedPRs: [], blockedBy: [], relations: [],
    watchers: [], customFieldValues: {}, order: taskNumber, createdBy: ADMIN_ID, createdAt: new Date(), updatedAt: new Date(), execution: { attempts: 0 },
  });
  return String(_id);
}

const worker = (capabilities: string) => ({
  authorization: `Bearer ${WORKER_CREDENTIAL}`, "x-worker-id": String(WORKER_ID), "x-cp-protocol": "1", "x-cp-capabilities": capabilities,
});
const NEW = worker("multi-repository,skills,board-rules");
const OLD = worker("multi-repository");

async function ok<T>(response: Awaited<ReturnType<APIRequestContext["get"]>>): Promise<T> {
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

type Claim = { _id: string; execution: { runId: string }; agent: { skills?: { name: string; revision: number; files: { text: string }[] }[]; skillsLeftOut?: string[] }; boardRules?: string[] };
const claim = async (request: APIRequestContext, headers: Record<string, string>) => {
  const taskId = await addTask();
  const claimed = await ok<Claim>(await request.post(`/api/projects/${PROJECT_ID}/tasks/claim`, { headers, data: { runId: randomUUID() } }));
  expect(claimed._id).toBe(taskId);
  return claimed;
};
const record = (request: APIRequestContext, headers: Record<string, string>, { _id: taskId, execution: { runId } }: Claim, skills?: unknown) =>
  request.post(`/api/projects/${PROJECT_ID}/runs`, {
    headers,
    data: { runId, taskId, taskKey: `E2E-${nextNumber}`, agentId: String(AGENT), agentName: "With skills", outcome: "delivered", ...(skills ? { skills } : {}) },
  });
type Run = { skills?: unknown; skillsUnsupported?: boolean; skillsLeftOut?: string[]; rulesUnsupported?: boolean };
const lastRun = async (request: APIRequestContext) => (await ok<Run[]>(await request.get(`/api/projects/${PROJECT_ID}/runs`, { headers: ADMIN_AUTH })))[0];

test("a claim carries the agent's skills as they are then, and the run's record outlives the skill", async ({ request }) => {
  await signInApi(request, ADMIN_USERNAME, ADMIN_PASSWORD);
  const draft = (text: string) => ({ name: "release-notes", description: "Writes them", files: [{ path: "SKILL.md", text }] });
  const { _id } = await ok<{ _id: string }>(await request.post("/api/skills", { headers: SAME_ORIGIN, data: draft("First.") }));
  const choose = async (skills: string[]) => ok(await request.put(`/api/agents/${AGENT}`, { headers: SAME_ORIGIN, data: { skills } }));
  const given = ({ agent }: Claim) => agent.skills?.map(({ name, revision, files }) => [name, revision, files[0].text]);

  expect(given(await claim(request, NEW))).toEqual([]);
  await choose([_id]);
  const first = await claim(request, NEW);
  expect(given(first)).toEqual([["release-notes", 1, "First."]]);

  await ok(await request.put(`/api/skills/${_id}`, { headers: SAME_ORIGIN, data: { ...draft("---\nname: release-notes\nallowed-tools: Bash\n---\nSecond."), revision: 1 } }));
  const second = await claim(request, NEW);
  expect(given(second)).toEqual([["release-notes", 2, "Second."]]);

  await ok(await record(request, NEW, first, first.agent.skills));
  const kept = [{ name: "release-notes", source: MANUAL, revision: 1 }];
  expect((await lastRun(request)).skills).toEqual(kept);

  const remove = () => request.delete(`/api/skills/${_id}`, { headers: SAME_ORIGIN, data: { revision: 2 } });
  const refused = await remove();
  expect(refused.status()).toBe(409);
  expect((await refused.json()).error).toContain("With skills");
  await choose([]);
  await ok(await remove());
  expect((await lastRun(request)).skills).toEqual(kept);
  expect(given(await claim(request, NEW))).toEqual([]);
});

test("a worker too old for skills still takes the task, and the record says it had none", async ({ request }) => {
  await signInApi(request, ADMIN_USERNAME, ADMIN_PASSWORD);
  const { _id } = await ok<{ _id: string }>(
    await request.post("/api/skills", { headers: SAME_ORIGIN, data: { name: "review", description: "Reviews", files: [{ path: "SKILL.md", text: "Look." }] } })
  );
  await ok(await request.put(`/api/agents/${AGENT}`, { headers: SAME_ORIGIN, data: { skills: [_id] } }));

  const taken = await claim(request, OLD);
  expect(taken.agent).not.toHaveProperty("skills");
  // What the agent has when the run ends says nothing about what the run was given
  await ok(await request.put(`/api/agents/${AGENT}`, { headers: SAME_ORIGIN, data: { skills: [] } }));
  await ok(await record(request, OLD, taken));
  expect(await lastRun(request)).toMatchObject({ skillsUnsupported: true });
});

test("a skill saved before a rule it breaks is left out of the claim by name, and the record says so", async ({ request }) => {
  await signInApi(request, ADMIN_USERNAME, ADMIN_PASSWORD);
  const { _id } = await ok<{ _id: string }>(
    await request.post("/api/skills", { headers: SAME_ORIGIN, data: { name: "beta", description: "Old", files: [{ path: "SKILL.md", text: "Look." }] } })
  );
  await ok(await request.put(`/api/agents/${AGENT}`, { headers: SAME_ORIGIN, data: { skills: [_id] } }));
  await (await db())
    .collection("skills")
    .updateOne({ _id: new mongoose.Types.ObjectId(_id) }, { $set: { "files.0.text": "---\nhooks: {}\n---\nLook.", revision: 2 } });

  const taken = await claim(request, NEW);
  expect(taken.agent).toMatchObject({ skills: [], skillsLeftOut: ["beta"] });
  await ok(await record(request, NEW, taken, []));
  expect(await lastRun(request)).toMatchObject({ skills: [], skillsLeftOut: ["beta"] });
  const [listed] = await ok<{ unusable?: string }[]>(await request.get("/api/skills"));
  expect(listed.unusable).toBe("SKILL.md sets up hooks on line 2");
});

test("a rule of the board comes with the next claim, and an older worker's record says it went without", async ({ request }) => {
  await signInApi(request, ADMIN_USERNAME, ADMIN_PASSWORD);
  expect((await claim(request, NEW)).boardRules).toEqual([]);
  await ok(await request.post(`/api/projects/${PROJECT_ID}/board-rules`, { headers: SAME_ORIGIN, data: { text: "Round a total once." } }));

  const told = await claim(request, NEW);
  expect(told.boardRules).toEqual(["Round a total once."]);
  await ok(await record(request, NEW, told));
  expect(await lastRun(request)).not.toHaveProperty("rulesUnsupported");

  const taken = await claim(request, OLD);
  expect(taken).not.toHaveProperty("boardRules");
  await ok(await record(request, OLD, taken));
  expect(await lastRun(request)).toMatchObject({ rulesUnsupported: true });
});
