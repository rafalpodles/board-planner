import { test, expect, type APIRequestContext } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { ADMIN_AUTH, MEMBER_AUTH, SAME_ORIGIN } from "./api";
import { ADMIN_ID, E2E_MONGODB_URI, GRANT_ID, MEMBER_FULL_NAME, OTHER_PROJECT_ID, PROJECT_ID, PROJECT_KEY, WORKER_CREDENTIAL, WORKER_ID, seed } from "./seed";
import { signIn } from "./session";

/**
 * BP-1287. A person puts a picture in a task's description on the page, and the machine running the task
 * gets it. The worker is played over HTTP with its own credential; what it may have is decided by queries
 * and by GridFS.
 */

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const AGENT = new mongoose.Types.ObjectId();
const REPO = "https://github.com/e2e-owner/pictures";
const TASK_NUMBER = 3500;
const asWorker = { authorization: `Bearer ${WORKER_CREDENTIAL}`, "x-worker-id": String(WORKER_ID), "x-cp-protocol": "1" };
const link = (fileId: string) => `![picture](/api/uploads/${fileId})`;

let taskId: mongoose.Types.ObjectId;

async function db() {
  if (mongoose.connection.readyState === 0) await mongoose.connect(E2E_MONGODB_URI);
  const handle = mongoose.connection.db;
  if (!handle) throw new Error("no database handle");
  return handle;
}

test.beforeEach(async () => {
  await seed();
  const handle = await db();
  const block = { description: "", builtIn: false, params: {}, provider: "claude", model: "", fallbackModel: "", prompt: "", gateKind: "", createdAt: new Date(), updatedAt: new Date() };
  await handle.collection("agentblocks").deleteMany({ key: { $in: ["pictures-step", "pictures-push"] } });
  await handle.collection("agentblocks").insertMany([
    { ...block, key: "pictures-step", kind: "step", name: "Step", prompt: "make the change", capability: "edit", deterministic: false },
    { ...block, key: "pictures-push", kind: "step", name: "Push", capability: "read-only", deterministic: true },
  ]);
  await handle.collection("agents").insertOne({
    _id: AGENT, name: "Looks", description: "", scope: "user", owner: ADMIN_ID, project: null, builtIn: false,
    composition: { analysis: [], implementation: [{ key: "pictures-step" }], verification: [], delivery: [{ key: "pictures-push" }] },
  });
  await handle.collection("projects").updateOne(
    { _id: PROJECT_ID },
    { $set: { repositoryUrl: REPO, repositories: [] }, $unset: { githubRepo: "", gitlabRepo: "" } }
  );
  const identity = new mongoose.Types.ObjectId();
  await handle.collection("users").insertOne({
    _id: identity, username: "worker-pictures", fullName: "rig · worker-pictures", password: await bcrypt.hash("unused-worker-pictures", 4),
    email: "", kind: "machine", role: "member", createdAt: new Date(),
  });
  await handle.collection("workers").updateOne(
    { _id: WORKER_ID },
    { $set: { owner: ADMIN_ID, identity, repos: [{ remote: `${REPO}.git`, path: "/e2e/pictures" }], lastSeenAt: new Date() } }
  );
  await handle.collection("tasks").deleteMany({ project: PROJECT_ID, status: "todo" });
  taskId = new mongoose.Types.ObjectId();
  await handle.collection("tasks").insertOne({
    _id: taskId, project: PROJECT_ID, taskNumber: TASK_NUMBER, title: "The total is cut off", description: "", priority: "medium", category: "bug",
    status: "todo", assignee: ADMIN_ID, assignedBy: ADMIN_ID, agent: AGENT, checklist: [], linkedPRs: [], blockedBy: [], relations: [],
    watchers: [], customFieldValues: {}, order: 0, createdBy: ADMIN_ID, createdAt: new Date(), updatedAt: new Date(), execution: { attempts: 0 },
  });
});

test.afterEach(async () => {
  const handle = await db();
  await handle.collection("agentblocks").deleteMany({ key: { $in: ["pictures-step", "pictures-push"] } });
  await handle.collection("agents").deleteMany({ _id: AGENT });
  await mongoose.disconnect();
});

async function claim(request: APIRequestContext) {
  const runId = randomUUID();
  const answer = await request.post(`/api/projects/${PROJECT_ID}/tasks/claim`, { headers: asWorker, data: { runId } });
  expect(answer.status(), await answer.text()).toBe(200);
  const body = await answer.json();
  expect(body._id).toBe(String(taskId));
  return { runId, namedFiles: body.namedFiles };
}

const picture = (request: APIRequestContext, fileId: string, runId: string, headers: Record<string, string> = asWorker, task = String(taskId)) =>
  request.get(`/api/projects/${PROJECT_ID}/tasks/${task}/pictures/${fileId}?runId=${runId}`, { headers });

async function upload(request: APIRequestContext, name: string, mimeType: string, buffer: Buffer): Promise<string> {
  const response = await request.post("/api/uploads", {
    headers: ADMIN_AUTH,
    multipart: { file: { name, mimeType, buffer }, projectId: String(PROJECT_ID) },
  });
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()).fileId;
}

async function storedOnAnotherBoard(): Promise<string> {
  const handle = await db();
  const project = await handle.collection("projects").findOne({ _id: PROJECT_ID });
  const stream = new mongoose.mongo.GridFSBucket(handle, { bucketName: "uploads" }).openUploadStream("secret.png", {
    metadata: { contentType: "image/png", project: OTHER_PROJECT_ID, organisation: project?.organisation },
  });
  await new Promise<void>((resolve, reject) => Readable.from(PNG).pipe(stream).on("finish", resolve).on("error", reject));
  return String(stream.id);
}

const describeAs = async (description: string) => (await db()).collection("tasks").updateOne({ _id: taskId }, { $set: { description } });

test("a picture put in the description on the page reaches the machine that runs the task, and only while it does", async ({ page, request }) => {
  await signIn(page, "admin");
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${TASK_NUMBER}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const description = page.locator("section").filter({ has: page.getByText("Description", { exact: true }) }).locator("textarea");
  const uploaded = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/uploads" && r.request().method() === "POST");
  await page.locator('input[type="file"]').setInputFiles({ name: "../../the total.png", mimeType: "image/png", buffer: PNG });
  const { fileId } = await (await uploaded).json();
  await expect(description).toHaveValue(new RegExp(`/api/uploads/${fileId}`));
  const saved = page.waitForResponse((r) => r.url().endsWith(`/tasks/${taskId}`) && r.request().method() === "PUT");
  await description.blur();
  expect((await saved).status()).toBe(200);

  expect((await picture(request, fileId, "run-not-claimed")).status()).toBe(403);

  const { runId, namedFiles } = await claim(request);
  expect(namedFiles).toEqual({ files: [{ fileId, from: "description" }], more: false });
  const given = await picture(request, fileId, runId);
  expect(given.status(), await given.text()).toBe(200);
  expect(await given.body()).toEqual(PNG);
  expect(given.headers()).toMatchObject({ "content-type": "image/png", "x-content-type-options": "nosniff" });

  // A person's token, another run, and another task of the board get nothing
  expect((await picture(request, fileId, runId, ADMIN_AUTH)).status()).toBe(401);
  expect((await picture(request, fileId, randomUUID())).status()).toBe(403);
  expect((await picture(request, fileId, runId, asWorker, String(new mongoose.Types.ObjectId()))).status()).toBe(403);
  // And the address the description holds is still not a machine's
  expect((await request.get(`/api/uploads/${fileId}`, { headers: asWorker })).status()).toBe(401);

  const released = await request.post(`/api/projects/${PROJECT_ID}/tasks/${taskId}/release`, { headers: asWorker });
  expect(released.status(), await released.text()).toBe(200);
  expect((await picture(request, fileId, runId)).status()).toBe(403);
});

test("a file of another board, one the task does not name and one that is gone answer alike", async ({ request }) => {
  const [mine, unnamed, elsewhere] = [await upload(request, "mine.png", "image/png", PNG), await upload(request, "unnamed.png", "image/png", PNG), await storedOnAnotherBoard()];
  const gone = String(new mongoose.Types.ObjectId());
  await describeAs(`${link(mine)} ${link(elsewhere)} ${link(gone)}`);
  const { runId } = await claim(request);

  expect((await picture(request, mine, runId)).status()).toBe(200);
  const answers = await Promise.all([elsewhere, unnamed, gone].map(async (fileId) => {
    const answer = await picture(request, fileId, runId);
    return { status: answer.status(), body: await answer.json() };
  }));

  expect(answers).toEqual(Array(3).fill({ status: 404, body: { error: "File not found" } }));
});

test("what a file is comes from its bytes, and a comment's file counts when its writer may edit the task", async ({ page, request }) => {
  const svg = await upload(request, "drawing.png", "image/png", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'));
  const misnamed = await upload(request, "notes.txt", "text/plain", PNG);
  await describeAs(`${link(svg)} ${link(misnamed)}`);
  const [typed, sent] = [await upload(request, "typed.png", "image/png", PNG), await upload(request, "sent.png", "image/png", PNG)];
  const comments = `/api/projects/${PROJECT_ID}/tasks/${taskId}/comments`;
  await signIn(page, "member");
  expect((await page.request.post(comments, { headers: SAME_ORIGIN, data: { body: `here: ${link(typed)}` } })).status()).toBe(201);
  expect((await request.post(comments, { headers: MEMBER_AUTH, data: { body: `here: ${link(sent)}` } })).status()).toBe(201);

  const { runId, namedFiles } = await claim(request);

  expect(namedFiles.files).toEqual([
    { fileId: svg, from: "description" },
    { fileId: misnamed, from: "description" },
    { fileId: typed, from: "comment", author: MEMBER_FULL_NAME, writtenAt: expect.any(String) },
  ]);
  expect((await picture(request, svg, runId)).status()).toBe(415);
  expect((await picture(request, misnamed, runId)).headers()["content-type"]).toBe("image/png");
  expect((await picture(request, typed, runId)).status()).toBe(200);
  expect((await picture(request, sent, runId)).status()).toBe(404);

  // Judged as the picture is asked for: a writer who may no longer edit takes theirs away
  await (await db()).collection("grants").updateOne({ _id: GRANT_ID }, { $set: { relation: "commenter" } });
  expect((await picture(request, typed, runId)).status()).toBe(404);
});
