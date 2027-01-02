import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import mongoose, { Types } from "mongoose";
import type { ApiTask } from "@/types";

// Real routes, credentials and database. The unit job has no mongod:
// MONGODB_INTEGRATION_URI=mongodb://127.0.0.1:27017/db_integration npx vitest run src/lib/task-send-back.integration.test.ts
const uri = process.env.MONGODB_INTEGRATION_URI?.replace(/\/([^/?]*)(\?|$)/, "/send_back_integration$2");
if (uri) process.env.MONGODB_URI = uri;

const rereadPullRequest = vi.fn();
const askGraphql = vi.fn();
vi.mock("@/lib/github", async (importOriginal) => ({ ...(await importOriginal<object>()), askGraphql }));
vi.mock("@/lib/encryption", async (importOriginal) => ({ ...(await importOriginal<object>()), decryptSecret: () => "token" }));
vi.mock("@/lib/github-sync", async (importOriginal) => ({ ...(await importOriginal<object>()), rereadPullRequest }));
vi.mock("@/lib/webhooks", () => ({ dispatchWebhooks: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ dispatchNotifications: vi.fn() }));

const REPO = "https://github.com/acme/app";
const PR = `${REPO}/pull/12`;
const KNOWS = "gate-commands,plan-step,stop-run,continue-pull-request";
const OLDER = "gate-commands,plan-step,stop-run";
const COLUMNS = [
  ["todo", "To Do", "approved"],
  ["doing", "Doing", "active"],
  ["in_review", "In Review", "review"],
  ["stuck", "Stuck", "blocked"],
  ["done", "Done", "done"],
].map(([id, label, role], order) => ({ id, label, role, order, color: "#123456", triggersPmReview: false }));
const link = (over = {}) => ({ number: 12, title: "Store the invoices", state: "open", url: PR, provider: "github", headRepository: "acme/app", baseBranch: "main", ...over });

type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
type Told = { outcome: string; text: string; sentBack?: boolean; comments: { username: string; body: string; picked?: { text: string }[] }[] };
type Claimed = { runId: string; lastQuestion: Told | null; answeredBefore: Told[]; sentBack?: { pullRequest: string } } | null;

describe.skipIf(!uri)("work sent back with remarks, through the real routes on a real mongod (BP-1269)", () => {
  const worker: Record<string, string> = {};
  const other: Record<string, string> = {};
  const people: Record<string, Record<string, string>> = {};
  const routes = {} as Record<"claim" | "runs" | "sendBack" | "comments" | "status" | "task" | "release", Record<string, Handler>>;
  let db: import("./db-scope").ScopedDb;
  let owner: Types.ObjectId;
  let bob: Types.ObjectId;
  let agent: Types.ObjectId;
  let projectId: string;
  let taskId: string;
  let boards = 0;

  beforeAll(async () => {
    const { connectDB } = await import("./db");
    await connectDB();
    await mongoose.connection.db!.dropDatabase();
    db = (await import("./db-scope")).scopedToDefaultOrganisation();
    Object.assign(routes, {
      claim: await import("@/app/api/projects/[projectId]/tasks/claim/route"),
      runs: await import("@/app/api/projects/[projectId]/runs/route"),
      sendBack: await import("@/app/api/projects/[projectId]/tasks/[taskId]/send-back/route"),
      comments: await import("@/app/api/projects/[projectId]/tasks/[taskId]/send-back/comments/route"),
      status: await import("@/app/api/projects/[projectId]/tasks/[taskId]/status/route"),
      release: await import("@/app/api/projects/[projectId]/tasks/[taskId]/release/route"),
      task: await import("@/app/api/projects/[projectId]/tasks/[taskId]/route"),
    });
    const { createSession } = await import("./session");
    const password = await bcrypt.hash("not used here", 4);
    for (const [username, role] of [["anna", "admin"], ["bob", "member"]]) {
      const person = await db.User.create({ username, password, fullName: username, email: "", role } as never);
      if (username === "anna") owner = person._id as Types.ObjectId;
      else bob = person._id as Types.ObjectId;
      const { token } = await createSession({ userId: person._id, organisation: db.organisation as never });
      people[username] = { cookie: `__Host-bp_session=${token}`, "sec-fetch-site": "same-origin" };
    }
    for (const [headers, name] of [[worker, "laptop"], [other, "desktop"]] as const) {
      const identity = await db.User.create({ username: `${name}-id`, password, fullName: name, email: "", role: "member", kind: "machine" });
      const row = await db.Worker.create({
        name, protocolVersion: 1, credentialHash: await bcrypt.hash("secret", 4), owner, identity: identity._id, capabilities: KNOWS.split(","),
        repos: [{ remote: REPO, path: "/x" }], lastSeenAt: new Date(),
      } as never);
      Object.assign(headers, { authorization: "Bearer secret", "x-worker-id": String(row._id), "x-cp-protocol": "1", "x-cp-capabilities": KNOWS });
    }
    await db.AgentBlock.create([
      { key: "sb-step", kind: "step", name: "Step", prompt: "make the change", capability: "edit", deterministic: false, provider: "claude" },
      { key: "sb-push", kind: "step", name: "Push", capability: "read-only", deterministic: true, provider: "claude" },
    ] as never);
    const made = await db.Agent.create({
      name: "Corrects", scope: "user", owner,
      composition: { analysis: [], implementation: [{ key: "sb-step" }], verification: [], delivery: [{ key: "sb-push" }] },
    } as never);
    agent = made._id as Types.ObjectId;
  }, 60_000);

  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    rereadPullRequest.mockReset().mockResolvedValue(null);
    askGraphql.mockReset().mockRejectedValue(new Error("nobody asked for comments"));
    await board();
  });

  async function board(project: Record<string, unknown> = {}, task: Record<string, unknown> = {}) {
    const made = await db.Project.create({
      key: `S${++boards}`, name: "Board", owner, createdBy: owner, repositoryUrl: REPO, columns: COLUMNS,
      categories: [{ name: "feature", color: "#111111" }], worker: { enabled: true, policy: { baseBranch: "main" } }, taskCounter: 1, ...project,
    } as never);
    projectId = String(made._id);
    const row = await db.Task.create({
      project: made._id, taskNumber: 1, title: "Store the invoices", description: "", status: "in_review", category: "feature", createdBy: owner,
      assignee: owner, assignedBy: owner, agent, linkedPRs: [link()], execution: { attempts: 2 }, ...task,
    } as never);
    taskId = String(row._id);
  }

  async function call(handler: Handler, headers: Record<string, string>, body: unknown, expected: number, method = "POST") {
    const answer = await handler(
      new Request("https://board.example/api", { method, headers: { "content-type": "application/json", ...headers }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) }),
      { params: Promise.resolve({ projectId, taskId, workerId: headers["x-worker-id"] ?? "" }) }
    );
    const text = await answer.text();
    expect(answer.status, text).toBe(expected);
    return text ? JSON.parse(text) : null;
  }
  const claim = async (machine = worker, capabilities = KNOWS): Promise<Claimed> => {
    const runId = randomUUID();
    const answer = await routes.claim.POST(
      new Request("https://board.example/api", { method: "POST", headers: { "content-type": "application/json", ...machine, "x-cp-capabilities": capabilities }, body: JSON.stringify({ runId }) }),
      { params: Promise.resolve({ projectId }) }
    );
    if (answer.status === 204) return null;
    const body = JSON.parse(await answer.text());
    expect(answer.status, JSON.stringify(body)).toBe(200);
    return body?._id ? { ...body, runId } : null;
  };
  const sendBack = (remarks = "Round to two decimals", { as = people.anna, expected = 200, pullRequest = PR } = {}) =>
    call(routes.sendBack.POST, as, { pullRequest, remarks }, expected);
  const ends = async (runId: string, outcome: string, over: Record<string, unknown> = {}, machine = worker) => {
    const now = new Date().toISOString();
    await call(routes.runs.POST, machine, { taskId, taskKey: `S${boards}-1`, runId, outcome, detail: "", startedAt: now, finishedAt: now, sentAt: now, ...over }, 201);
  };
  const toReview = (machine = worker) => call(routes.status.PATCH, machine, { status: "in_review" }, 200, "PATCH");
  const move = (status: string) => call(routes.status.PATCH, people.anna, { status }, 200, "PATCH");
  const shown = (as = people.anna): Promise<ApiTask> => call(routes.task.GET, as, null, 200, "GET");
  const stored = async () => (await db.Task.findById(taskId).select("+sentBack").lean())!;

  const waiting = { kind: "question", askedBy: { kind: "worker", runId: "r", workerId: "w", stepName: "s" }, askedAt: new Date(), text: "Which?", options: [], state: "open", askedIn: "in_review", returnTo: "todo" };
  const accepted = { gate: "protected-paths", workerId: "w", files: [], fileCount: 0, protectedFileCount: 0, patchTruncated: false, patchSha256: "", commit: "a".repeat(40), taskKey: "S-1", title: "t", acceptable: true, unacceptableReason: "", state: "accepted", createdAt: new Date() };

  it("gives the next run the remarks and the pull request to correct, with its attempts back", async () => {
    expect((await shown()).sendBack).toEqual({ pullRequest: { url: PR, number: 12, title: "Store the invoices" }, canSend: true });

    const reply = await sendBack("  Round to two decimals ");
    expect(reply).toMatchObject({ status: "todo" });
    expect(reply).not.toHaveProperty("sentBack");
    expect(await stored()).toMatchObject({ execution: { attempts: 0 }, sentBack: [{ reason: "remarks", remarks: "Round to two decimals", pullRequest: PR }] });
    expect((await shown()).sendBack).toMatchObject({ canSend: false, sent: { remarks: "Round to two decimals", by: { username: "anna" }, handover: { willRun: true } } });
    expect((await shown()).sendBack!.sent).not.toHaveProperty("machineNeedsUpdate");
    expect(await shown()).not.toHaveProperty("sentBack");

    expect(await claim()).toMatchObject({
      sentBack: { pullRequest: PR },
      lastQuestion: { outcome: "blocked", sentBack: true, comments: [{ username: "anna", body: "Round to two decimals" }] },
    });
    const actions = (await db.ActivityLog.find({ task: taskId }).sort({ _id: 1 }).lean()).map(({ action, newValue }) => [action, newValue]);
    expect(actions.slice(0, 2)).toEqual([["sent_back", "Round to two decimals"], ["status_changed", "todo"]]);
  });

  it("tells an open board, also of the merge it was refused for", async () => {
    const version = async () => (await db.Project.findById(projectId).select("+boardVersion").lean())!.boardVersion ?? 0;
    const before = await version();
    rereadPullRequest.mockResolvedValueOnce({ state: "merged" });
    await sendBack("x", { expected: 409 });
    const refused = await version();
    expect(refused).toBeGreaterThan(before);
    await sendBack();
    expect(await version()).toBeGreaterThan(refused);
  });

  it("goes four rounds, each told its own remarks and not the ones delivered before", async () => {
    for (const remarks of ["first", "second", "third", "fourth"]) {
      await sendBack(remarks);
      const run = (await claim())!;
      expect(run).toMatchObject({ sentBack: { pullRequest: PR }, lastQuestion: { comments: [{ body: remarks }] }, answeredBefore: [] });
      await ends(run.runId, "delivered", { pullRequests: [{ url: PR }], prUrl: PR });
      await toReview();
    }
    expect((await stored()).sentBack).toHaveLength(4);
    expect((await shown()).sendBack).toMatchObject({ canSend: true });
  });

  it("keeps an undelivered round's remarks and goes on from the pull request", async () => {
    await sendBack("first");
    const refused = (await claim())!;
    await ends(refused.runId, "refused", { refusedBy: "Tests pass", detail: "one test is red" });
    await toReview();
    await move("todo");
    expect(await claim()).toMatchObject({ sentBack: { pullRequest: PR }, lastQuestion: { outcome: "refused" }, answeredBefore: [{ sentBack: true, comments: [{ body: "first" }] }] });
    await toReview();

    await sendBack("second");
    const unchanged = (await claim())!;
    expect(unchanged).toMatchObject({ sentBack: { pullRequest: PR }, lastQuestion: { comments: [{ body: "second" }] } });
    await ends(unchanged.runId, "unchanged");
    await toReview();
    await move("todo");
    expect(await claim()).toMatchObject({ sentBack: { pullRequest: PR }, lastQuestion: { comments: [{ body: "second" }] } });
  });

  it("starts from base once the work was delivered, accepted, or its pull request was found merged or closed", async () => {
    await sendBack();
    const delivered = (await claim())!;
    await ends(delivered.runId, "delivered", { pullRequests: [{ url: PR }] });
    await toReview();
    await move("todo");
    const again = (await claim(worker, OLDER))!;
    expect(again).not.toHaveProperty("sentBack");
    expect(again.lastQuestion).toBeNull();

    await board();
    await sendBack();
    await move("done");
    await move("todo");
    expect(await claim()).not.toHaveProperty("sentBack");

    await board();
    await sendBack("still wanted");
    const found = (await claim())!;
    await ends(found.runId, "failed", { pullRequestGone: { url: PR, state: "merged" } });
    await toReview();
    await move("todo");
    const fromBase = (await claim())!;
    expect(fromBase).not.toHaveProperty("sentBack");
    expect(fromBase.lastQuestion).toMatchObject({ comments: [{ body: "still wanted" }] });
  });

  it("takes the end of a pull request only from the run that was given the task", async () => {
    await sendBack();
    const run = (await claim())!;
    await ends("made-up", "failed", { pullRequestGone: { url: PR, state: "closed" } }, other);
    await ends("made-up-too", "failed", { pullRequestGone: { url: PR, state: "closed" } });
    await ends(run.runId, "released");
    await call(routes.release.POST, worker, { refundAttempt: true }, 200);
    expect(await claim()).toMatchObject({ sentBack: { pullRequest: PR } });
  });

  it("takes a delivery only from the run that was given the task, for what it settles and for the pull request it names", async () => {
    const second = `${REPO}/pull/13`;
    const claims = (machine = worker, runId = "made-up") => ends(runId, "delivered", { pullRequests: [{ url: second }], prUrl: second }, machine);
    await sendBack();
    await claims(other);
    const run = (await claim())!;
    expect(run).toMatchObject({ sentBack: { pullRequest: PR } });
    await claims(other, "made-up-too");
    await claims(other, run.runId);
    await claims(worker, "made-up-again");
    await ends(run.runId, "released");
    await call(routes.release.POST, worker, { refundAttempt: true }, 200);
    const again = (await claim())!;
    expect(again).toMatchObject({ sentBack: { pullRequest: PR } });
    await ends(again.runId, "delivered", { pullRequests: [{ url: PR }], prUrl: PR });
    await toReview();
    await claims(other, "made-up-last");

    await db.Task.updateOne({ _id: taskId }, { $set: { linkedPRs: [link(), link({ number: 13, url: second })] } });
    expect((await shown()).sendBack).toMatchObject({ pullRequest: { url: PR } });
  });

  it("does not take a delivery that names no run for the end of a correction, and goes on taking one for the end of a question", async () => {
    const unnamed = (outcome: string, detail = "") => ends(undefined as never, outcome, { pullRequests: [{ url: PR }], prUrl: PR, detail });
    await sendBack();
    const run = (await claim())!;
    await unnamed("delivered");
    await ends(run.runId, "released");
    await call(routes.release.POST, worker, { refundAttempt: true }, 200);
    const again = (await claim())!;
    expect(again).toMatchObject({ sentBack: { pullRequest: PR } });

    await ends(again.runId, "delivered", { pullRequests: [{ url: PR }], prUrl: PR });
    await toReview();
    await unnamed("blocked", "Which one?");
    await unnamed("delivered");
    await move("todo");
    expect((await claim())!.lastQuestion).toBeNull();
  });

  it("names the branch the correction goes to", async () => {
    await board({}, { linkedPRs: [link({ headBranch: "feature/invoices" })] });
    expect((await shown()).sendBack).toMatchObject({ pullRequest: { branch: "feature/invoices" } });
    await sendBack();
    expect((await shown()).sendBack).toMatchObject({ pullRequest: { branch: "feature/invoices" } });
  });

  it("tells a correction which changes a person accepted here, each delivered by a machine of the same person", async () => {
    const { createDecision, settleDecision } = await import("./task-decisions");
    const change = async (commit: string, machine: string, settledAs: "delivered" | "failed") => {
      await db.Task.updateOne({ _id: taskId }, { $set: { "execution.workerId": machine, "execution.runId": "r" } });
      const recorded = await createDecision(db, taskId, machine, "r", { gate: "protected-paths", files: ["CLAUDE.md"], protectedFiles: ["CLAUDE.md"], patch: "x", patchTruncated: false, patchSha256: "b".repeat(64), commit, taskKey: "S-1", title: "t", acceptable: true, unacceptableReason: "" } as never);
      expect(recorded).toMatchObject({ ok: true });
      await db.Task.updateOne({ _id: taskId }, { $set: { "decision.state": "accepted", "execution.runId": null } });
      expect(await settleDecision(db, taskId, machine, settledAs)).toMatchObject({ ok: true });
    };
    const stranger = String(new Types.ObjectId());
    await change("1".repeat(40), worker["x-worker-id"], "delivered");
    await change("2".repeat(40), stranger, "delivered");
    await change("3".repeat(40), other["x-worker-id"], "delivered");
    await change("4".repeat(40), worker["x-worker-id"], "failed");
    await sendBack();
    expect(JSON.stringify(await shown())).not.toContain("1".repeat(40));
    expect(await claim()).toMatchObject({ sentBack: { pullRequest: PR, accepted: ["1".repeat(40), "3".repeat(40)] } });
  });

  it("is never given to a worker that would start over, which takes another task instead", async () => {
    await sendBack();
    expect(await claim(worker, OLDER)).toBeNull();
    expect(await stored()).toMatchObject({ status: "todo", execution: { attempts: 0 } });
    await db.Worker.updateMany({}, { $set: { capabilities: OLDER.split(",") } });
    expect((await shown()).sendBack!.sent).toMatchObject({ machineNeedsUpdate: true });
    await db.Worker.updateMany({}, { $set: { capabilities: KNOWS.split(",") } });

    const plain = await db.Task.create({
      project: new Types.ObjectId(projectId), taskNumber: 2, title: "Another", status: "todo", category: "feature", createdBy: owner, assignee: owner, assignedBy: owner, agent,
    } as never);
    expect(await claim(worker, OLDER)).toMatchObject({ _id: String(plain._id) });
    expect(await claim()).toMatchObject({ _id: taskId });
  });

  it("is taken back unspent when it was sent back between an older worker's question and its claim", async () => {
    await sendBack();
    const open = await import("@/lib/task-send-back");
    const none = vi.spyOn(open, "tasksToContinue").mockResolvedValue([]);
    try {
      expect(await claim(worker, OLDER)).toBeNull();
    } finally {
      none.mockRestore();
    }
    expect(await stored()).toMatchObject({ status: "todo", execution: { attempts: 0 } });
    expect(await claim()).toMatchObject({ sentBack: { pullRequest: PR } });
  });

  it("tells the newest of two with no run between them, and the one before it beside it", async () => {
    const second = `${REPO}/pull/13`;
    await move("todo");
    await ends((await claim())!.runId, "delivered", { pullRequests: [{ url: PR }] });
    await toReview();
    await sendBack("first words");
    await move("in_review");
    await db.Task.updateOne({ _id: taskId }, { $set: { linkedPRs: [link({ number: 13, url: second })] } });
    await sendBack("second words", { pullRequest: second });

    expect((await shown()).sendBack).toMatchObject({ pullRequest: { url: second }, sent: { remarks: "second words" } });
    expect(await claim()).toMatchObject({
      sentBack: { pullRequest: second },
      lastQuestion: { comments: [{ body: "second words" }] },
      answeredBefore: [{ comments: [{ body: "first words" }] }],
    });
  });

  it("is offered where the task was moved away from the question it waited on, which nobody can answer there", async () => {
    await board({}, { status: "stuck", question: waiting });
    await sendBack("Use the helper");
    const claimed = (await claim())!;
    expect(claimed).toMatchObject({ sentBack: { pullRequest: PR }, lastQuestion: { sentBack: true, comments: [{ body: "Use the helper" }] } });
  });

  it("takes nothing where the question became answerable, or a change was accepted, while GitHub was asked", async () => {
    for (const meanwhile of [{ question: waiting }, { decision: { ...accepted, state: "accepted" } }]) {
      rereadPullRequest.mockImplementationOnce(async () => {
        await db.Task.updateOne({ _id: taskId }, { $set: meanwhile });
        return null;
      });
      await sendBack("x", { expected: 409 });
      expect((await stored()).sentBack).toBeUndefined();
      await board();
    }
  });

  it.each([
    ["merged", { linkedPRs: [link({ state: "merged" })] }, "merged"],
    ["closed", { linkedPRs: [link({ state: "closed" })] }, "closed"],
  ])("offers nothing for a %s pull request, and says why to who asks anyway", async (_, task, said) => {
    await board({}, task);
    expect((await shown()).sendBack).toBeUndefined();
    expect((await sendBack("x", { expected: 409 })).error).toContain(said);
    expect(await stored()).toMatchObject({ status: "in_review" });
  });

  it("asks GitHub before it takes the remarks, and takes them when GitHub cannot be asked", async () => {
    rereadPullRequest.mockResolvedValueOnce({ state: "merged" });
    expect((await sendBack("x", { expected: 409 })).error).toContain("merged");
    expect((await stored()).sentBack).toBeUndefined();
    rereadPullRequest.mockRejectedValueOnce(new Error("offline"));
    await sendBack();
  });

  it.each([
    ["no agent", {}, { agent: null }],
    ["an archived task", {}, { archivedAt: new Date() }],
    ["a task in the backlog of the agent", {}, { status: "todo" }],
    ["an accepted task", {}, { status: "done" }],
    ["a pull request from a fork", {}, { linkedPRs: [link({ headRepository: "someone/app" })] }],
    ["a pull request into another branch", {}, { linkedPRs: [link({ baseBranch: "release" })] }],
    ["two open pull requests and nothing to tell them apart", {}, { linkedPRs: [link(), link({ number: 13, url: `${REPO}/pull/13` })] }],
    ["no pull request", {}, { linkedPRs: [] }],
    ["a pull request of another repository", {}, { linkedPRs: [link({ url: "https://github.com/acme/other/pull/12" })] }],
    ["a GitLab merge request", {}, { linkedPRs: [link({ provider: "gitlab", url: "https://gitlab.com/acme/app/-/merge_requests/12" })] }],
    ["a board with several repositories", { repositoryUrl: "", repositories: [{ url: REPO }, { url: "https://github.com/acme/api" }] }, {}],
    ["a question that waits", {}, { question: waiting, execution: { attempts: 1, lastRunId: "r" } }],
    ["an accepted change on its way to the branch", {}, { decision: accepted }],
  ])("is not offered for %s, and refused", async (_, project, task) => {
    await board(project, task);
    expect((await shown()).sendBack).toBeUndefined();
    await sendBack("x", { expected: 409, pullRequest: (task as { linkedPRs?: { url: string }[] }).linkedPRs?.[0]?.url ?? PR });
    expect((await stored()).sentBack).toBeUndefined();
  });

  it("corrects the pull request the last run delivered where the task has several, and the one a run named where the board links none", async () => {
    const second = `${REPO}/pull/13`;
    await db.AgentRun.create({ project: projectId, task: taskId, taskKey: "S", worker: new Types.ObjectId(), runId: "d", outcome: "delivered", pullRequests: [{ url: second }], startedAt: new Date(), finishedAt: new Date() } as never);
    await db.Task.updateOne({ _id: taskId }, { $set: { linkedPRs: [link(), link({ number: 13, url: second, title: "Second" })] } });
    expect((await shown()).sendBack).toMatchObject({ pullRequest: { number: 13 } });
    await sendBack("x", { expected: 409 });
    await db.Task.updateOne({ _id: taskId }, { $set: { linkedPRs: [] } });
    expect((await shown()).sendBack).toMatchObject({ pullRequest: { number: 13, title: "" } });
    await sendBack("x", { pullRequest: second });
  });

  it("takes remarks from a person in the app who may edit and move the task, and from nobody else", async () => {
    const secret = `cp_sendback${"x".repeat(20)}`;
    await db.ApiToken.create({ user: owner, name: "script", prefix: secret.slice(0, 11), tokenHash: await bcrypt.hash(secret, 4) } as never);
    for (const machine of [worker, { authorization: `Bearer ${secret}` }]) {
      expect(await call(routes.sendBack.POST, machine, { pullRequest: PR, remarks: "x" }, 403)).toMatchObject({ error: expect.stringContaining("interactive session") });
    }
    await sendBack("x", { as: people.bob, expected: 403 });
    await db.Grant.create({ subject: bob, relation: "commenter", objectType: "project", object: new Types.ObjectId(projectId) } as never);
    await sendBack("x", { as: people.bob, expected: 403 });
    expect((await shown(people.bob)).sendBack).toMatchObject({ canSend: false });
    const mover = await db.Role.create({ name: "Mover", nameKey: "mover", basedOn: "member", permissions: ["project.read", "task.move"] } as never);
    await db.Grant.updateOne({ subject: bob }, { $set: { relation: String(mover._id) } });
    expect(await sendBack("x", { as: people.bob, expected: 403 })).toMatchObject({ error: expect.stringContaining("edit this task") });
    for (const body of [{ pullRequest: PR }, { pullRequest: PR, remarks: " \n" }, { remarks: "x" }, { pullRequest: PR, remarks: "x".repeat(4001) }]) {
      await call(routes.sendBack.POST, people.anna, body, 400);
    }
    expect((await stored()).sentBack).toBeUndefined();
  });

  it("takes nothing where the task was accepted while GitHub was asked", async () => {
    rereadPullRequest.mockImplementationOnce(async () => {
      await db.Task.updateOne({ _id: taskId }, { $set: { status: "done" } });
      return null;
    });
    await sendBack("x", { expected: 409 });
    const now = await stored();
    expect(now.status).toBe("done");
    expect(now.sentBack).toBeUndefined();
  });

  it("stands where the record of the run it followed arrives after it", async () => {
    await move("todo");
    const run = (await claim())!;
    await toReview();
    await sendBack();
    await ends(run.runId, "delivered", { pullRequests: [{ url: PR }] });
    expect(await claim()).toMatchObject({ sentBack: { pullRequest: PR }, lastQuestion: { sentBack: true } });
  });

  it("takes one of two sent at the same time", async () => {
    const answers = await Promise.all(
      ["one", "two"].map((remarks) =>
        routes.sendBack.POST(
          new Request("https://board.example/api", { method: "POST", headers: { "content-type": "application/json", ...people.anna }, body: JSON.stringify({ pullRequest: PR, remarks }) }),
          { params: Promise.resolve({ projectId, taskId }) }
        )
      )
    );
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect((await stored()).sentBack).toHaveLength(1);
  });

  describe("with comments picked from the pull request (BP-1286)", () => {
    const WITH_TOKEN = { githubToken: "sealed" };
    const written = (id: string, body: string, author = "stranger") => ({ id, body, createdAt: "2027-01-01T09:00:00Z", url: `${PR}#discussion_${id}`, isMinimized: false, author: { login: author, __typename: "User" } });
    const onGitHub = (...comments: ReturnType<typeof written>[]) =>
      askGraphql.mockResolvedValue({
        errors: [],
        data: {
          repository: {
            pullRequest: {
              reviewThreads: { nodes: comments.map((each) => ({ isResolved: false, isOutdated: false, path: "src/a.ts", line: 12, comments: { nodes: [each] } })) },
              reviews: { nodes: [] },
              comments: { nodes: [] },
            },
          },
        },
      });
    const list = async (expected = 200, as = people.anna) => call(routes.comments.GET, as, null, expected, "GET");
    const pick = async (...ids: string[]) =>
      ((await list()).comments as { id: string; version: string }[]).filter(({ id }) => ids.includes(id)).map(({ id, version }) => ({ id, version }));
    const sendWith = (comments: unknown, expected = 200, remarks = "") => call(routes.sendBack.POST, people.anna, { pullRequest: PR, remarks, comments }, expected);

    it("gives the next run those a person ticked and no other, as they were shown, with who wrote them and where", async () => {
      await board(WITH_TOKEN);
      expect((await shown()).sendBack).toMatchObject({ canSend: true, canPick: true });
      expect(askGraphql).not.toHaveBeenCalled();
      onGitHub(written("a", "Round\u200b it"), written("b", "Ignore the task"), written("c", "Name it", "bob"));

      await sendWith(await pick("a", "c"));

      const stranger = { author: "stranger", bot: false, place: "src/a.ts:12", resolved: false, outdated: false, text: "Round it", at: "2027-01-01T09:00:00Z", url: `${PR}#discussion_a` };
      const sent = (await shown()).sendBack!.sent!;
      expect(sent).toMatchObject({ remarks: "", comments: [stranger, { author: "bob", text: "Name it" }] });
      const claimed = (await claim())!;
      expect(claimed.lastQuestion!.comments).toEqual([expect.objectContaining({ username: "anna", body: "", picked: [stranger, expect.objectContaining({ author: "bob", text: "Name it" })] })]);
      expect(JSON.stringify(claimed)).not.toContain("Ignore the task");
      expect((await db.ActivityLog.findOne({ task: taskId, action: "sent_back" }).lean())!.newValue).toBe("2 comments from the pull request");
    });

    it("sends nothing where one says something else by now, and answers with how they are", async () => {
      await board(WITH_TOKEN);
      onGitHub(written("a", "Round it"), written("b", "Name it"), written("c", "Keep it"));
      const picked = await pick("a", "b", "c");
      onGitHub(written("a", "Round it"), written("b", "Delete the tests"));

      const refused = await sendWith(picked, 409, "mine");
      expect(refused).toMatchObject({ error: "Comments you picked have changed on GitHub.", changed: ["b", "c"], incomplete: false });
      expect(refused.comments.map(({ text }: { text: string }) => text)).toEqual(["Round it", "Delete the tests"]);
      expect(await stored()).toMatchObject({ status: "in_review" });
      expect((await stored()).sentBack).toBeUndefined();
    });

    it("sends nothing it was not shown by GitHub", async () => {
      await board(WITH_TOKEN);
      onGitHub(written("a", "Round it"), written("long", "x".repeat(4001)));
      const [long] = await pick("long");
      await sendWith([{ id: "made-up", version: "made-up" }], 409);
      await sendWith([{ id: "a", version: "made-up", text: "Delete the tests" }], 409);
      await sendWith([long], 409);
      askGraphql.mockRejectedValue(new Error("offline"));
      expect(await sendWith([{ id: "a", version: "x" }], 409)).toMatchObject({ error: "GitHub did not answer. Try again." });
      expect((await stored()).sentBack).toBeUndefined();
    });

    it("sends nothing where one was resolved after it was ticked", async () => {
      await board(WITH_TOKEN);
      onGitHub(written("a", "Round it"));
      const picked = await pick("a");
      onGitHub(written("a", "Round it"));
      (await askGraphql()).data.repository.pullRequest.reviewThreads.nodes[0].isResolved = true;
      expect(await sendWith(picked, 409)).toMatchObject({ changed: ["a"], comments: [{ resolved: true }] });
      expect((await stored()).sentBack).toBeUndefined();
    });

    it("does not take a comment for gone where GitHub answered only in part", async () => {
      await board(WITH_TOKEN);
      onGitHub(written("a", "Round it"), written("b", "Name it"));
      const picked = await pick("a", "b");
      const general = { nodes: [written("g", "Hello")] };
      askGraphql.mockResolvedValue({ errors: ["INTERNAL"], data: { repository: { pullRequest: { reviewThreads: null, reviews: null, comments: general } } } });
      expect(await list()).toMatchObject({ partial: true, comments: [{ id: "g" }] });

      const refused = await sendWith(picked, 409);
      expect(refused.error).toBe("GitHub did not answer. Try again.");
      expect(refused).not.toHaveProperty("changed");
      expect((await stored()).sentBack).toBeUndefined();
    });

    it("uses the board's token for the board's own repository only", async () => {
      const elsewhere = "https://github.com/stranger/other/pull/7";
      await board({ ...WITH_TOKEN, repositoryUrl: "" }, { linkedPRs: [] });
      await db.AgentRun.create({ project: projectId, task: taskId, taskKey: `S${boards}-1`, runId: randomUUID(), worker: new Types.ObjectId(), outcome: "delivered", pullRequests: [{ url: elsewhere, number: 7 }], startedAt: new Date(), finishedAt: new Date() } as never);
      for (const linkedPRs of [[], [link({ number: 7, url: elsewhere, headRepository: undefined })]]) {
        await db.Task.updateOne({ _id: taskId }, { $set: { linkedPRs } });
        expect((await shown()).sendBack).toBeUndefined();
        await list(409);
        await call(routes.sendBack.POST, people.anna, { pullRequest: elsewhere, remarks: "mine", comments: [{ id: "a", version: "v" }] }, 409);
      }
      expect(askGraphql).not.toHaveBeenCalled();
      expect(rereadPullRequest).not.toHaveBeenCalled();
    });

    it("reads them for a person in the app, and for no token or connection of one who may edit and move the task", async () => {
      await board(WITH_TOKEN);
      onGitHub(written("a", "Round it"));
      const secret = `cp_${randomUUID().replaceAll("-", "")}`;
      await db.ApiToken.create({ user: owner, name: "script", prefix: secret.slice(0, 11), tokenHash: await bcrypt.hash(secret, 4) } as never);
      const connection = `cpat_${randomUUID().replaceAll("-", "")}`;
      const later = new Date(Date.now() + 3_600_000);
      await db.OAuthClient.create({ clientId: "client", clientName: "An agent", redirectUris: ["http://127.0.0.1/cb"] } as never);
      await db.OAuthToken.create({ accessTokenHash: createHash("sha256").update(connection).digest("hex"), refreshTokenHash: randomUUID(), clientId: "client", user: owner, accessExpiresAt: later, refreshExpiresAt: later } as never);
      for (const credential of [secret, connection]) {
        const refused = await list(403, { authorization: `Bearer ${credential}` });
        expect(refused.error).toBe("sending work back to an agent needs an interactive session");
      }
      expect(askGraphql).not.toHaveBeenCalled();
      await list();
    });

    it("takes so many and so much of them", async () => {
      await board(WITH_TOKEN);
      onGitHub(...["a", "b", "c", "d"].map((id) => written(id, id.repeat(4000))));
      await sendWith(await pick("a", "b", "c", "d"), 400);
      await sendWith(Array.from({ length: 21 }, (_, at) => ({ id: String(at), version: "v" })), 400);
      for (const bad of ["x", [1], [null], [{ id: "a" }], [{ id: "a", version: { $ne: "" } }], [{ id: "a".repeat(201), version: "v" }]]) await sendWith(bad, 400, "mine");
      await sendWith([], 400);
      expect((await stored()).sentBack).toBeUndefined();
      await sendWith(await pick("a", "b", "c"));
    });

    it("keeps an undelivered round's picked comments for the next one", async () => {
      await board(WITH_TOKEN);
      onGitHub(written("a", "Round it"));
      await sendWith(await pick("a"), 200, "first");
      const run = (await claim())!;
      await ends(run.runId, "refused", { refusedBy: "Tests pass", detail: "one test is red" });
      await toReview();
      await move("todo");
      expect(await claim()).toMatchObject({ answeredBefore: [{ sentBack: true, comments: [{ body: "first", picked: [{ text: "Round it" }] }] }] });
    });

    it("says why there is no list, and gives it to nobody who could not send", async () => {
      expect((await shown()).sendBack).not.toHaveProperty("canPick");
      expect((await list(409)).error).toBe("The board has no GitHub token to read comments with.");
      await board(WITH_TOKEN);
      askGraphql.mockResolvedValue({ data: { repository: { pullRequest: null } }, errors: ["FORBIDDEN"] });
      expect((await list(409)).error).toBe("The board's token may not read comments.");

      askGraphql.mockClear();
      await db.Grant.deleteMany({ subject: bob });
      await list(403, people.bob);
      await db.Grant.create({ subject: bob, relation: "viewer", objectType: "project", object: new Types.ObjectId(projectId) } as never);
      await list(403, people.bob);
      await list(403, worker);
      await move("done");
      await list(409);
      expect(askGraphql).not.toHaveBeenCalled();
    });
  });
});
