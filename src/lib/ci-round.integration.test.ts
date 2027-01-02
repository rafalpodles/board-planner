import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import mongoose, { Types } from "mongoose";
import type { ApiTask } from "@/types";

// Real routes, credentials, database and HTTP to a stand-in for GitHub's API. The unit job has no mongod:
// MONGODB_INTEGRATION_URI=mongodb://127.0.0.1:27017/db_integration npx vitest run src/lib/ci-round.integration.test.ts
const uri = process.env.MONGODB_INTEGRATION_URI?.replace(/\/([^/?]*)(\?|$)/, "/ci_round_integration$2");
if (uri) process.env.MONGODB_URI = uri;
process.env.ENCRYPTION_KEY ||= "a".repeat(64);

vi.mock("@/lib/webhooks", () => ({ dispatchWebhooks: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ dispatchNotifications: vi.fn() }));

const REPO = "https://github.com/acme/app";
const PR = `${REPO}/pull/12`;
const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const MAIN = "f".repeat(40);
const KNOWS = "gate-commands,plan-step,stop-run,continue-pull-request,correct-ci";
const BEFORE = "gate-commands,plan-step,stop-run,continue-pull-request";
const COLUMNS = [
  ["todo", "To Do", "approved"],
  ["doing", "Doing", "active"],
  ["in_review", "In Review", "review"],
  ["done", "Done", "done"],
].map(([id, label, role], order) => ({ id, label, role, order, color: "#123456", triggersPmReview: false }));

const job = (id: number, name: string, conclusion: string | null, over: Record<string, unknown> = {}) => ({
  id, name, conclusion, status: conclusion ? "completed" : "in_progress", app: { id: 15368, slug: "github-actions" }, check_suite: { id: 70 }, html_url: `${REPO}/actions/runs/7/job/${id}`, ...over,
});
const github = {
  pull: {} as Record<string, unknown>,
  runs: {} as Record<string, unknown[]>,
  statuses: {} as Record<string, { context: string; state: string }[]>,
  /** Beside the one that every job here belongs to */
  workflows: {} as Record<string, Record<string, unknown>[]>,
  pulls: [] as Record<string, unknown>[],
  required: [] as string[],
  total: undefined as number | undefined,
  refuses: 0,
  baseRefuses: 0,
  actionsRefuse: 0,
  partRefuses: null as [string, number] | null,
  asked: [] as string[],
};

type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
type Answer = { state: string; why?: string; round?: number; of?: number; base?: string; failed?: { name: string; url: string | null; job: number | null; blocks: boolean; cancelled: boolean; onBase: boolean }[] };

describe.skipIf(!uri)("what CI says of delivered work, and the round it starts, through the real routes on a real mongod (BP-1274)", () => {
  const worker: Record<string, string> = {};
  const other: Record<string, string> = {};
  const routes = {} as Record<"claim" | "runs" | "ci" | "sendBack" | "status" | "task" | "agent" | "agents", Record<string, Handler>>;
  let server: Server;
  let db: import("./db-scope").ScopedDb;
  let owner: Types.ObjectId;
  let bob: Types.ObjectId;
  let anna: Record<string, string>;
  let agent: Types.ObjectId;
  let projectId: string;
  let taskId: string;
  let token: string;
  let boards = 0;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const path = decodeURIComponent(request.url ?? "");
      github.asked.push(path);
      const answer = (body: unknown, status = 200) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (github.refuses) return answer({ message: "no" }, github.refuses);
      if (github.baseRefuses && path.includes(`/commits/${MAIN}/`)) return answer({ message: "no" }, github.baseRefuses);
      const of = /\/commits\/([^/?]+)\/(check-runs|status)/.exec(path.replace(MAIN, "main"));
      const commit = /head_sha=(\w+)/.exec(path)?.[1];
      if (of && of[1] !== "main" && github.partRefuses?.[0] === of[2]) return answer({ message: "no" }, github.partRefuses[1]);
      if (commit && github.actionsRefuse) return answer({ message: "no" }, github.actionsRefuse);
      if (commit) {
        const at = commit === MAIN ? "main" : commit;
        const status = (github.runs[at] as ReturnType<typeof job>[] | undefined)?.some(({ conclusion, check_suite }) => !conclusion && check_suite.id === 70) ? "in_progress" : "completed";
        const run = { id: 7, workflow_id: 5, check_suite_id: 70, event: at === "main" ? "push" : "pull_request", status, head_branch: at === "main" ? "main" : "BP-1/worker", head_repository: { full_name: "acme/app" } };
        return answer({ workflow_runs: [run, ...(github.workflows[at] ?? [])] });
      }
      if (path.includes("/pulls?state=open")) return answer([github.pull, ...github.pulls]);
      if (of?.[2] === "check-runs") return answer({ total_count: github.total ?? (github.runs[of[1]] ?? []).length, check_runs: github.runs[of[1]] ?? [] });
      if (of) {
        const statuses = github.statuses[of[1]] ?? [];
        return answer({ state: statuses.some(({ state }) => state !== "success") ? "failure" : statuses.length ? "success" : "pending", total_count: statuses.length, statuses });
      }
      if (path.includes("/rules/branches/")) {
        return answer(github.required.length ? [{ type: "required_status_checks", parameters: { required_status_checks: github.required.map((context) => ({ context })) } }] : []);
      }
      if (/\/branches\/main$/.test(path)) return answer({ protected: false, commit: { sha: MAIN } });
      if (/\/pulls\/12$/.test(path)) return answer(github.pull);
      return answer({ message: path }, 404);
    });
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
    process.env.GITHUB_API_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const { connectDB } = await import("./db");
    await connectDB();
    await mongoose.connection.db!.dropDatabase();
    db = (await import("./db-scope")).scopedToDefaultOrganisation();
    token = (await import("./encryption")).encryptSecret("ghp_test", db.organisation);
    Object.assign(routes, {
      claim: await import("@/app/api/projects/[projectId]/tasks/claim/route"),
      runs: await import("@/app/api/projects/[projectId]/runs/route"),
      ci: await import("@/app/api/workers/[workerId]/ci/route"),
      sendBack: await import("@/app/api/projects/[projectId]/tasks/[taskId]/send-back/route"),
      status: await import("@/app/api/projects/[projectId]/tasks/[taskId]/status/route"),
      task: await import("@/app/api/projects/[projectId]/tasks/[taskId]/route"),
      agent: await import("@/app/api/agents/[agentId]/route"),
      agents: await import("@/app/api/agents/route"),
    });
    const { createSession } = await import("./session");
    const password = await bcrypt.hash("not used here", 4);
    for (const [username, role] of [["anna", "admin"], ["bob", "member"]]) {
      const person = await db.User.create({ username, password, fullName: username, email: "", role } as never);
      if (username === "bob") bob = person._id as Types.ObjectId;
      else {
        owner = person._id as Types.ObjectId;
        const session = await createSession({ userId: person._id, organisation: db.organisation as never });
        anna = { cookie: `__Host-bp_session=${session.token}`, "sec-fetch-site": "same-origin" };
      }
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
      { key: "ci-step", kind: "step", name: "Step", prompt: "make the change", capability: "edit", deterministic: false, provider: "claude" },
      { key: "push", kind: "step", name: "Push", capability: "read-only", deterministic: true, provider: "claude" },
    ] as never);
  }, 60_000);

  afterAll(async () => {
    server?.close();
    delete process.env.GITHUB_API_BASE_URL;
    await mongoose.connection.db?.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    Object.assign(github, {
      pull: { number: 12, title: "Store the invoices", state: "open", html_url: PR, merged_at: null, head: { ref: "BP-1/worker", sha: HEAD, repo: { full_name: "acme/app" } }, base: { ref: "main" }, updated_at: new Date().toISOString() },
      runs: { [HEAD]: [job(1, "lint", "success"), job(2, "test", "failure")] },
      statuses: {},
      workflows: {},
      pulls: [],
      required: [],
      total: undefined,
      refuses: 0,
      baseRefuses: 0,
      actionsRefuse: 0,
      partRefuses: null,
      asked: [],
    });
    await board();
  });

  async function board(project: Record<string, unknown> = {}, task: Record<string, unknown> = {}) {
    const made = await db.Agent.create({
      name: "Follows", scope: "user", owner, followUp: true,
      composition: { analysis: [], implementation: [{ key: "ci-step" }], verification: [], delivery: [{ key: "push" }] },
    } as never);
    agent = made._id as Types.ObjectId;
    const row = await db.Project.create({
      key: `C${++boards}`, name: "Board", owner, createdBy: owner, repositoryUrl: REPO, githubToken: token, columns: COLUMNS,
      categories: [{ name: "feature", color: "#111111" }], worker: { enabled: true, policy: { baseBranch: "main" } }, taskCounter: 1, ...project,
    } as never);
    projectId = String(row._id);
    const stored = await db.Task.create({
      project: row._id, taskNumber: 1, title: "Store the invoices", description: "", status: "todo", category: "feature", createdBy: owner,
      assignee: owner, assignedBy: owner, agent, ...task,
    } as never);
    taskId = String(stored._id);
  }

  async function call(handler: Handler, headers: Record<string, string>, body: unknown, expected: number, method = "POST") {
    const answer = await handler(
      new Request("https://board.example/api", { method, headers: { "content-type": "application/json", ...headers }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) }),
      { params: Promise.resolve({ projectId, taskId, agentId: String(agent), workerId: headers["x-worker-id"] ?? "" }) }
    );
    const text = await answer.text();
    expect(answer.status, text).toBe(expected);
    return text ? JSON.parse(text) : null;
  }
  const claim = async (machine = worker, capabilities = KNOWS) => {
    const runId = randomUUID();
    const claimed = await call(routes.claim.POST, { ...machine, "x-cp-capabilities": capabilities }, { runId }, 200).catch(() => null);
    return claimed && { ...claimed, runId };
  };
  const ends = async (runId: string, outcome: string, over: Record<string, unknown> = {}, machine = worker) => {
    const now = new Date().toISOString();
    await call(routes.runs.POST, machine, { taskId, taskKey: `C${boards}-1`, runId, outcome, detail: "", startedAt: now, finishedAt: now, sentAt: now, ...over }, 201);
    await call(routes.status.PATCH, machine, { status: "in_review" }, 200, "PATCH");
  };
  const delivers = async (machine = worker, delivered: Record<string, unknown> = {}): Promise<string> => {
    const { runId } = await claim(machine);
    await ends(runId, "delivered", { pullRequests: [{ url: PR, commit: (github.pull.head as { sha: string }).sha, ...delivered }], prUrl: PR }, machine);
    return runId;
  };
  const ask = (runId: string, over: Record<string, unknown> = {}, machine = worker): Promise<Answer> =>
    call(routes.ci.POST, machine, { taskId, runId, pullRequest: PR, head: HEAD, ...over }, 200);
  const start = (runId: string, over: Record<string, unknown> = {}, machine = worker) => ask(runId, { start: ["job:2"], ...over }, machine);
  const move = (status: string) => call(routes.status.PATCH, anna, { status }, 200, "PATCH");
  const shown = (): Promise<ApiTask> => call(routes.task.GET, anna, null, 200, "GET");
  const stored = async () => (await db.Task.findById(taskId).select("+sentBack").lean())!;

  it("names what failed by the board's own rule, and starts a round the next run corrects the same pull request in", async () => {
    const runId = await delivers();
    expect(await ask(runId)).toEqual({
      state: "red", base: "main", round: 1, of: 2,
      failed: [{ name: "test", url: `${REPO}/actions/runs/7/job/2`, job: 2, blocks: true, cancelled: false, onBase: false }],
    });
    expect((await stored()).status).toBe("in_review");

    expect(await start(runId)).toEqual({ state: "started", round: 1, of: 2 });
    expect(await stored()).toMatchObject({
      status: "todo", execution: { attempts: 0 },
      sentBack: [{ reason: "ci", remarks: "", pullRequest: PR, afterRun: runId, round: { number: 1, head: HEAD, failed: [{ name: "test", job: 2 }] } }],
    });
    expect((await shown()).sendBack).toMatchObject({
      canSend: false, pullRequest: { url: PR },
      sent: { remarks: "", round: { number: 1, of: 2, failed: [{ name: "test", url: `${REPO}/actions/runs/7/job/2` }] }, handover: { willRun: true } },
    });
    const row = await db.ActivityLog.findOne({ task: taskId, action: "sent_back" }).populate("user", "fullName").lean();
    expect(row).toMatchObject({ field: "ci", oldValue: "1 of 2", newValue: "test", user: { fullName: "laptop" } });

    expect(await claim()).toMatchObject({
      sentBack: { pullRequest: PR, round: { number: 1, head: HEAD, failed: [{ name: "test", job: 2 }] } },
      lastQuestion: { sentBack: true, comments: [] },
      agent: { followUp: true },
    });
  });

  it("tells an open board of the result GitHub gave and of the round, and of nothing that stayed as it was", async () => {
    const version = async () => (await db.Project.findById(projectId).select("+boardVersion").lean())!.boardVersion ?? 0;
    const link = { number: 12, url: PR, title: "Store the invoices", state: "open", provider: "github", ci: "running", updatedAt: new Date(0) };
    const runId = await delivers();

    const before = await version();
    await ask(runId);
    expect(await version()).toBe(before);
    await db.Task.updateOne({ _id: taskId }, { $set: { linkedPRs: [link] } });
    await ask(runId);
    expect((await stored()).linkedPRs).toMatchObject([{ ci: "failure" }]);
    expect(await version()).toBe(before + 1);
    await ask(runId);
    expect(await version()).toBe(before + 1);
    await start(runId);
    expect(await version()).toBe(before + 2);
  });

  it("is handed only to a worker that knows such a round", async () => {
    const runId = await delivers();
    await start(runId);
    expect(await claim(worker, BEFORE)).toBeNull();
    expect((await stored()).status).toBe("todo");
    await db.Worker.updateMany({}, { $set: { capabilities: BEFORE.split(",") } });
    expect((await shown()).sendBack!.sent).toMatchObject({ machineNeedsUpdate: true });
    await db.Worker.updateMany({}, { $set: { capabilities: KNOWS.split(",") } });
    expect(await claim()).toMatchObject({ sentBack: { round: { number: 1 } } });
  });

  it("starts one round for one commit, whoever asks and however often", async () => {
    const runId = await delivers();
    const answers = await Promise.all([start(runId), start(runId), start(runId)]);
    expect(answers.filter(({ state }) => state === "started")).toHaveLength(1);
    expect((await stored()).sentBack).toHaveLength(1);

    await move("in_review");
    expect(await ask(runId)).toEqual({ state: "over", why: "told" });
    expect(await ask(runId, {}, other)).toEqual({ state: "over", why: "superseded" });
  });

  it("goes two rounds on one pull request and no third, until a person sends the work back", async () => {
    let runId = "";
    const heads = [HEAD, NEXT, "c".repeat(40), "d".repeat(40)];
    const pushed = (head: string) => {
      (github.pull.head as { sha: string }).sha = head;
      github.runs[head] = [job(2, "test", "failure")];
    };
    for (const [index, head] of heads.slice(0, 2).entries()) {
      pushed(head);
      runId = await delivers();
      expect(await start(runId, { head })).toMatchObject({ state: "started", round: index + 1 });
    }
    pushed(heads[2]);
    runId = await delivers();
    expect(await ask(runId, { head: heads[2] })).toMatchObject({ state: "red", round: 3, of: 2 });
    expect(await start(runId, { head: heads[2] })).toEqual({ state: "over", why: "told" });
    expect((await stored()).status).toBe("in_review");

    await call(routes.sendBack.POST, anna, { pullRequest: PR, remarks: "Skip that test" }, 200);
    pushed(heads[3]);
    runId = await delivers();
    expect(await start(runId, { head: heads[3] })).toMatchObject({ state: "started", round: 1 });
  });

  it("tells the next run what people asked for before the delivery that CI sent back, and not before one a person did", async () => {
    await delivers();
    await call(routes.sendBack.POST, anna, { pullRequest: PR, remarks: "Round to two decimals" }, 200);
    const corrected = await delivers();
    await start(corrected);
    const claimed = await claim();
    expect(claimed.answeredBefore).toMatchObject([{ sentBack: true, comments: [{ body: "Round to two decimals" }] }]);
    await ends(claimed.runId, "delivered", { pullRequests: [{ url: PR }] });

    await call(routes.sendBack.POST, anna, { pullRequest: PR, remarks: "Round to three" }, 200);
    expect(await claim()).toMatchObject({ answeredBefore: [], lastQuestion: { comments: [{ body: "Round to three" }] } });
  });

  it("judges by the checks the base branch requires", async () => {
    github.required = ["lint"];
    const runId = await delivers();
    expect(await ask(runId)).toEqual({ state: "green" });
    github.runs[HEAD] = [job(1, "lint", "failure"), job(2, "test", "failure")];
    expect((await ask(runId)).failed!.map(({ name, blocks }) => [name, blocks])).toEqual([["lint", true], ["test", false]]);
    github.runs[HEAD] = [job(2, "test", "failure")];
    expect(await ask(runId)).toEqual({ state: "wait" });
    expect(await start(runId)).toEqual({ state: "wait" });
  });

  it("says which of the failed checks fail on the base branch too, a cancelled one there left out", async () => {
    github.runs[HEAD] = [job(2, "test", "failure"), job(3, "slow", "failure"), job(4, "docs", "failure")];
    github.statuses[HEAD] = [{ context: "ci/external", state: "failure" }];
    github.runs.main = [job(20, "test", "failure"), job(30, "slow", "cancelled"), job(40, "docs", "success")];
    github.statuses.main = [{ context: "ci/external", state: "error" }];
    const runId = await delivers();
    expect((await ask(runId)).failed!.map(({ name, job, onBase }) => [name, job, onBase])).toEqual([["test", 2, true], ["slow", 3, false], ["docs", 4, false], ["ci/external", null, true]]);
  });

  it("waits until the base branch can be judged, and not where GitHub refuses it for good", async () => {
    const runId = await delivers();
    github.runs.main = [job(20, "test", null)];
    expect(await ask(runId)).toEqual({ state: "wait" });
    github.runs.main = [job(20, "test", "failure"), job(21, "slow", null)];
    expect((await ask(runId)).failed).toMatchObject([{ name: "test", onBase: true }]);
    github.runs.main = [job(20, "test", "failure"), { ...job(22, "test", null), app: { id: 2 } }];
    expect((await ask(runId)).failed).toMatchObject([{ name: "test", onBase: true }]);
    github.runs.main = [job(20, "test", "success"), job(21, "slow", null)];
    expect((await ask(runId)).failed).toMatchObject([{ name: "test", onBase: false }]);

    github.baseRefuses = 500;
    expect(await ask(runId)).toEqual({ state: "wait" });
    github.baseRefuses = 404;
    expect((await ask(runId)).failed).toMatchObject([{ name: "test", onBase: false }]);
  });

  it("does not wait for the base over a check that does not count", async () => {
    github.required = ["test"];
    github.runs[HEAD] = [job(2, "test", "failure"), job(4, "docs", "failure")];
    github.runs.main = [job(20, "test", "success"), job(21, "docs", null)];
    expect(await ask(await delivers())).toMatchObject({ state: "red" });
  });

  it("names five of the failed checks in History", async () => {
    github.runs[HEAD] = ["a", "b", "c", "d", "e", "f", "g"].map((name, index) => job(index + 2, name, "failure"));
    await start(await delivers(), { start: [2, 3, 4, 5, 6, 7, 8].map((id) => `job:${id}`) });
    expect(await db.ActivityLog.findOne({ task: taskId, action: "sent_back" }).lean()).toMatchObject({ newValue: "a, b, c, d, e and 2 more" });
  });

  it("takes for the reason a failed job the required one only waited for", async () => {
    github.required = ["CI passed"];
    github.runs[HEAD] = [job(2, "test", "failure"), job(3, "slow", "cancelled"), job(4, "CI passed", "failure")];
    const runId = await delivers();
    expect((await ask(runId)).failed!.map(({ name, blocks, cancelled }) => [name, blocks, cancelled])).toEqual([["test", false, false], ["slow", false, true], ["CI passed", true, false]]);
    await start(runId);
    expect((await stored()).sentBack![0].round!.failed.map(({ name, job: id }) => [name, id])).toEqual([["test", 2]]);
  });

  it("starts nothing for a check that is not failing any more", async () => {
    const runId = await delivers();
    await ask(runId);
    github.runs[HEAD] = [job(2, "test", null)];
    expect(await start(runId)).toEqual({ state: "wait" });
    github.runs[HEAD] = [job(2, "test", "success")];
    expect(await start(runId)).toEqual({ state: "green" });
    expect((await stored()).status).toBe("in_review");
  });

  it.each([
    ["merged", { merged_at: "2027-01-02T10:00:00Z", state: "closed" }, "merged"],
    ["closed", { state: "closed" }, "closed"],
    ["pushed to by somebody else", { head: { ref: "BP-1/worker", sha: NEXT } }, "another-head"],
  ])("ends where the pull request was %s", async (_, pull, why) => {
    const runId = await delivers();
    Object.assign(github.pull, pull);
    expect(await ask(runId)).toEqual({ state: "over", why });
    expect(await start(runId)).toEqual({ state: "over", why });
    expect((await stored()).sentBack ?? []).toHaveLength(0);
  });

  it.each<[string, () => Promise<unknown>, string]>([
    ["moved by a person", () => move("todo"), "superseded"],
    ["done", () => move("done"), "superseded"],
    ["archived", async () => db.Task.updateOne({ _id: taskId }, { $set: { archivedAt: new Date() } }), "superseded"],
    ["somebody else's", async () => db.Task.updateOne({ _id: taskId }, { $set: { assignee: bob } }), "superseded"],
    ["with a run that has it still", async () => db.Task.updateOne({ _id: taskId }, { $set: { "execution.runId": "run-now" } }), "superseded"],
    ["one a later run had", async () => db.Task.updateOne({ _id: taskId }, { $set: { "execution.lastRunId": "run-later" } }), "superseded"],
    ["waiting for an answer", async () => mongoose.connection.db!.collection("tasks").updateOne({ _id: new Types.ObjectId(taskId) }, { $set: { question: { state: "open" } } }), "superseded"],
    ["named no agent any more", async () => db.Task.updateOne({ _id: taskId }, { $set: { agent: null } }), "switched-off"],
    ["of an agent switched off since", () => call(routes.agent.PUT, anna, { followUp: false }, 200, "PUT"), "switched-off"],
  ])("ends where the task is %s", async (_, changed, why) => {
    const runId = await delivers();
    await changed();
    github.asked = [];
    expect(await start(runId)).toEqual({ state: "over", why });
    expect(github.asked).toEqual([]);
  });

  it("follows nothing in another repository, though that number is open in the board's own", async () => {
    const url = "https://github.com/someone/app/pull/12";
    const runId = await delivers(worker, { url });
    expect(await ask(runId, { pullRequest: url })).toEqual({ state: "over", why: "unsupported" });
  });

  it("follows only the pull request and the commit its own first record of the run names", async () => {
    const { runId } = await claim();
    const records = (commit: string, machine = worker) => ends(runId, "delivered", { pullRequests: [{ url: PR, commit }] }, machine).catch(() => {});
    await records(NEXT, other);
    await records(HEAD);
    await records(NEXT);
    expect(await db.AgentRun.countDocuments({ runId })).toBe(2);
    Object.assign(github.pull, { head: { ...(github.pull.head as object), sha: NEXT } });
    github.runs[NEXT] = github.runs[HEAD];
    for (const asked of [{ head: NEXT }, { pullRequest: `${REPO}/pull/13` }, { pullRequest: `${PR}/` }]) {
      expect(await start(runId, asked)).toEqual({ state: "over", why: "superseded" });
    }
    expect((await stored()).sentBack ?? []).toHaveLength(0);
  });

  it("starts nothing for a record that names no commit", async () => {
    const runId = await delivers(worker, { commit: "" });
    expect(await start(runId)).toEqual({ state: "over", why: "superseded" });
  });

  it("counts the rounds of one pull request together, however its address is written", async () => {
    const url = "https://github.com/Acme/App/pull/12/";
    const runId = await delivers(worker, { url });
    const rounds = [1, 2].map((number) => ({ _id: new Types.ObjectId(), reason: "ci", remarks: "", by: null, at: new Date(), pullRequest: PR, round: { number, head: NEXT, failed: [] } }));
    await mongoose.connection.db!.collection("tasks").updateOne({ _id: new Types.ObjectId(taskId) }, { $set: { sentBack: rounds } });
    expect(await ask(runId, { pullRequest: url })).toMatchObject({ state: "red", round: 3 });
  });

  it("goes by the jobs of the pull request's own branch, and by other checks while it alone has the commit", async () => {
    const runId = await delivers();
    const beside = { id: 8, check_suite_id: 80, event: "pull_request", status: "completed", head_branch: "BP-1/worker", head_repository: { full_name: "someone/app" } };
    github.workflows[HEAD] = [beside];
    github.runs[HEAD] = [job(2, "test", "failure", { check_suite: { id: 80 } }), job(1, "lint", "success")];
    expect(await ask(runId)).toEqual({ state: "green" });
    expect(await start(runId)).toEqual({ state: "green" });

    github.workflows[HEAD] = [{ ...beside, status: "queued" }];
    github.runs[HEAD] = [job(2, "test", "failure"), job(3, "slow", null, { check_suite: { id: 80 } })];
    github.runs.main = [job(20, "test", "failure", { check_suite: { id: 80 } })];
    github.workflows.main = [beside];
    github.statuses[HEAD] = [{ context: "ci/external", state: "pending" }];
    github.pulls = [{ number: 13, head: { sha: HEAD } }];
    expect((await ask(runId)).failed).toMatchObject([{ name: "test", onBase: false }]);
    (github.runs[HEAD] as unknown[]).push(job(4, "docs", "failure", { check_suite: { id: 80 } }));
    expect((await ask(runId)).failed).toMatchObject([{ name: "test", onBase: false }]);
    github.pulls = [];
    expect(await ask(runId)).toEqual({ state: "wait" });
  });

  const again = (suite: number, over: Record<string, unknown> = {}) =>
    ({ id: suite, workflow_id: 5, check_suite_id: suite, event: "pull_request", status: "completed", head_branch: "BP-1/worker", head_repository: { full_name: "acme/app" }, ...over });

  it("is red while a required job that failed was only skipped since, and green once it passed", async () => {
    const runId = await delivers();
    github.required = ["gate"];
    github.runs[HEAD] = [job(2, "gate", "failure"), job(3, "gate", "skipped", { check_suite: { id: 90 } })];
    github.workflows[HEAD] = [again(90)];
    expect(await ask(runId)).toMatchObject({ state: "red", failed: [{ name: "gate", job: 2, blocks: true }] });

    github.runs[HEAD].push(job(4, "gate", "success", { check_suite: { id: 95 } }));
    github.workflows[HEAD].push(again(95));
    expect(await ask(runId)).toEqual({ state: "green" });
  });

  it("goes by the newest run of a workflow on the base branch too", async () => {
    const runId = await delivers();
    const nightly = { event: "push", head_branch: "main" };
    github.runs[HEAD] = [job(2, "test", "failure")];
    github.runs.main = [job(20, "test", "failure")];
    expect((await ask(runId)).failed).toMatchObject([{ name: "test", onBase: true }]);

    github.runs.main.push(job(21, "test", "success", { check_suite: { id: 90 } }));
    github.workflows.main = [again(90, nightly)];
    expect((await ask(runId)).failed).toMatchObject([{ name: "test", onBase: false }]);

    github.workflows.main = [again(90, { ...nightly, workflow_id: 6 })];
    expect((await ask(runId)).failed).toMatchObject([{ name: "test", onBase: true }]);
  });

  it("ends where the board's token may not read workflow runs, unless nothing failed", async () => {
    const runId = await delivers();
    github.actionsRefuse = 403;
    expect(await start(runId)).toEqual({ state: "over", why: "no-access" });
    expect((await stored()).sentBack ?? []).toHaveLength(0);
    github.runs[HEAD] = [];
    expect(await ask(runId)).toEqual({ state: "wait" });
    github.runs[HEAD] = [job(2, "test", "success")];
    expect(await ask(runId)).toEqual({ state: "green" });
    github.runs[HEAD] = [job(2, "test", "failure")];
    github.actionsRefuse = 500;
    expect(await ask(runId)).toEqual({ state: "wait" });
  });

  it("ends where the board's token may not read checks or posted statuses, and waits where GitHub only fails", async () => {
    const runId = await delivers();
    for (const part of ["check-runs", "status"]) {
      github.partRefuses = [part, 403];
      expect(await ask(runId)).toEqual({ state: "over", why: "no-access" });
      github.partRefuses = [part, 502];
      expect(await ask(runId)).toEqual({ state: "wait" });
    }
  });

  it("does not wait for a deploy that a person has to approve, on the pull request or on the base branch", async () => {
    const runId = await delivers();
    const deploy = { id: 8, check_suite_id: 80, status: "waiting", head_repository: { full_name: "acme/app" } };
    const gate = job(9, "deploy", null, { status: "waiting", check_suite: { id: 80 } });
    github.workflows = { [HEAD]: [{ ...deploy, event: "pull_request", head_branch: "BP-1/worker" }], main: [{ ...deploy, event: "push", head_branch: "main" }] };
    github.runs[HEAD].push(gate);
    github.runs.main = [gate];
    expect(await ask(runId)).toMatchObject({ state: "red", failed: [{ name: "test", onBase: false }] });
  });

  it("does not take a commit for passed while it has more checks than were read", async () => {
    github.runs[HEAD] = Array.from({ length: 100 }, (_, index) => job(index + 1, `test ${index}`, "success"));
    const runId = await delivers();
    expect(await ask(runId)).toEqual({ state: "green" });
    github.total = 1000;
    expect(await ask(runId)).toEqual({ state: "wait" });
  });

  it("counts the rounds of each pull request apart", async () => {
    const runId = await delivers();
    const before = { _id: new Types.ObjectId(), reason: "ci", remarks: "", by: null, at: new Date(), pullRequest: `${REPO}/pull/9` };
    const rounds = [1, 2].map((number) => ({ ...before, _id: new Types.ObjectId(), round: { number, head: NEXT, failed: [] } }));
    await mongoose.connection.db!.collection("tasks").updateOne({ _id: new Types.ObjectId(taskId) }, { $set: { sentBack: rounds } });
    expect(await ask(runId)).toMatchObject({ state: "red", round: 1 });
  });

  it("starts nothing for a check that passed beside the failed one", async () => {
    const runId = await delivers();
    expect(await start(runId, { start: ["job:1"] })).toEqual({ state: "wait" });
    expect((await stored()).sentBack ?? []).toHaveLength(0);
  });

  it("answers no machine that was switched off", async () => {
    const runId = await delivers();
    const id = { _id: new Types.ObjectId(worker["x-worker-id"]) };
    await db.Worker.updateOne(id, { $set: { enabled: false } });
    try {
      await call(routes.ci.POST, worker, { taskId, runId, pullRequest: PR, head: HEAD }, 403);
    } finally {
      await db.Worker.updateOne(id, { $set: { enabled: true } });
    }
  });

  it("ends where the machine's owner no longer reaches the board", async () => {
    const runId = await delivers();
    await db.User.updateOne({ _id: owner }, { $set: { role: "member" } });
    try {
      expect(await start(runId)).toEqual({ state: "over", why: "superseded" });
    } finally {
      await db.User.updateOne({ _id: owner }, { $set: { role: "admin" } });
    }
  });

  it.each([
    ["no token", { githubToken: null }],
    ["GitLab", { repositoryUrl: "https://gitlab.com/acme/app" }],
    ["several repositories", { repositories: [{ url: REPO, name: "app" }, { url: "https://github.com/acme/web", name: "web" }] }],
  ])("has no rounds on a board with %s", async (_, project) => {
    const runId = await delivers();
    await db.Project.updateOne({ _id: projectId }, { $set: project });
    expect(await ask(runId)).toEqual({ state: "over", why: "unsupported" });
  });

  it("waits while workers are switched off for the board, and while GitHub fails or limits the token", async () => {
    const runId = await delivers();
    await db.Project.updateOne({ _id: projectId }, { $set: { "worker.enabled": false } });
    expect(await start(runId)).toEqual({ state: "wait" });
    await db.Project.updateOne({ _id: projectId }, { $set: { "worker.enabled": true } });
    for (const status of [500, 429]) {
      github.refuses = status;
      expect(await start(runId)).toEqual({ state: "wait" });
    }
    for (const status of [401, 403, 404]) {
      github.refuses = status;
      expect(await start(runId)).toEqual({ state: "over", why: "no-access" });
    }
    github.refuses = 0;
    expect(await start(runId)).toMatchObject({ state: "started" });
  });

  it("is off for an agent nobody switched it on for, and takes only a plain true or false", async () => {
    await db.Agent.updateOne({ _id: agent }, { $unset: { followUp: "" } });
    const { runId, agent: told } = await claim();
    expect(told.followUp).toBe(false);
    await ends(runId, "delivered", { pullRequests: [{ url: PR, commit: HEAD }] });
    expect(await ask(runId)).toEqual({ state: "over", why: "switched-off" });
    const made = { name: "New", composition: { analysis: [], implementation: [{ key: "ci-step" }], verification: [], delivery: [{ key: "push" }] } };
    expect(await call(routes.agents.POST, anna, made, 201)).toMatchObject({ followUp: false });
    expect(await call(routes.agents.POST, anna, { ...made, followUp: true }, 201)).toMatchObject({ followUp: true });
    await call(routes.agents.POST, anna, { ...made, followUp: "yes" }, 400);
    expect((await db.Agent.create({ ...made, scope: "user", owner } as never)).followUp).toBe(false);
    const agents = await call(routes.agents.GET, anna, null, 200, "GET");
    expect(agents.find(({ _id }: { _id: string }) => _id === String(agent)).followUp).toBe(false);
    await call(routes.agent.PUT, anna, { followUp: "yes" }, 400, "PUT");
    expect(await call(routes.agent.PUT, anna, { followUp: true }, 200, "PUT")).toMatchObject({ followUp: true });
    expect(await call(routes.agent.PUT, anna, { name: "Renamed" }, 200, "PUT")).toMatchObject({ followUp: true });
  });

  it.each([
    ["no task", { taskId: "x" }],
    ["no run", { runId: " " }],
    ["no pull request", { pullRequest: "" }],
    ["no commit", { head: "main" }],
    ["nothing to start", { start: [] }],
    ["something else to start", { start: [2] }],
  ])("refuses a question with %s", async (_, over) => {
    await call(routes.ci.POST, worker, { taskId, runId: "r", pullRequest: PR, head: HEAD, ...over }, 400);
  });
});
