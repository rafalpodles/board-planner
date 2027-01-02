import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import mongoose, { Types } from "mongoose";
import { missingItems } from "./move-refusal";
import type { ActivityAction, ApiTask, IColumnRule, ILinkedPR, RuleConflict } from "@/types";

// Real routes, credentials and database; only GitHub is played. The unit job has no mongod:
// MONGODB_INTEGRATION_URI=mongodb://127.0.0.1:27017/db_integration npx vitest run src/lib/column-rules.integration.test.ts
const uri = process.env.MONGODB_INTEGRATION_URI?.replace(/\/([^/?]*)(\?|$)/, "/column_rules_integration$2");
if (uri) {
  process.env.MONGODB_URI = uri;
  process.env.ENCRYPTION_KEY = "ab".repeat(32);
}

interface Pull {
  number: number;
  title?: string;
  state?: "open" | "closed";
  merged?: boolean;
  mergedAt?: Date;
  base?: string;
  check?: "success" | "failure" | "running" | "none";
  /** In place of `check`: each run as [suite, check, conclusion], null while it is going */
  runs?: [number, string, string | null][];
  /** What follows `sha7` in its latest commit, and when GitHub says it last changed */
  push?: string;
  at?: string;
}

const github = vi.hoisted(() => ({
  pulls: new Map<number, unknown>(),
  calls: [] as string[],
  answer: "ok" as "ok" | "down" | "hangs" | 401 | 503,
  reading: null as null | (() => Promise<void>),
  /** Added to every suite, since what GitHub said of one is remembered between tests */
  suites: 0,
  /** How long each request takes, in milliseconds */
  takes: 0,
  /** What each repository address answers as today */
  repositories: { "acme/app": "acme/app" } as Record<string, string>,
  ci: 200,
  /** The commit of merge request !9 on GitLab, or how GitLab does not say it */
  mergeRequest: 404 as string | number,
  /** The workflow of each suite, or how GitHub does not say it */
  workflows: {} as Record<number, number> | number | "hangs",
  /** The checks each base branch requires, or the status GitHub refuses to say it with */
  required: [] as string[] | number,
}));

vi.mock("@/lib/safe-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/safe-fetch")>()),
  safeFetch: async (url: string, init?: RequestInit) => {
    const { pathname } = new URL(url);
    github.calls.push(pathname);
    if (github.answer === "down") throw new Error("connect ECONNREFUSED");
    if (github.answer === "hangs") return new Promise(() => {});
    if (typeof github.answer === "number") return new Response("{}", { status: github.answer });
    await github.reading?.();
    if (github.takes > 0) await new Promise((resolve) => setTimeout(resolve, github.takes));
    if (pathname.startsWith("/api/v4/")) {
      if (github.mergeRequest === "hangs") return new Promise(() => {});
      if (typeof github.mergeRequest === "number") return new Response("{}", { status: github.mergeRequest });
      const mr = { iid: 9, title: "A change", web_url: "https://gitlab.com/acme/lib/-/merge_requests/9", sha: github.mergeRequest, source_branch: "branch", target_branch: "main", state: "opened", merged_at: null, updated_at: "2027-01-01T09:00:00Z", draft: false };
      return new Response(JSON.stringify(mr), { status: 200, headers: { "content-type": "application/json" } });
    }
    const repository = github.repositories[pathname.split("/").slice(2, 4).join("/")];
    if (!repository) return new Response("{}", { status: 404 });
    if (pathname.includes("/branches/")) {
      if (typeof github.required === "number") return new Response("{}", { status: github.required });
      const required_status_checks = github.required.map((context) => ({ context }));
      const rulesets = required_status_checks.length > 0 ? [{ type: "required_status_checks", parameters: { required_status_checks } }] : [];
      return new Response(JSON.stringify(pathname.includes("/rules/") ? rulesets : { protected: false }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (pathname.includes("/commits/") && github.ci !== 200) return new Response("{}", { status: github.ci });
    if (pathname.endsWith("/actions/runs")) {
      if (typeof github.workflows === "number") return new Response("{}", { status: github.workflows });
      if (github.workflows === "hangs") return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timed out"))));
      const workflow_runs = Object.entries(github.workflows).map(([suite, workflow_id]) => ({ check_suite_id: Number(suite) + github.suites, workflow_id, event: "pull_request" }));
      return new Response(JSON.stringify({ total_count: workflow_runs.length, workflow_runs }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const shape = (pull: Pull) => ({
      number: pull.number,
      title: pull.title ?? "A change",
      html_url: `https://github.com/${repository}/pull/${pull.number}`,
      state: pull.merged ? "closed" : (pull.state ?? "open"),
      merged_at: pull.merged ? (pull.mergedAt?.toISOString() ?? "2027-01-01T10:00:00Z") : null,
      draft: false,
      updated_at: pull.at ?? "2027-01-01T10:00:00Z",
      created_at: "2027-01-01T09:00:00Z",
      head: { ref: "branch", sha: `sha${pull.number}${pull.push ?? ""}` },
      base: { ref: pull.base ?? "main" },
      user: { login: "maya" },
    });
    const pulls = [...github.pulls.values()] as Pull[];
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    const one = /\/pulls\/(\d+)$/.exec(pathname);
    if (one) return github.pulls.has(Number(one[1])) ? json(shape(github.pulls.get(Number(one[1])) as Pull)) : new Response("{}", { status: 404 });
    if (pathname.endsWith("/pulls")) return json(url.includes("state=open") ? pulls.filter((p) => !p.merged && p.state !== "closed").map(shape) : pulls.filter((p) => p.merged || p.state === "closed").map(shape));
    const sha = /\/commits\/sha(\d+)\w*\//.exec(pathname);
    const check = sha ? ((github.pulls.get(Number(sha[1])) as Pull).check ?? "success") : "none";
    if (pathname.endsWith("/check-runs")) {
      const runs = sha && (github.pulls.get(Number(sha[1])) as Pull).runs;
      if (runs) {
        const check_runs = runs.map(([suite, name, conclusion], id) => ({
          id, name, conclusion, status: conclusion ? "completed" : "in_progress", check_suite: { id: suite + github.suites }, app: { id: 15368, slug: "github-actions" },
        }));
        return json({ total_count: check_runs.length, check_runs });
      }
      const run = { id: 1, name: "ci", status: check === "running" ? "in_progress" : "completed", conclusion: check === "running" ? null : check, completed_at: "2027-01-01T10:00:00Z" };
      return json(check === "none" ? { total_count: 0, check_runs: [] } : { total_count: 1, check_runs: [run] });
    }
    return json({ state: "pending", statuses: [], total_count: 0 });
  },
}));
vi.mock("@/lib/webhooks", () => ({ dispatchWebhooks: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ dispatchNotifications: vi.fn() }));

const REPO = "https://github.com/acme/app";
const COLUMNS = [
  ["todo", "To Do", "approved"],
  ["doing", "Doing", "active"],
  ["in_review", "In Review", "review"],
  ["ready_to_test", "Ready To Test", "review"],
  ["done", "Done", "done"],
  ["dropped", "Dropped", "done"],
].map(([id, label, role], order) => ({ id, label, role, order, color: "#123456", triggersPmReview: false }));
const MERGED: IColumnRule = { column: "done", rule: "merged", categories: ["feature"] };
const CI: IColumnRule = { column: "done", rule: "ci", categories: ["feature"] };
const CHECKLIST: IColumnRule = { column: "done", rule: "checklist", categories: ["feature"] };

const ADMIN = "the admin";

type Who = "admin" | "member" | "owner" | "adminToken" | "memberToken" | "worker";
type Answer = { status: number; body: ApiTask & { error?: string; reason?: string; ruleConflict?: RuleConflict; notImported?: { id: string; what: string }[] } };
type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

describe.skipIf(!uri)("a done column's rules, through the real routes on a real mongod (BP-1253)", () => {
  const headers = {} as Record<Who, Record<string, string>>;
  let db: import("./db-scope").ScopedDb;
  let projectId: string;
  let workerId: string;
  let adminId: string;
  let number = 0;
  const routes = {} as Record<"status" | "task" | "tasks" | "project" | "columns" | "category" | "import" | "preview" | "question" | "answer" | "runs", Record<string, Handler>>;

  beforeAll(async () => {
    const { connectDB } = await import("./db");
    await connectDB();
    await mongoose.connection.db!.dropDatabase();
    db = (await import("./db-scope")).scopedToDefaultOrganisation();
    Object.assign(routes, {
      status: await import("@/app/api/projects/[projectId]/tasks/[taskId]/status/route"),
      task: await import("@/app/api/projects/[projectId]/tasks/[taskId]/route"),
      tasks: await import("@/app/api/projects/[projectId]/tasks/route"),
      project: await import("@/app/api/projects/[projectId]/route"),
      columns: await import("@/app/api/projects/[projectId]/columns/route"),
      category: await import("@/app/api/projects/[projectId]/categories/route"),
      import: await import("@/app/api/projects/[projectId]/import/route"),
      preview: await import("@/app/api/projects/[projectId]/column-rules/preview/route"),
      question: await import("@/app/api/workers/[workerId]/questions/route"),
      answer: await import("@/app/api/projects/[projectId]/tasks/[taskId]/answer/route"),
      runs: await import("@/app/api/projects/[projectId]/runs/route"),
    });

    const { createSession } = await import("./session");
    const password = await bcrypt.hash("not used here", 4);
    for (const [who, role] of [["admin", "admin"], ["member", "member"], ["owner", "member"]] as const) {
      const user = await db.User.create({ username: who, password, fullName: who, email: "", role });
      if (who === "admin") adminId = String(user._id);
      const { token } = await createSession({ userId: user._id, organisation: db.organisation as never });
      headers[who] = { cookie: `__Host-bp_session=${token}`, "sec-fetch-site": "same-origin" };
      const secret = `cp_${who.padEnd(8, "0")}${"x".repeat(20)}`;
      await db.ApiToken.create({ user: user._id, name: who, prefix: secret.slice(0, 11), tokenHash: await bcrypt.hash(secret, 4) });
      if (who !== "owner") headers[`${who}Token`] = { authorization: `Bearer ${secret}` };
    }
    const machine = await db.User.create({ username: "machine-1", password, fullName: "Machine", email: "", role: "member", kind: "machine" });
    const worker = await db.Worker.create({
      name: "laptop", protocolVersion: 1, credentialHash: await bcrypt.hash("secret", 4), owner: new Types.ObjectId(adminId), identity: machine._id,
      repos: [{ remote: REPO, path: "/x" }], lastSeenAt: new Date(),
    });
    workerId = String(worker._id);
    headers.worker = { authorization: "Bearer secret", "x-worker-id": workerId };
  }, 60_000);

  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase();
    await mongoose.disconnect();
  });

  async function board(rules: IColumnRule[] | undefined, over: object = {}) {
    const { encryptSecret } = await import("./encryption");
    const project = await db.Project.create({
      key: `B${String(++number).padStart(3, "0")}`, name: "Board", owner: adminId, createdBy: adminId, repositoryUrl: REPO, columns: COLUMNS,
      githubToken: encryptSecret("ghp_x", db.organisation), categories: [{ name: "feature", color: "#111111" }, { name: "docs", color: "#222222" }],
      worker: { enabled: true, policy: { baseBranch: "main" } }, taskCounter: 0, columnRules: rules, ...over,
    } as never);
    projectId = String(project._id);
    const [member, owner] = await Promise.all(["member", "owner"].map((username) => db.User.findOne({ username })));
    await db.Grant.create({ subject: member!._id, relation: "member", object: project._id });
    await db.Grant.create({ subject: owner!._id, relation: "owner", object: project._id });
  }

  beforeEach(async () => {
    github.pulls.clear();
    github.calls.length = 0;
    github.answer = "ok";
    github.reading = null;
    github.takes = 0;
    github.suites += 1_000;
    github.repositories = { "acme/app": "acme/app" };
    github.ci = 200;
    github.required = [];
    github.workflows = {};
    github.mergeRequest = 404;
    await board([MERGED, CI]);
  });

  const link = (over: Partial<ILinkedPR> = {}) => ({
    provider: "github", number: 7, title: "A change", url: `${REPO}/pull/7`, state: "merged", baseBranch: "main", headSha: "sha7", draft: false,
    ci: "success", ciPassed: true, updatedAt: new Date("2027-01-01T10:00:00Z"), ...over,
  });

  async function task(over: Record<string, unknown> = {}) {
    const { taskCounter } = (await db.Project.findOneAndUpdate({ _id: projectId }, { $inc: { taskCounter: 1 } }, { returnDocument: "after" }))!;
    const made = await db.Task.create({ project: new Types.ObjectId(projectId), taskNumber: taskCounter, title: "A task", description: "", status: "in_review", category: "feature", createdBy: new Types.ObjectId(adminId), ...over } as never);
    return String(made._id);
  }
  const stored = async (id: string) => (await db.Task.findById(id, "+hold").lean())!;
  const rows = async (id: string, action: ActivityAction = "rule_refused") => db.ActivityLog.find({ task: id, action }).sort({ createdAt: 1 }).lean();

  async function call(handler: Handler, who: Who, body: unknown, params: Record<string, string> = {}): Promise<Answer> {
    const answer = await handler(
      new Request("https://board.example/api", { method: "POST", headers: { "content-type": "application/json", ...headers[who] }, body: JSON.stringify(body) }),
      { params: Promise.resolve({ projectId, ...params }) }
    );
    return { status: answer.status, body: await answer.json() };
  }
  const move = (id: string, who: Who, body: object = {}) => call(routes.status.PATCH, who, { status: "done", ...body }, { taskId: id });
  const save = (id: string, who: Who, body: object) => call(routes.task.PUT, who, body, { taskId: id });
  const create = (who: Who, body: object) => call(routes.tasks.POST, who, { title: "New", category: "feature", ...body });
  const configure = (who: Who, body: object) => call(routes.project.PUT, who, body);
  const refusedFor = ({ status, body }: Answer, ...reasons: string[]) => {
    expect({ status, reason: body.reason, missing: body.ruleConflict?.missing.map(({ rule, reason }) => `${rule}:${reason}`) }, JSON.stringify(body)).toEqual({
      status: 409, reason: "column_rules", missing: reasons,
    });
  };

  describe("what an open board is told, and then reads (BP-1284)", () => {
    const version = async () => (await db.Project.findById(projectId, "+boardVersion").lean())?.boardVersion ?? 0;
    const card = async (id: string) => {
      const answer = await routes.tasks.GET(new Request("https://board.example/api?view=board", { headers: headers.member }), { params: Promise.resolve({ projectId }) });
      const body = await answer.json();
      return ((body.tasks ?? body) as ApiTask[]).find((each) => each._id === id)!;
    };

    it("is a question an agent asks, and somebody's answer to it", async () => {
      const execution = { workerId, runId: "run-1", lastRunId: "run-1", statusBefore: "todo", phase: "Implement", startedAt: new Date(), attempts: 1 };
      const id = await task({ status: "doing", assignee: new Types.ObjectId(adminId), execution });
      const asked = await call(routes.question.POST, "worker", { taskId: id, runId: "run-1", kind: "question", question: "Which database?" }, { workerId });
      expect(asked.status, JSON.stringify(asked.body)).toBe(201);
      expect(await version()).toBe(1);
      const { status } = await card(id);
      expect(["in_review", "ready_to_test"]).toContain(status);

      const question = String((await db.Task.findById(id, "+question").lean())!.question!._id);
      expect((await call(routes.answer.POST, "admin", { question, text: "Postgres" }, { taskId: id })).status).toBe(200);
      expect(await version()).toBe(2);
      expect(await card(id)).toMatchObject({ status: "todo" });
    });

    it("is a run's record of what it proved", async () => {
      const id = await task({ linkedPRs: [link()] });
      const { key } = (await db.Project.findById(projectId).lean())!;
      const sent = await call(routes.runs.POST, "worker", {
        taskId: id, taskKey: `${key}-1`, runId: "run-1", outcome: "delivered", pullRequests: [{ url: link().url, commit: "a".repeat(40), checks: [{ name: "build", result: "passed" }] }],
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(201);
      expect(await version()).toBe(1);
    });

    it("is a move past the rules", async () => {
      const id = await task();
      expect((await move(id, "owner", { overrideReason: "Shipped by hand" })).status).toBe(200);
      expect(await version()).toBe(1);
      expect(await card(id)).toMatchObject({ status: "done" });
    });

    it("is what GitHub said of a pull request, though the move was refused for it", async () => {
      const id = await task({ linkedPRs: [link({ state: "open", ci: "running", ciPassed: false })] });
      github.pulls.set(7, { number: 7, check: "failure" });
      refusedFor(await move(id, "adminToken"), "merged:not_merged", "ci:ci_failed");
      expect(await version()).toBe(1);
      expect((await card(id)).linkedPRs).toMatchObject([{ number: 7, ci: "failure" }]);
    });

    it("is a green pull request that turned red, which the move asked about before it was refused", async () => {
      await board([CI]);
      const id = await task({ linkedPRs: [link({ state: "open" })] });
      github.pulls.set(7, { number: 7, check: "failure" });
      refusedFor(await move(id, "adminToken"), "ci:ci_failed");
      expect(await version()).toBe(1);
      expect((await card(id)).linkedPRs).toMatchObject([{ number: 7, ci: "failure" }]);
    });

    it("is a pull request the refused move found and linked", async () => {
      const id = await task();
      const { key } = (await db.Project.findById(projectId).lean())!;
      github.pulls.set(5, { number: 5, title: `feat: it (${key}-1)` });
      refusedFor(await move(id, "adminToken"), "merged:not_merged");
      expect(await version()).toBe(1);
      expect((await card(id)).linkedPRs).toMatchObject([{ number: 5 }]);
    });

    it("is that link also when the pull request could not be read after it", async () => {
      const id = await task();
      const { key } = (await db.Project.findById(projectId).lean())!;
      github.pulls.set(5, { number: 5, title: `feat: it (${key}-1)` });
      github.reading = async () => void (github.calls.at(-1)!.endsWith("/pulls/5") && github.pulls.delete(5));
      expect((await move(id, "adminToken")).status).toBe(409);
      expect((await card(id)).linkedPRs).toMatchObject([{ number: 5 }]);
      expect(await version()).toBe(1);
    });

    it.each(["changeStatus", "updateTask"] as const)("is a move GitHub let through once, and not first what it said: %s", async (writer) => {
      const go = (id: string) => (writer === "changeStatus" ? move(id, "adminToken") : save(id, "adminToken", { status: "done" }));
      github.pulls.set(7, { number: 7, merged: true });
      expect((await go(await task({ linkedPRs: [link({ state: "open", ci: "running", ciPassed: false })] }))).status).toBe(200);
      expect(await version()).toBe(1);

      await board([CI]);
      github.pulls.set(7, { number: 7 });
      expect((await go(await task({ linkedPRs: [link({ state: "open" })] }))).status).toBe(200);
      expect(await version()).toBe(1);
    });

    it("is what GitHub said of a pull request when a save is refused for it", async () => {
      const id = await task({ linkedPRs: [link({ state: "open", ci: "running", ciPassed: false })] });
      github.pulls.set(7, { number: 7, check: "failure" });
      refusedFor(await save(id, "admin", { status: "done" }), "merged:not_merged", "ci:ci_failed");
      expect(await version()).toBe(1);
    });

    describe("with two pull requests it did not know, of which one cannot be read", () => {
      async function refusedWhile(sixthAnswers: () => Promise<void>) {
        const id = await task();
        const { key } = (await db.Project.findById(projectId).lean())!;
        for (const number of [5, 6]) github.pulls.set(number, { number, title: `feat: it (${key}-1)`, check: "failure" });
        github.reading = async () => {
          const path = github.calls.at(-1)!;
          if (path.endsWith("/pulls/5")) github.pulls.delete(5);
          if (path.endsWith("/pulls/6")) await sixthAnswers();
        };
        expect((await move(id, "adminToken")).status).toBe(409);
        return async () => (await card(id)).linkedPRs!.find(({ number }) => number === 6)!.ci;
      }

      it("is what the other one says, before the move is refused", async () => {
        const ci = await refusedWhile(() => new Promise((resolve) => setTimeout(resolve, 300)));
        expect(await ci()).toBe("failure");
        expect(await version()).toBe(1);
      });

      it("is told again when the other one answers past the deadline, which still ends the wait", async () => {
        let answers!: () => void;
        const waits = new Promise<void>((resolve) => (answers = resolve));
        const began = Date.now();
        const ci = await refusedWhile(() => waits);
        expect(Date.now() - began).toBeLessThan(13_000);
        expect(await version()).toBe(1);
        answers();
        await vi.waitFor(async () => expect(await version()).toBe(2), { timeout: 3_000 });
        expect(await ci()).toBe("failure");
      }, 20_000);
    });

    it("is an answer that came after the move was refused for the want of it", async () => {
      const id = await task({ linkedPRs: [link({ state: "open", ci: "running", ciPassed: false })] });
      github.pulls.set(7, { number: 7, check: "failure" });
      let answers!: () => void;
      const waits = new Promise<void>((resolve) => (answers = resolve));
      github.reading = () => waits;
      expect((await move(id, "admin")).status).toBe(409);
      expect(await version()).toBe(0);
      answers();
      await vi.waitFor(async () => expect(await version()).toBe(1), { timeout: 3_000 });
      expect((await card(id)).linkedPRs).toMatchObject([{ number: 7, ci: "failure" }]);
    }, 20_000);

    it("is not a refusal that stored nothing on the card", async () => {
      refusedFor(await move(await task(), "adminToken"), "merged:no_pull_request", "ci:no_pull_request");
      refusedFor(await save(await task(), "adminToken", { status: "done" }), "merged:no_pull_request", "ci:no_pull_request");
      github.answer = "down";
      const id = await task({ linkedPRs: [link({ state: "open", ci: "running", ciPassed: false })] });
      expect((await move(id, "adminToken")).status).toBe(409);
      expect(await version()).toBe(0);
    });
  });

  describe("moving a task (changeStatus)", () => {
    it.each(["admin", "member", "adminToken", "memberToken"] as Who[])("refuses %s, says what is missing and stores it", async (who) => {
      const id = await task();
      const answer = await move(id, who);
      refusedFor(answer, "merged:no_pull_request", "ci:no_pull_request");
      expect(answer.body.error).toMatch(/^B\d+-1 was not moved to Done: no pull request is linked to it\.$/);
      expect((await stored(id)).status).toBe("in_review");
      expect(await rows(id)).toMatchObject([{ field: "merged,ci", oldValue: "done", newValue: "no pull request is linked to it" }]);
    });

    it("lets through a task that has what the column asks for, without asking GitHub", async () => {
      const id = await task({ linkedPRs: [link()] });
      expect(await move(id, "adminToken")).toMatchObject({ status: 200, body: { status: "done" } });
      expect(github.calls).toEqual([]);
      expect(await rows(id)).toEqual([]);
    });

    it("rereads the pull request once before it refuses, and lets the task through when it has merged since", async () => {
      const id = await task({ linkedPRs: [link({ state: "open", ci: "running", ciPassed: false })] });
      github.pulls.set(7, { number: 7, merged: true });
      expect(await move(id, "memberToken")).toMatchObject({ status: 200, body: { status: "done" } });
      expect(github.calls.filter((path) => path.endsWith("/pulls/7"))).toHaveLength(1);

      const other = await task({ linkedPRs: [link({ number: 8, url: `${REPO}/pull/8`, headSha: "sha8", state: "open", ci: "running", ciPassed: false })] });
      github.pulls.set(8, { number: 8, check: "failure" });
      const answer = await move(other, "memberToken");
      refusedFor(answer, "merged:not_merged", "ci:ci_failed");
      expect(answer.body.error).toContain("its pull request #8 is not merged into main yet, and CI failed on its pull request #8 (ci)");
      expect(github.calls.filter((path) => path.endsWith("/pulls/8"))).toHaveLength(1);
      expect(await rows(other)).toHaveLength(1);
    });

    it("finds a merged pull request the board has not linked yet, and links it", async () => {
      const id = await task();
      const { key } = (await db.Project.findById(projectId).lean())!;
      github.pulls.set(5, { number: 5, merged: true, title: `feat: it (${key}-1)` });
      expect((await move(id, "adminToken")).status).toBe(200);
      expect((await stored(id)).linkedPRs).toMatchObject([{ number: 5, state: "merged", baseBranch: "main", ciPassed: true }]);
      expect(await db.ActivityLog.countDocuments({ task: id, action: "rule_refused" })).toBe(0);
    });

    it("takes no merged pull request that names another task of the board", async () => {
      const [id, other] = [await task(), await task()];
      const { key } = (await db.Project.findById(projectId).lean())!;
      github.pulls.set(5, { number: 5, merged: true, title: `feat: it (${key}-2)` });
      refusedFor(await move(id, "adminToken"), "merged:no_pull_request", "ci:no_pull_request");
      expect((await stored(id)).linkedPRs ?? []).toEqual([]);
      expect((await move(other, "adminToken")).status).toBe(200);
    });

    it("finds the second pull request when the one it knows was closed", async () => {
      const id = await task({ linkedPRs: [link({ state: "closed", ci: "none", ciPassed: false })] });
      const { key } = (await db.Project.findById(projectId).lean())!;
      github.pulls.set(7, { number: 7, state: "closed", title: `feat: it (${key}-1)` });
      github.pulls.set(9, { number: 9, merged: true, title: `feat: it again (${key}-1)` });
      expect((await move(id, "worker")).status).toBe(200);
      expect(await stored(id)).toMatchObject({ status: "done", linkedPRs: [{ number: 7 }, { number: 9, state: "merged" }] });
      expect(github.calls.filter((path) => path.endsWith("/pulls/7"))).toHaveLength(1);
    });

    it("takes no pull request of another repository, nor one merged into another branch", async () => {
      const foreign = await task({ linkedPRs: [link({ url: "https://github.com/me/own/pull/7" })] });
      refusedFor(await move(foreign, "admin"), "merged:other_repository", "ci:other_repository");
      const aside = await task({ linkedPRs: [link({ baseBranch: "playground" })] });
      github.pulls.set(7, { number: 7, merged: true, base: "playground" });
      refusedFor(await move(aside, "admin"), "merged:other_branch", "ci:other_branch");
    });

    it.each([
      ["the board", REPO, "https://github.com/acme/renamed"],
      ["the link", "https://github.com/acme/renamed", REPO],
    ])("knows a repository renamed on GitHub when %s still has the old name", async (_who, repositoryUrl, linked) => {
      await board([MERGED, CI], { repositoryUrl });
      github.repositories = { "acme/app": "acme/renamed", "acme/renamed": "acme/renamed" };
      github.pulls.set(7, { number: 7, merged: true });
      const url = `${linked}/pull/7`;
      expect((await move(await task({ linkedPRs: [link({ url })] }), "adminToken")).status).toBe(200);
      expect((await save(await task({ linkedPRs: [link({ url })] }), "admin", { status: "done" })).status).toBe(200);
      github.pulls.set(7, { number: 7 });
      refusedFor(await move(await task({ linkedPRs: [link({ url, state: "open" })] }), "adminToken"), "merged:not_merged");
    });

    it("does not take another repository's pull request of the same number for the board's", async () => {
      github.repositories["me/own"] = "me/own";
      github.pulls.set(7, { number: 7, merged: true });
      refusedFor(await move(await task({ linkedPRs: [link({ url: "https://github.com/me/own/pull/7" })] }), "adminToken"), "merged:other_repository", "ci:other_repository");
    });

    it("names the setting for a renamed repository where asking again cannot tell, and the sync that has to follow on GitLab", async () => {
      const { encryptSecret } = await import("./encryption");
      const gitlab = { repositoryUrl: "https://gitlab.com/acme/app", gitlabToken: encryptSecret("glpat", db.organisation), githubToken: "" };
      const saidOf = (theirs: string, ours: string) =>
        `its pull request is in acme/${theirs}, and this board's repository is acme/${ours} (Settings, Integrations): if it was renamed, update it there`;
      const said = saidOf("renamed", "app");
      await board([MERGED], gitlab);
      const url = "https://gitlab.com/acme/renamed/-/merge_requests/7";
      const answer = await move(await task({ linkedPRs: [link({ provider: "gitlab", url })] }), "admin");
      refusedFor(answer, "merged:other_repository");
      const { key } = (await db.Project.findById(projectId).lean())!;
      expect(answer.body.error).toBe(`${key}-1 was not moved to Done: ${said}, then sync the board.`);
      await db.Project.updateOne({ _id: projectId }, { $set: { repositoryUrl: "https://gitlab.com/acme/renamed" } });
      const before = await move(await task({ linkedPRs: [link({ provider: "gitlab", url: "https://gitlab.com/acme/app/-/merge_requests/7" })] }), "admin");
      refusedFor(before, "merged:other_repository");
      expect(before.body.error).toBe(`${key}-2 was not moved to Done: ${saidOf("app", "renamed")}, then sync the board.`);
      await db.Project.updateOne({ _id: projectId }, { $set: { repositoryUrl: gitlab.repositoryUrl } });
      const own = await move(await task({ linkedPRs: [link({ provider: "gitlab", state: "open", url: "https://gitlab.com/acme/app/-/merge_requests/7" })] }), "admin");
      expect(own.body.ruleConflict?.unread).toBe("GitLab answered 404: check the repository's address in Settings, Integrations, and that the board's token may read it");
      expect(own.body.ruleConflict).toMatchObject({ missing: [{ reason: "unread", known: "not_merged" }], unreadShort: "GitLab did not find the repository" });
      const unlinked = await move(await task(), "admin");
      expect(unlinked.body.ruleConflict?.unread).toBe("a merge request on GitLab is linked only when the board is synced, in Settings, Integrations");
      expect(unlinked.body.ruleConflict).toMatchObject({ missing: [{ reason: "unread", known: "no_pull_request" }], unreadShort: "Sync the board" });

      await board([MERGED]);
      github.answer = "down";
      const down = await move(await task({ linkedPRs: [link({ url: "https://github.com/acme/renamed/pull/7" })] }), "admin");
      expect(down.body.error).toContain(`${said}. This is what the board knew before, and it could not be read again now: GitHub did not answer`);
    });

    it("says what to check when GitHub does not find the repository", async () => {
      github.repositories = {};
      const answer = await move(await task({ linkedPRs: [link({ state: "open" })] }), "admin");
      expect(answer.body.ruleConflict?.unread).toBe("GitHub answered 404: check the repository's address in Settings, Integrations, and that the board's token may read it");
      expect(answer.body.ruleConflict?.unreadShort).toBe("GitHub did not find the repository");
    });

    it("says that a board has no token to read GitHub with", async () => {
      await board([MERGED], { githubToken: "" });
      const answer = await move(await task({ linkedPRs: [link({ state: "open" })] }), "admin");
      refusedFor(answer, "merged:unread");
      expect(answer.body.ruleConflict?.unread).toBe("the board has no GitHub token");
      expect(answer.body.ruleConflict).toMatchObject({ missing: [{ known: "not_merged" }], unreadShort: "No GitHub token" });
      expect(github.calls).toEqual([]);
    });

    it("says in a few words why GitLab could not be read", async () => {
      const { encryptSecret } = await import("./encryption");
      const { BOARD_READS } = await import("./rule-evidence");
      const { RateLimit } = await import("@/models/rateLimit");
      const gitlab = { repositoryUrl: "https://gitlab.com/acme/app", gitlabToken: encryptSecret("glpat", db.organisation), githubToken: "" };
      await board([MERGED], gitlab);
      const id = await task({ linkedPRs: [link({ provider: "gitlab", state: "open", url: "https://gitlab.com/acme/app/-/merge_requests/7" })] });
      const short = async () => (await move(id, "admin")).body.ruleConflict?.unreadShort;
      for (const [answer, said] of [
        [401, "GitLab refused the token"],
        [503, "GitLab answered 503"],
        ["down", "GitLab did not answer"],
      ] as const) {
        github.answer = answer;
        expect(await short()).toBe(said);
      }
      github.answer = "ok";
      await RateLimit.updateOne({ _id: `rule-reread:${projectId}` }, { $set: { count: BOARD_READS } });
      expect(await short()).toMatch(/^GitLab asked too often, try in ([1-9]|10) min$/);
      await RateLimit.deleteMany({});
      await db.Project.updateOne({ _id: projectId }, { $set: { gitlabToken: "" } });
      expect(await short()).toBe("No GitLab token");
    });

    it.each([
      [500, "GitHub did not say what CI has found", "GitHub did not answer"],
      [403, "the board's GitHub token may not read check runs or commit statuses", "The token may not read check runs or commit statuses"],
    ])("refuses when what CI says is answered with %s, and says why", async (status, why, short) => {
      github.pulls.set(7, { number: 7, merged: true });
      github.ci = status;
      const answer = await move(await task({ linkedPRs: [link({ ci: "running", ciPassed: false })] }), "admin");
      refusedFor(answer, "ci:unread");
      expect(answer.body.ruleConflict).toMatchObject({ missing: [{ known: "unread" }], unread: why, unreadShort: short });
      expect(answer.body.error).toContain(why);
    });

    it("takes no green for a pass while a check the base branch requires has not reported", async () => {
      await board([CI]);
      github.pulls.set(7, { number: 7, merged: true });
      github.required = ["gate"];
      const id = await task({ linkedPRs: [link({ ci: "running", ciPassed: false })] });
      const answer = await move(id, "admin");
      refusedFor(answer, "ci:ci_not_reported");
      expect(answer.body.error).toContain("a check that main requires has not reported on its pull request #7 (gate)");
      expect((await stored(id)).linkedPRs).toMatchObject([{ ci: "running", ciNotReported: true, ciPassed: false }]);

      github.required = ["ci"];
      expect(await move(id, "admin")).toMatchObject({ status: 200, body: { status: "done" } });
      expect((await stored(id)).linkedPRs).toMatchObject([{ ci: "success", ciNotReported: false, ciPassed: true }]);
    });

    it("refuses while GitHub does not say what the base branch requires", async () => {
      await board([CI]);
      github.pulls.set(7, { number: 7, merged: true });
      github.required = 500;
      const answer = await move(await task({ linkedPRs: [link({ ci: "running", ciPassed: false })] }), "admin");
      refusedFor(answer, "ci:unread");
      expect(answer.body.ruleConflict?.unread).toBe("GitHub did not say what CI has found");
    });

    it("lets nobody spend the board's rereads alone, and a worker's report needs none", async () => {
      const { BOARD_READS, OWN_READS } = await import("./rule-evidence");
      const { RateLimit } = await import("@/models/rateLimit");
      const id = await task({ linkedPRs: [link({ state: "open" })] });
      github.pulls.set(7, { number: 7 });
      for (let i = 0; i < OWN_READS; i++) refusedFor(await move(id, "adminToken"), "merged:not_merged");
      github.calls.length = 0;
      const refused = await move(id, "adminToken");
      refusedFor(refused, "merged:unread");
      expect(refused.body.ruleConflict?.unread).toMatch(/^this account or token has asked GitHub too often in the last ten minutes: try again in ([2-9]|10) minutes$/);
      expect(refused.body.ruleConflict?.unreadShort).toMatch(/^GitHub asked too often, try in ([1-9]|10) min$/);
      expect(github.calls).toEqual([]);
      for (const who of ["admin", "memberToken"] as Who[]) refusedFor(await move(id, who), "merged:not_merged");

      await RateLimit.updateOne({ _id: `rule-reread:${projectId}` }, { $set: { count: BOARD_READS } });
      expect((await move(id, "member")).body.ruleConflict).toMatchObject({
        unread: expect.stringMatching(/^this board has asked GitHub too often in the last ten minutes: try again in ([2-9]|10) minutes$/),
        unreadShort: expect.stringMatching(/^GitHub asked too often, try in ([1-9]|10) min$/),
      });
      github.pulls.set(7, { number: 7, merged: true });
      expect(await move(id, "worker")).toMatchObject({ status: 200, body: { status: "done" } });
    });

    it.each([
      ["down", "GitHub did not answer", "GitHub did not answer"],
      [401, "GitHub refused this board's token", "GitHub refused the token"],
    ] as const)("refuses when GitHub is %s, and says it could not be read", async (state, said, short) => {
      const id = await task({ linkedPRs: [link({ state: "open" })] });
      github.answer = state;
      const answer = await move(id, "admin");
      refusedFor(answer, "merged:unread");
      expect(answer.body.error).toContain(`could not be read again now: ${said}`);
      expect(answer.body.ruleConflict?.unreadShort).toBe(short);
    });

    it("waits for GitHub no longer than the deadline", async () => {
      const id = await task({ linkedPRs: [link({ state: "open" })] });
      github.answer = "hangs";
      const began = Date.now();
      const answer = await move(id, "admin");
      refusedFor(answer, "merged:unread");
      expect(answer.body.error).toContain("did not answer within 10 seconds");
      expect(Date.now() - began).toBeLessThan(13_000);
    }, 20_000);

    it("asks nothing of a category no rule names, of another done column, or of a task already there", async () => {
      expect((await move(await task({ category: "docs" }), "memberToken")).status).toBe(200);
      expect((await move(await task(), "memberToken", { status: "dropped" })).status).toBe(200);
      expect((await move(await task({ status: "done" }), "memberToken")).status).toBe(200);
      expect(github.calls).toEqual([]);
    });
  });

  describe("an open pull request that lets a task in by what CI said of its latest commit", () => {
    const pushed: Pull = { number: 7, push: "b", at: "2027-01-01T11:00:00Z", check: "running" };
    const asksAbout = (number: number) => github.calls.filter((path) => path.endsWith(`/pulls/${number}`)).length;
    const open = (over: Partial<ILinkedPR> = {}) => link({ state: "open", ...over });
    const warn = () => vi.spyOn(console, "warn").mockImplementation(() => {});
    beforeEach(() => board([CI]));

    it.each(["admin", "adminToken"] as Who[])("does not let %s in on the green of a commit somebody has pushed over", async (who) => {
      github.pulls.set(7, pushed);
      const moved = await task({ linkedPRs: [open()] });
      const answer = await move(moved, who);
      refusedFor(answer, "ci:ci_running");
      expect(answer.body.error).toContain("CI is still running on its pull request #7 (ci)");
      expect(asksAbout(7)).toBe(1);
      expect(await stored(moved)).toMatchObject({ status: "in_review", linkedPRs: [{ headSha: "sha7b", ciPassed: false }] });
      expect(await rows(moved)).toHaveLength(1);

      const saved = await task({ linkedPRs: [open()] });
      refusedFor(await save(saved, who, { status: "done" }), "ci:ci_running");
      expect(asksAbout(7)).toBe(2);
    });

    it("lets the task in when nobody has pushed, for one request about the pull request", async () => {
      github.pulls.set(7, { number: 7 });
      const id = await task({ linkedPRs: [open()] });
      expect(await move(id, "adminToken")).toMatchObject({ status: 200, body: { status: "done" } });
      expect(asksAbout(7)).toBe(1);
      expect(github.calls.some((path) => path.endsWith("/pulls"))).toBe(false);
    });

    it("asks nothing when a merged one is green too: nobody pushes to that", async () => {
      const merged = link({ number: 8, url: `${REPO}/pull/8`, headSha: "sha8", updatedAt: new Date("2026-12-01") });
      for (const linkedPRs of [[link()], [open(), merged]]) {
        expect((await move(await task({ linkedPRs }), "adminToken")).status).toBe(200);
      }
      expect(github.calls).toEqual([]);
    });

    it("goes on to the next green one when the first was pushed to, and asks once about each", async () => {
      github.pulls.set(7, pushed);
      github.pulls.set(8, { number: 8 });
      const second = open({ number: 8, url: `${REPO}/pull/8`, headSha: "sha8", updatedAt: new Date("2026-12-01") });
      expect((await move(await task({ linkedPRs: [open(), second] }), "adminToken")).status).toBe(200);
      github.pulls.set(8, { number: 8, push: "b", at: "2027-01-01T12:00:00Z", check: "failure" });
      refusedFor(await move(await task({ linkedPRs: [open(), second] }), "adminToken"), "ci:ci_failed");
      expect([asksAbout(7), asksAbout(8)]).toEqual([2, 2]);
    });

    it("asks once when it turned green only just before the refusal", async () => {
      github.pulls.set(7, { number: 7 });
      expect((await move(await task({ linkedPRs: [open({ ci: "running", ciPassed: false })] }), "adminToken")).status).toBe(200);
      expect(asksAbout(7)).toBe(1);
    });

    it.each(["down", 401] as const)("judges by what is stored when GitHub is %s", async (state) => {
      const warned = warn();
      github.pulls.set(7, pushed);
      github.answer = state;
      expect((await move(await task({ linkedPRs: [open()] }), "adminToken")).status).toBe(200);
      expect(warned).toHaveBeenCalledOnce();
      warned.mockRestore();
    });

    describe("when GitHub will not tell which workflow ran (BP-1318)", () => {
      const settingsSay = /may not read workflow runs$/;
      const green: [number, string, string | null][] = [[10, "unit", "success"], [10, "gate", "success"]];
      const linked = () => open({ ciLabel: "gate", ciReadAt: new Date("2027-01-01T10:00:00Z") });
      const moveWith = async (...runs: [number, string, string | null][]) => {
        github.required = ["gate"];
        github.pulls.set(7, { number: 7, runs: [...green, ...runs] });
        // Each test its own token, since a refusal is remembered for one
        const { encryptSecret } = await import("./encryption");
        await db.Project.updateOne({ _id: projectId }, { $set: { githubToken: encryptSecret(`ghp_${projectId}`, db.organisation) } });
        const id = await task({ linkedPRs: [linked()] });
        return { id, answer: await move(id, "adminToken") };
      };

      it.each([403, 502])("does not let a task in whose required check failed or is going in a newer run: %s", async (status) => {
        github.workflows = status;
        for (const [conclusion, reason] of [["failure", "ci:ci_failed"], [null, "ci:ci_running"]] as const) {
          const { id, answer } = await moveWith([11, "unit", "success"], [11, "gate", conclusion], [12, "lint", "success"]);
          refusedFor(answer, reason);
          expect((await stored(id)).linkedPRs![0]).toMatchObject({ ciPassed: false, ciLabel: "gate" });
        }
      });

      it.each([[403, settingsSay], [502, /did not say/], ["hangs", /did not say/]] as const)(
        "nor one whose newer run may not have come to the check yet, and keeps the stored green: %s",
        async (how, why) => {
          github.workflows = how;
          const { id, answer } = await moveWith([11, "unit", null]);
          refusedFor(answer, "ci:unread");
          expect(answer.body.ruleConflict?.unread).toMatch(why);
          expect(missingItems(answer.body.ruleConflict!).items).toEqual([
            `CI on #7 could not be read: ${how === 403 ? "the token may not read workflow runs" : "GitHub did not answer"}`,
          ]);
          expect(await stored(id)).toMatchObject({ status: "in_review", linkedPRs: [{ ci: "success", ciPassed: true }] });
        },
        15_000
      );

      it("says the same of one that merged while it was asked", async () => {
        await board([MERGED, CI]);
        github.workflows = 502;
        github.required = ["gate"];
        github.pulls.set(7, { number: 7, merged: true, runs: [...green, [11, "unit", null]] });
        refusedFor(await move(await task({ linkedPRs: [linked()] }), "adminToken"), "ci:unread");
      });

      it.each([403, 502])("does not take the pass it doubted for one once the pull request has merged: %s", async (status) => {
        github.workflows = status;
        github.required = ["gate"];
        const merged = { number: 7, merged: true };
        github.pulls.set(7, { ...merged, runs: [...green, [11, "unit", null]] });
        const id = await task({ linkedPRs: [linked()] });
        for (let attempt = 0; attempt < 2; attempt++) refusedFor(await move(id, "adminToken"), "ci:unread");
        expect(asksAbout(7)).toBe(2);

        github.pulls.set(7, { ...merged, runs: [...green, [11, "unit", "success"], [11, "gate", "failure"]] });
        refusedFor(await move(id, "adminToken"), "ci:ci_failed");
        github.pulls.set(7, { ...merged, runs: [...green, [11, "unit", null]] });
        github.workflows = { 10: 1, 11: 2 };
        expect((await move(id, "adminToken")).status).toBe(200);
      });

      it("does not take it for one while GitHub cannot be asked at all, or may not be", async () => {
        const warned = warn();
        github.workflows = 502;
        const { id, answer } = await moveWith([11, "unit", null]);
        refusedFor(answer, "ci:unread");
        github.answer = "down";
        refusedFor(await move(id, "adminToken"), "ci:unread");
        const { changeStatus } = await import("./task-service");
        expect(await changeStatus(db, projectId, id, "done", adminId, { rules: { reread: "none" } })).toMatchObject({ ok: false, status: 409 });
        warned.mockRestore();
      });

      it("does not wait for the answer to doubt what is stored: each request takes 1.6 seconds and this one hangs", async () => {
        github.takes = 1_600;
        github.workflows = "hangs";
        const { id, answer } = await moveWith([11, "unit", "success"], [11, "gate", "failure"], [12, "lint", "success"]);
        refusedFor(answer, "ci:unread");
        expect(await stored(id)).toMatchObject({ status: "in_review" });
      }, 20_000);

      it.each([403, 502])("lets a plain pass in when another workflow ran after it: %s", async (status) => {
        github.workflows = status;
        expect((await moveWith([12, "lint", "success"])).answer.status).toBe(200);
      });

      it("asks again at the next move, so that access given meanwhile counts at once", async () => {
        github.workflows = 403;
        const { id, answer } = await moveWith([11, "unit", "success"]);
        refusedFor(answer, "ci:unread");
        github.workflows = { 10: 1, 11: 2 };
        expect((await move(id, "adminToken")).status).toBe(200);
      });
    });

    it("asks again which workflow ran when a person syncs, and by itself only an hour after a refusal (BP-1318)", async () => {
      const { syncGithubPullRequests } = await import("./github-sync");
      const { encryptSecret } = await import("./encryption");
      await db.Project.updateOne({ _id: projectId }, { $set: { githubToken: encryptSecret(`ghp_${projectId}`, db.organisation) } });
      const project = (await db.Project.findById(projectId).lean())!;
      const title = `feat: it (${project.key}-1)`;
      const id = await task({ linkedPRs: [open({ title, ciPassed: false, ci: "running" })] });
      github.required = ["gate"];
      github.workflows = 403;
      github.pulls.set(7, { number: 7, title, runs: [[20, "gate", "cancelled"], [21, "gate", "success"]] });
      const lookups = () => github.calls.filter((path) => path.endsWith("/actions/runs")).length;
      const link = async () => (await stored(id)).linkedPRs![0];

      await syncGithubPullRequests(db, project as never, null);
      await syncGithubPullRequests(db, project as never, null);
      expect(lookups()).toBe(1);
      expect(await link()).toMatchObject({ ci: "unknown" });

      github.workflows = { 20: 1, 21: 1 };
      await syncGithubPullRequests(db, project as never, null);
      expect(lookups()).toBe(1);
      await syncGithubPullRequests(db, project as never, adminId);
      expect(lookups()).toBe(2);
      expect(await link()).toMatchObject({ ci: "success", ciPassed: true });
    });

    it("still says why it could not be read when it is red by then, though the rest was read", async () => {
      const warned = warn();
      const id = await task({ linkedPRs: [open()] });
      github.reading = async () => {
        github.reading = null;
        await db.Task.updateOne({ _id: id }, { $set: { "linkedPRs.0.ci": "failure", "linkedPRs.0.ciPassed": false } });
        throw new Error("socket hang up");
      };
      const answer = await move(id, "adminToken");
      refusedFor(answer, "ci:unread");
      expect(answer.body.ruleConflict?.unread).toBe("GitHub did not answer");
      expect(asksAbout(7)).toBe(1);
      warned.mockRestore();
    });

    it("judges by what is stored once the limit is spent, which one move takes one place in", async () => {
      const { OWN_READS } = await import("./rule-evidence");
      const { RateLimit } = await import("@/models/rateLimit");
      github.pulls.set(7, pushed);
      refusedFor(await move(await task({ linkedPRs: [open()] }), "adminToken"), "ci:ci_running");
      expect((await RateLimit.findById(`rule-reread:${projectId}`).lean())?.count).toBe(1);

      await RateLimit.updateMany({ _id: { $regex: `^rule-reread:${projectId}:` } }, { $set: { count: OWN_READS } });
      github.calls.length = 0;
      expect((await move(await task({ linkedPRs: [open()] }), "adminToken")).status).toBe(200);
      expect(github.calls).toEqual([]);
    });

    it("waits no longer than the one deadline of a move", async () => {
      github.answer = "hangs";
      const silent = await task({ linkedPRs: [open()] });
      const red = await task({ linkedPRs: [open({ url: `${REPO}/pull/9`, number: 9 })] });
      const began = Date.now();
      const moves = Promise.all([move(silent, "adminToken"), move(red, "adminToken")]);
      await vi.waitFor(() => expect(asksAbout(9)).toBe(1));
      await db.Task.updateOne({ _id: red }, { $set: { "linkedPRs.0.ci": "failure", "linkedPRs.0.ciPassed": false } });
      const [passed, refused] = await moves;
      expect(passed.status).toBe(200);
      refusedFor(refused, "ci:unread");
      expect(Date.now() - began).toBeLessThan(13_000);
    }, 25_000);

    it("is not asked about for a held Jira move, which the clock tries again", async () => {
      const { changeStatus } = await import("./task-service");
      github.pulls.set(7, pushed);
      const id = await task({ linkedPRs: [open()] });
      expect(await changeStatus(db, projectId, id, "done", adminId, { rules: { reread: "none" } })).toMatchObject({ ok: true });
      expect(github.calls).toEqual([]);
    });

    describe("read again while something older is on its way", () => {
      const rereadNow = async (id: string) => {
        const { rereadPullRequest } = await import("./github-sync");
        const project = (await db.Project.findById(projectId).lean())!;
        await rereadPullRequest(db, project as never, (await stored(id)).linkedPRs![0]);
      };
      const later = { headSha: "sha7b", ci: "running", ciPassed: false };

      it("keeps the later commit when a sync that listed the older one writes", async () => {
        const { syncGithubPullRequests } = await import("./github-sync");
        const { Task } = await import("@/models/task");
        const { key } = (await db.Project.findById(projectId).lean())!;
        const title = `feat: it (${key}-1)`;
        const id = await task({ linkedPRs: [open({ headSha: "sha7older", ciPassed: false, ci: "running", updatedAt: new Date("2027-01-01T09:00:00Z") })] });
        github.pulls.set(7, { number: 7, title });
        const real = Task.updateOne.bind(Task);
        let first = true;
        const spy = vi.spyOn(Task, "updateOne").mockImplementation(((...args: Parameters<typeof real>) => {
          const query = real(...args);
          if (!first) return query;
          first = false;
          const exec = query.exec.bind(query);
          query.exec = (async () => {
            github.pulls.set(7, { ...pushed, title });
            await rereadNow(id);
            return exec();
          }) as never;
          return query;
        }) as never);
        await syncGithubPullRequests(db, (await db.Project.findById(projectId).lean()) as never, null);
        spy.mockRestore();
        expect(first).toBe(false);
        expect((await stored(id)).linkedPRs).toMatchObject([later]);

        github.pulls.set(7, { ...pushed, title, check: "success" });
        await syncGithubPullRequests(db, (await db.Project.findById(projectId).lean()) as never, null);
        expect((await stored(id)).linkedPRs).toMatchObject([{ headSha: "sha7b", ci: "success", ciPassed: true }]);
      });

      it("keeps the later commit when a reread that began before it ends after", async () => {
        const id = await task({ linkedPRs: [open()] });
        github.pulls.set(7, { number: 7 });
        const waiting: (() => void)[] = [];
        github.reading = () => (github.calls.at(-1)?.includes("/commits/") ? new Promise((resolve) => void waiting.push(resolve)) : Promise.resolve());
        const slow = rereadNow(id);
        await vi.waitFor(() => expect(waiting).toHaveLength(2));
        github.reading = null;
        github.pulls.set(7, pushed);
        await rereadNow(id);
        expect((await stored(id)).linkedPRs).toMatchObject([later]);
        waiting.forEach((goOn) => goOn());
        await slow;
        expect((await stored(id)).linkedPRs).toMatchObject([later]);
      });
    });
  });

  describe("a task that was taken back from a session", () => {
    const session = { kind: "connection", overMcp: true, user: "", credential: "token:1", session: "s1", client: "an agent" } as const;
    const STOP = /took B\d+-1 back from this session at .* Stop working on it/;

    it.each(["changeStatus", "updateTask"] as const)("tells it to stop rather than what the rules miss: %s", async (writer) => {
      const { changeStatus, updateTask } = await import("./task-service");
      const { releaseHold } = await import("./task-hold-service");
      const holdActor = { ...session, user: adminId };
      const id = await task({ status: "todo" });
      expect(await changeStatus(db, projectId, id, "doing", adminId, { holdActor })).toMatchObject({ ok: true });
      expect(await releaseHold(db, projectId, id, adminId, { kind: "person" })).toMatchObject({ ok: true });

      const answer = writer === "changeStatus"
        ? await changeStatus(db, projectId, id, "done", adminId, { holdActor })
        : await updateTask(db, projectId, id, { title: "Done by me", status: "done" }, adminId, false, null, { holdActor });
      expect(answer).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(STOP) });
      expect(answer).not.toHaveProperty("ruleConflict");
      expect(github.calls).toEqual([]);
      expect(await rows(id)).toEqual([]);
      const after = await db.Task.findById(id, "+holdTakenBack").lean();
      expect(after).toMatchObject({ title: "A task", status: "todo", holdTakenBack: { told: true } });
    });

    it("tells it so through both routes", async () => {
      const { getAuthUser } = await import("./auth");
      const caller = (await getAuthUser(new Request("https://board.example/api", { headers: headers.adminToken })))!;
      const holdTakenBack = { by: new Types.ObjectId(adminId), user: new Types.ObjectId(adminId), at: new Date(), sessionHash: null, credentialHash: caller.agentCredential! };
      for (const write of [(id: string) => move(id, "adminToken"), (id: string) => save(id, "adminToken", { status: "done" })]) {
        await board([MERGED, CI]);
        const id = await task({ holdTakenBack });
        const { status, body } = await write(id);
        expect({ status, reason: body.reason }).toEqual({ status: 409, reason: undefined });
        expect(body.error).toMatch(STOP);
        expect(await rows(id)).toEqual([]);
      }
      expect(github.calls).toEqual([]);
    });
  });

  describe("what somebody else does while GitHub is asked", () => {
    const whileAsked = (change: () => Promise<unknown>) => {
      github.reading = async () => {
        github.reading = null;
        await change();
      };
    };
    const set = (id: string, fields: object) => db.Task.updateOne({ _id: id }, { $set: fields });
    const mergedSince = async (over: Record<string, unknown> = {}) => {
      github.pulls.set(7, { number: 7, merged: true });
      return task({ linkedPRs: [link({ state: "open" })], ...over });
    };

    it.each([
      ["a move", (id: string) => move(id, "adminToken")],
      ["a save", (id: string) => save(id, "adminToken", { title: "Mine", status: "done" })],
      ["a worker's report", (id: string) => move(id, "worker")],
    ] as const)("leaves the task where a person has put it: %s of a machine's", async (_name, write) => {
      const id = await mergedSince();
      whileAsked(() => set(id, { status: "todo" }));
      expect(await write(id)).toMatchObject({ status: 200, body: { status: "todo" } });
      expect(await stored(id)).toMatchObject({ status: "todo", title: "A task" });
      expect(await rows(id, "status_changed")).toEqual([]);
    });

    it("tells an agent over MCP where the task is instead", async () => {
      const { changeStatus } = await import("./task-service");
      const holdActor = { kind: "connection", overMcp: true, user: adminId, credential: "token:1", session: "s1", client: "an agent" } as const;
      const id = await mergedSince();
      whileAsked(() => set(id, { status: "todo" }));
      const answer = await changeStatus(db, projectId, id, "done", adminId, { holdActor });
      expect(answer).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("is in To Do now, so it was not moved") });
      expect((await stored(id)).status).toBe("todo");
    });

    it.each([
      ["a move", (id: string) => move(id, "admin")],
      ["a save", (id: string) => save(id, "admin", { status: "done" })],
    ] as const)("judges a person's own again from where the task is now: %s", async (_name, write) => {
      const id = await mergedSince();
      whileAsked(() => set(id, { status: "todo" }));
      expect(await write(id)).toMatchObject({ status: 200, body: { status: "done" } });
      expect(github.reading).toBeNull();
      expect(await rows(id, "status_changed")).toMatchObject([{ oldValue: "todo", newValue: "done" }]);
    });

    it("leaves the task where a person has put it when an open green one was asked about", async () => {
      await board([CI]);
      github.pulls.set(7, { number: 7 });
      const id = await task({ linkedPRs: [link({ state: "open" })] });
      whileAsked(() => set(id, { status: "todo" }));
      expect(await move(id, "adminToken")).toMatchObject({ status: 200, body: { status: "todo" } });
    });

    it.each(["admin", "adminToken"] as Who[])("is not undone by what %s sent back as it was", async (who) => {
      const member = (await db.User.findOne({ username: "member" }).lean())!._id;
      const [sprint, other] = [new Types.ObjectId(), new Types.ObjectId()];
      await db.Sprint.create([sprint, other].map((_id, i) => ({ _id, project: projectId, name: `S${i}`, startDate: new Date(), endDate: new Date(), createdBy: adminId })) as never);
      const [field, second] = [new Types.ObjectId(), new Types.ObjectId()];
      await db.Project.updateOne({ _id: projectId }, { $set: { customFields: [{ _id: field, name: "Team", fieldType: "text" }, { _id: second, name: "Area", fieldType: "text" }] } });
      const dueDate = new Date("2027-02-01T00:00:00Z");
      const recurrence = { frequency: "weekly", interval: 1, endDate: null };
      const before = {
        title: "A task", description: "As it was", priority: "medium", category: "feature", sprint, dueDate, recurrence,
        checklist: [{ text: "One", done: true }], customFieldValues: { [String(field)]: "red", [String(second)]: "north" }, assignee: new Types.ObjectId(adminId), assignedBy: new Types.ObjectId(adminId),
      };
      const id = await mergedSince(before);
      const page = JSON.parse(JSON.stringify(await db.Task.findById(id).lean()));
      const sent = Object.fromEntries(Object.keys(before).filter((name) => name !== "assignedBy").map((name) => [name, page[name]]));
      const theirs = {
        title: "Theirs", description: "Theirs", priority: "high", category: "docs", sprint: other, dueDate: new Date("2027-03-01T00:00:00Z"),
        recurrence: { frequency: "monthly", interval: 2, endDate: null }, checklist: [{ _id: new Types.ObjectId(), text: "One", done: false }],
        customFieldValues: { [String(field)]: "blue" }, assignee: member, assignedBy: member,
      };
      whileAsked(() => set(id, theirs));
      const answer = await save(id, who, {
        ...sent, assignee: "admin", status: "done", dueDate: "2027-02-01", customFieldValues: { [String(second)]: "north", [String(field)]: "red" },
      });
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(JSON.parse(JSON.stringify(await stored(id)))).toMatchObject(JSON.parse(JSON.stringify({ ...theirs, status: "done" })));
    });

    it("puts the task where the request placed it in the new column, though it was first in the old one too", async () => {
      const id = await mergedSince({ order: 0 });
      whileAsked(() => set(id, { order: 5 }));
      expect((await save(id, "admin", { status: "done", order: 0 })).status).toBe(200);
      expect(github.reading).toBeNull();
      expect(await stored(id)).toMatchObject({ status: "done", order: 0 });
    });

    it("does not count a criterion unticked meanwhile as ticked because the form sent it so", async () => {
      await board([MERGED, CHECKLIST]);
      const id = await mergedSince({ checklist: [{ text: "One", done: true }] });
      whileAsked(() => set(id, { "checklist.0.done": false }));
      refusedFor(await save(id, "adminToken", { status: "done", checklist: [{ text: "One", done: true }] }), "checklist:unticked");
      expect((await stored(id)).checklist).toMatchObject([{ done: false }]);
    });

    it("still loses to what the request changes, and leaves an agent chosen meanwhile", async () => {
      const agent = (await db.Agent.findOne({}).lean())?._id ?? new Types.ObjectId();
      const id = await mergedSince({ priority: "low" });
      whileAsked(() => set(id, { priority: "high", agent }));
      expect((await save(id, "admin", { status: "done", priority: "urgent", agent: null })).status).toBe(200);
      expect(await stored(id)).toMatchObject({ status: "done", priority: "urgent", agent });
    });
  });

  describe("a race between the reading and the write", () => {
    const meanwhile = async (change: () => Promise<unknown>, times = 1) => {
      const { Task } = await import("@/models/task");
      const real = Task.findOneAndUpdate.bind(Task);
      let left = times;
      const spy = vi.spyOn(Task, "findOneAndUpdate").mockImplementation(((...args: Parameters<typeof real>) => {
        if (left-- <= 0) return real(...args);
        const query = real(...args);
        const exec = query.exec.bind(query);
        query.exec = (async () => { await change(); return exec(); }) as never;
        return query;
      }) as never);
      return () => spy.mockRestore();
    };

    it.each(["admin", "adminToken"] as Who[])("refuses %s when CI turns red in between, and never answers 200", async (who) => {
      for (const write of [move, (id: string, as: Who) => save(id, as, { status: "done", title: "Renamed" })]) {
        const id = await task({ linkedPRs: [link()] });
        github.pulls.set(7, { number: 7, merged: true, check: "failure" });
        const restore = await meanwhile(() => db.Task.updateOne({ _id: id }, { $set: { "linkedPRs.0.ci": "failure", "linkedPRs.0.ciPassed": false } }));
        const answer = await write(id, who);
        restore();
        refusedFor(answer, "ci:ci_failed");
        expect(await stored(id)).toMatchObject({ status: "in_review", title: "A task" });
      }
    });

    it("judges an agent's move over MCP again rather than telling it somebody moved the task", async () => {
      const { changeStatus } = await import("./task-service");
      const holdActor = { kind: "connection", overMcp: true, user: adminId, credential: "token:1", session: null, client: "an agent" } as const;
      const id = await task({ linkedPRs: [link()] });
      github.pulls.set(7, { number: 7, merged: true, check: "failure" });
      const restore = await meanwhile(() => db.Task.updateOne({ _id: id }, { $set: { "linkedPRs.0.ci": "failure", "linkedPRs.0.ciPassed": false } }));
      const answer = await changeStatus(db, projectId, id, "done", adminId, { holdActor });
      restore();
      expect(answer).toMatchObject({ ok: false, status: 409, ruleConflict: { missing: [{ rule: "ci", reason: "ci_failed" }] } });
      expect(await changeStatus(db, projectId, id, "done", adminId, { holdActor, rules: { override: { reason: "an agent's own" } } })).toMatchObject({ ok: false, status: 409 });
    });

    it("judges again when what changed still meets the rules", async () => {
      const id = await task({ linkedPRs: [link()] });
      const restore = await meanwhile(() => db.Task.updateOne({ _id: id }, { $set: { category: "docs" } }));
      const answer = await move(id, "adminToken");
      restore();
      expect(answer).toMatchObject({ status: 200, body: { status: "done" } });
    });

    it("leaves a task where somebody else has put it meanwhile, as on a board without rules", async () => {
      for (const rules of [[MERGED, CI], []]) {
        await board(rules);
        const id = await task({ linkedPRs: [link()] });
        const restore = await meanwhile(() => db.Task.updateOne({ _id: id }, { $set: { status: "todo" } }));
        const answer = await move(id, "adminToken");
        restore();
        expect(answer).toMatchObject({ status: 200, body: { status: "todo" } });
        expect((await stored(id)).status).toBe("todo");
      }
    });

    it("answers a second loss with a refusal, for everybody", async () => {
      for (const who of ["admin", "adminToken"] as Who[]) {
        const id = await task({ linkedPRs: [link()], category: "docs" });
        let turn = 0;
        const restore = await meanwhile(() => db.Task.updateOne({ _id: id }, { $set: { category: turn++ % 2 ? "docs" : "feature" } }), 2);
        const answer = await move(id, who);
        restore();
        expect(answer.status).toBe(409);
        expect((await stored(id)).status).toBe("in_review");
      }
    });
  });

  describe("a worker reporting its merged task", () => {
    const run = () => ({ runId: String(new Types.ObjectId()), workerId, attempts: 1, startedAt: new Date(), phase: "merge", phaseAt: new Date() });

    it("is let through when the merge is only seconds old", async () => {
      const id = await task({ status: "doing", execution: run(), linkedPRs: [link({ state: "open", ci: "running", ciPassed: false })] });
      github.pulls.set(7, { number: 7, merged: true });
      expect(await move(id, "worker")).toMatchObject({ status: 200, body: { status: "done" } });
    });

    it("leaves the task in review with the reason, answers 200, and the task is not claimed again", async () => {
      const id = await task({ status: "doing", execution: run(), assignee: new Types.ObjectId(adminId), assignedBy: new Types.ObjectId(adminId), linkedPRs: [link({ state: "open" })] });
      github.pulls.set(7, { number: 7, merged: true, check: "failure" });
      const answer = await move(id, "worker");
      expect(answer).toMatchObject({ status: 200, body: { status: "in_review" } });
      const after = await stored(id);
      expect(after.status).toBe("in_review");
      expect(after.execution?.runId || "").toBe("");
      expect(await rows(id)).toMatchObject([{ field: "ci", newValue: "CI failed on its pull request #7 (ci)" }]);
      const { claimNextTask, releaseExpiredTasks } = await import("./task-service");
      await releaseExpiredTasks(db, projectId, new Date(Date.now() + 24 * 60 * 60 * 1000));
      expect(await claimNextTask(db, projectId, workerId, adminId as never).catch(() => null)).toBeNull();
      expect((await stored(id)).status).toBe("in_review");
    });

    it("stores one refusal for a report delivered twice, and another for the next run's", async () => {
      const id = await task({ status: "doing", execution: run(), linkedPRs: [link({ state: "open" })] });
      github.pulls.set(7, { number: 7 });
      for (let i = 0; i < 2; i++) expect(await move(id, "worker")).toMatchObject({ status: 200, body: { status: "in_review" } });
      expect(await rows(id)).toHaveLength(1);
      await db.Task.updateOne({ _id: id }, { $set: { status: "doing", execution: run() } });
      expect((await move(id, "worker")).status).toBe(200);
      expect(await rows(id)).toHaveLength(2);
    });

    it("says in the history to move the task again when GitHub did not answer, and only then", async () => {
      const id = await task({ status: "doing", execution: run(), linkedPRs: [link({ state: "open" })] });
      github.answer = "down";
      expect(await move(id, "worker")).toMatchObject({ status: 200, body: { status: "in_review" } });
      const [row] = await rows(id);
      expect(row.newValue).toMatch(/: GitHub did not answer\. The task waits in review: move it again to have it checked$/);

      await move(id, "admin");
      expect((await rows(id))[1].newValue).not.toContain("move it again");
      github.answer = "ok";
      github.pulls.set(7, { number: 7, merged: true });
      expect((await move(id, "admin")).status).toBe(200);
    });

    it("says to move it again once the cause is fixed, and nothing of the kind where a move reads nothing", async () => {
      const parked = async (over: object, ...linkedPRs: object[]) => {
        await board([MERGED, CI], over);
        const held = await task({ status: "doing", execution: run(), linkedPRs });
        expect(await move(held, "worker")).toMatchObject({ status: 200, body: { status: "in_review" } });
        return (await rows(held))[0].newValue;
      };
      const fixed = ". The task waits in review: once that is fixed, move it again to have it checked";
      expect(await parked({ githubToken: "" }, link({ state: "open" }))).toMatch(new RegExp(`the board has no GitHub token${fixed}$`));
      github.answer = 401;
      expect(await parked({}, link({ state: "open" }))).toMatch(new RegExp(`GitHub refused this board's token${fixed}$`));
      const gitlab = { repositoryUrl: "https://gitlab.com/acme/app", githubToken: "" };
      const mergeRequest = link({ state: "open", provider: "gitlab", url: "https://gitlab.com/acme/app/-/merge_requests/7" });
      expect(await parked(gitlab, mergeRequest)).toMatch(new RegExp(`the board has no GitLab token${fixed}$`));
      expect(await parked(gitlab)).toMatch(/a merge request on GitLab is linked only when the board is synced, in Settings, Integrations$/);
    });

    it("keeps a queued merge in review where it waited, and still answers 200", async () => {
      const last = run();
      const id = await task({ status: "in_review", execution: { ...last, runId: "", lastRunId: last.runId }, linkedPRs: [link({ state: "open" })] });
      github.pulls.set(7, { number: 7 });
      expect(await move(id, "worker")).toMatchObject({ status: 200, body: { status: "in_review" } });
      expect(await rows(id)).toHaveLength(1);
    });

    it("is refused like anybody else where the board has no review column", async () => {
      await board([MERGED], { columns: COLUMNS.filter(({ role }) => role !== "review") });
      const id = await task({ status: "doing", execution: run() });
      refusedFor(await move(id, "worker"), "merged:no_pull_request");
      expect((await stored(id)).execution?.runId).not.toBe("");
    });
  });

  describe("saving a task (updateTask)", () => {
    it.each(["admin", "memberToken"] as Who[])("refuses the whole save of %s, and applies it once the rule is met", async (who) => {
      const id = await task();
      refusedFor(await save(id, who, { status: "done", title: "Renamed" }), "merged:no_pull_request", "ci:no_pull_request");
      expect(await stored(id)).toMatchObject({ status: "in_review", title: "A task" });
      await db.Task.updateOne({ _id: id }, { $set: { linkedPRs: [link()] } });
      expect(await save(id, who, { status: "done", title: "Renamed" })).toMatchObject({ status: 200, body: { status: "done", title: "Renamed" } });
    });

    it("judges what the save leaves: criteria ticked with the move count, a category changed with it too", async () => {
      await board([CHECKLIST]);
      const id = await task({ checklist: [{ text: "One", done: false }] });
      refusedFor(await save(id, "member", { status: "done" }), "checklist:unticked");
      expect((await save(id, "member", { status: "done", checklist: [{ text: "One", done: "false" }] })).status).toBe(409);
      expect(await save(id, "member", { status: "done", checklist: [{ text: "One", done: true }] })).toMatchObject({ status: 200, body: { status: "done" } });
      const docs = await task({ category: "docs", checklist: [{ text: "One", done: false }] });
      refusedFor(await save(docs, "member", { status: "done", category: "feature" }), "checklist:unticked");
      expect(github.calls).toEqual([]);
    });

    it("leaves every other edit alone", async () => {
      const id = await task();
      expect((await save(id, "memberToken", { title: "Renamed" })).status).toBe(200);
      expect((await save(id, "memberToken", { status: "ready_to_test" })).status).toBe(200);
    });
  });

  describe("a category the rules name", () => {
    it("is not taken off a task by a machine, and the whole save is refused", async () => {
      const id = await task();
      for (const body of [{ category: "docs" }, { category: "docs", status: "done" }, { category: "docs", title: "Renamed" }]) {
        const answer = await save(id, "adminToken", body);
        expect(answer.status).toBe(403);
        expect(answer.body.error).toBe(
          'The category was not changed from "feature" to "docs": Done asks for Pull Request Merged, CI Green of the first and not of the second, so only a person may change it, in the app.'
        );
      }
      expect(await stored(id)).toMatchObject({ status: "in_review", category: "feature", title: "A task" });
      expect((await save(id, "member", { category: "docs" })).status).toBe(200);
    });

    it("is a machine's to set where that drops no rule", async () => {
      const id = await task({ category: "docs" });
      expect((await save(id, "adminToken", { category: "feature" })).status).toBe(200);
      expect((await save(id, "adminToken", { category: "feature", title: "Renamed" })).status).toBe(200);
      await board([]);
      expect((await save(await task(), "adminToken", { category: "docs" })).status).toBe(200);
    });

    it("stays as it is under AI triage, which still applies its other suggestions", async () => {
      const { applyOne } = await import("@/ee/ai/triage");
      const suggest = (field: string, value: string) => ({ _id: new Types.ObjectId(), field, value, reason: "", outcome: "open", previous: field === "category" ? "feature" : "" });
      const suggestions = [suggest("category", "docs"), suggest("assignee", "owner")];
      const id = await task({ triage: { state: "ready", mode: "auto", queuedAt: new Date(), attempts: 1, explicit: [], suggestions } });
      for (const { _id } of suggestions) await applyOne(db, id, String(_id), adminId, "apply", { byTriage: true });
      const after = await stored(id);
      expect(after).toMatchObject({ category: "feature", triage: { suggestions: [{ outcome: "open" }, { outcome: "applied" }] } });
      expect(after.assignee).toBeTruthy();
    });
  });

  it("does not go back into a done column, with rules or without, when a session gives it up: it waits to be taken", async () => {
    const { releaseHold } = await import("./task-hold-service");
    const { changeStatus } = await import("./task-service");
    const agent = { kind: "connection", overMcp: true, user: adminId, credential: "token:1", session: "s1", client: "an agent" } as const;
    for (const rules of [[MERGED], []]) {
      await board(rules);
      const id = await task({ status: "done" });
      expect(await changeStatus(db, projectId, id, "doing", adminId, { holdActor: agent })).toMatchObject({ ok: true });
      expect((await stored(id)).hold?.from.status).toBe("done");
      expect(await releaseHold(db, projectId, id, adminId, agent)).toMatchObject({ ok: true });
      expect((await stored(id)).status).toBe("todo");
    }
  });

  describe("creating a task in a done column (createTask)", () => {
    it.each(["admin", "adminToken"] as Who[])("refuses %s before a number is spent, and keeps it in the board's audit log", async (who) => {
      refusedFor(await create(who, { status: "done", title: "Straight in" }), "merged:no_pull_request", "ci:no_pull_request");
      expect(await db.Task.countDocuments({ project: projectId })).toBe(0);
      expect((await db.Project.findById(projectId).lean())!.taskCounter).toBe(0);
      expect(await db.ProjectAuditLog.find({ project: projectId }).lean()).toMatchObject([
        { action: "task_creation_refused", detail: '"Straight in": The task was not created in Done: no pull request is linked to it.' },
      ]);
      expect(github.calls).toEqual([]);
      expect((await create(who, { status: "todo" })).status).toBe(201);
      expect((await create(who, { status: "done", category: "docs" })).status).toBe(201);
    });

    it("counts a criterion as ticked only when it will be stored so", async () => {
      await board([CHECKLIST]);
      refusedFor(await create("admin", { status: "done", checklist: [{ text: "One", done: "false" }] }), "checklist:unticked");
      expect((await create("admin", { status: "done", checklist: [{ text: "One", done: "true" }] })).status).toBe(201);
    });
  });

  describe("a person's override", () => {
    const overrideReason = "Shipped by hand";

    it("moves the task past the rules with a reason, once, and stores the reason with what was missing", async () => {
      const [one, two] = [await task(), await task()];
      expect(await move(one, "owner", { overrideReason })).toMatchObject({ status: 200, body: { status: "done" } });
      expect(await save(two, "admin", { status: "done", overrideReason })).toMatchObject({ status: 200, body: { status: "done" } });
      for (const id of [one, two]) {
        expect(await rows(id, "rule_overridden")).toMatchObject([{ field: "merged,ci", oldValue: overrideReason, newValue: "no pull request is linked to it" }]);
        expect(await rows(id)).toEqual([]);
      }
      const made = await create("owner", { status: "done", overrideReason });
      expect(made).toMatchObject({ status: 201, body: { status: "done" } });
      expect(await rows(made.body._id, "rule_overridden")).toHaveLength(1);
      expect(github.calls).toEqual([]);
    });

    it("asks GitHub nothing when an open pull request is green already", async () => {
      await board([CI]);
      const id = await task({ linkedPRs: [link({ state: "open" })] });
      expect((await move(id, "admin", { overrideReason })).status).toBe(200);
      expect(github.calls).toEqual([]);
      expect(await rows(id, "rule_overridden")).toEqual([]);
    });

    it("stores nothing when there was nothing to pass", async () => {
      const id = await task({ linkedPRs: [link()] });
      expect((await move(id, "admin", { overrideReason })).status).toBe(200);
      expect(await rows(id, "rule_overridden")).toEqual([]);
    });

    it.each(["adminToken", "memberToken", "worker"] as Who[])("is never a machine's: %s", async (who) => {
      const id = await task();
      expect((await move(id, who, { overrideReason })).status).toBe(403);
      if (who !== "worker") {
        expect((await save(id, who, { status: "done", overrideReason })).status).toBe(403);
        expect((await create(who, { status: "done", overrideReason })).status).toBe(403);
      }
      expect((await stored(id)).status).toBe("in_review");
    });

    it("needs the permission, and a reason that says something", async () => {
      const id = await task();
      expect((await move(id, "member", { overrideReason })).status).toBe(403);
      for (const reason of ["", "   ", 7, "x".repeat(501)]) expect((await move(id, "admin", { overrideReason: reason })).status).toBe(400);
      expect((await stored(id)).status).toBe("in_review");
    });

    it("is not force, and force is not it", async () => {
      const held = await task({ status: "doing", execution: { runId: String(new Types.ObjectId()), workerId, attempts: 1, startedAt: new Date(), phase: "build", phaseAt: new Date() } });
      const first = await move(held, "admin", { overrideReason });
      expect(first.status).toBe(409);
      expect(first.body).toHaveProperty("runConflict");
      refusedFor(await move(held, "admin", { force: true }), "merged:no_pull_request", "ci:no_pull_request");
      expect((await move(held, "admin", { force: true, overrideReason })).status).toBe(200);
    });
  });

  describe("an import into the board", () => {
    const bundle = (tasks: object[]) => ({ bundle: { source: "jira", tasks }, mapping: {}, dryRun: false });
    const bring = (tasks: object[], dryRun = false) => call(routes.import.POST, "admin", { ...bundle(tasks), dryRun });

    it("keeps the column of a task that fails the rule, says so, and applies the rest", async () => {
      const id = await task({ externalRef: { source: "jira", id: "J-1" }, checklist: [] });
      const row = { id: "J-1", title: "From the file", status: "Done" };
      const said = [{ id: "J-1", what: "its column, Done: no pull request is linked to it" }];
      expect((await bring([row], true)).body.notImported).toEqual(said);
      expect((await bring([row])).body.notImported).toEqual(said);
      expect(await stored(id)).toMatchObject({ title: "From the file", status: "in_review" });
      expect(await rows(id)).toMatchObject([{ field: "merged,ci", oldValue: "done" }]);

      await db.Task.updateOne({ _id: id }, { $set: { linkedPRs: [link()] } });
      expect((await bring([row])).body.notImported).toEqual([]);
      expect((await stored(id)).status).toBe("done");
    });

    it("keeps the column when CI turns red during the import, and still hands the task over", async () => {
      const id = await task({ externalRef: { source: "jira", id: "J-2" }, linkedPRs: [link()] });
      const { Task } = await import("@/models/task");
      const real = Task.bulkWrite.bind(Task);
      const spy = vi.spyOn(Task, "bulkWrite").mockImplementationOnce((async (...args: Parameters<typeof real>) => {
        const written = await real(...args);
        await db.Task.updateOne({ _id: id }, { $set: { "linkedPRs.0.ciPassed": false } });
        return written;
      }) as never);
      const { body } = await bring([{ id: "J-2", title: "From the file", status: "Done", assignee: "owner" }]);
      spy.mockRestore();
      expect(body.notImported).toEqual([{ id: "J-2", what: "its column: what the column's rules ask for changed during the import" }]);
      const after = await stored(id);
      expect(after).toMatchObject({ title: "From the file", status: "in_review" });
      expect(after.assignee).toBeTruthy();
    });

    it("brings in a finished task the board does not have: it was finished elsewhere", async () => {
      expect((await bring([{ id: "J-9", title: "Old work", status: "Done" }])).status).toBe(200);
      expect(await db.Task.find({ project: projectId }).lean()).toMatchObject([{ title: "Old work", status: "done" }]);
    });
  });

  it("applies a Jira change's title when the rule holds its move, and tries the move again later", async () => {
    const { runRound } = await import("@/ee/connectors/tracker/round");
    const DONE = { id: "3", name: "Done", group: "done" as const };
    const statuses = [{ id: "1", name: "In Review", group: "active" as const }, DONE];
    const id = await task({ externalRef: { source: "Jira", id: "ABC-1" }, title: "Old title" });
    const item = {
      id: "1001", key: "ABC-1", title: "Old title", description: "", status: statuses[0], priority: null, dueDate: null, type: "Story",
      createdAt: new Date(Date.now() - 60_000), updatedAt: new Date(Date.now() - 50_000), finishedAt: null, madeFrom: null,
    };
    let pages = [[item]];
    const tracker = {
      source: "Jira", username: "connector-jira", displayName: "Jira Sync", site: "https://a.example", target: "https://a.example ABC", types: {},
      statuses: async () => statuses, changedSince: async function* () { yield* pages; }, item: async () => pages[0]?.[0] ?? null,
      readsBack: (text: string) => text, edit: async () => ({}), move: async () => null, create: async () => { throw new Error("none"); },
    };
    const round = () => runRound({ db, projectId, columns: COLUMNS as never, categories: ["feature"], tracker: tracker as never, chosen: { "1": "in_review", "3": "done" }, newItems: null });
    await round();
    pages = [[{ ...item, title: "New title", status: DONE, updatedAt: new Date(Date.now() + 1000) }]];
    await round();
    expect(await stored(id)).toMatchObject({ title: "New title", status: "in_review" });
    expect(await rows(id)).toHaveLength(1);

    pages = [];
    await round();
    expect(await rows(id)).toHaveLength(1);
    await db.Task.updateOne({ _id: id }, { $set: { linkedPRs: [link()] } });
    await round();
    expect((await stored(id)).status).toBe("done");
  });

  describe("the rules themselves", () => {
    const rulesNow = async () => (await db.Project.findById(projectId).lean())!.columnRules;

    it("are set through the project's update route, kept in the audit log, and need the columns permission", async () => {
      await board(undefined);
      expect((await configure("member", { columnRules: [MERGED] })).status).toBe(403);
      expect((await configure("owner", { columnRules: [MERGED, { ...CI, categories: ["feature", "docs"] }] })).status).toBe(200);
      expect(await rulesNow()).toEqual([MERGED, { ...CI, categories: ["feature", "docs"] }]);
      await vi.waitFor(async () =>
        expect((await db.ProjectAuditLog.find({ project: projectId, action: "settings_updated" }).lean()).map(({ detail, lines }) => [detail, ...(lines ?? [])].join()).join()).toContain(
          "Done · Pull Request Merged: none → feature"
        )
      );
      expect((await configure("owner", { columnRules: [] })).status).toBe(200);
      expect(await rulesNow()).toEqual([]);
      expect((await configure("owner", { columnRules: [{ ...MERGED, rule: "signed" }] })).status).toBe(400);
    });

    it("stay when a client that does not know them saves the columns or the project", async () => {
      const columns = (await db.Project.findById(projectId).lean())!.columns.map(({ id, label, role, color, order, triggersPmReview }) => ({ id, label, role, color, order, triggersPmReview }));
      expect((await call(routes.columns.PUT, "owner", { columns })).status).toBe(200);
      expect((await configure("owner", { description: "Changed" })).status).toBe(200);
      expect(await rulesNow()).toEqual([MERGED, CI]);
    });

    it("may be added to by a machine, never weakened", async () => {
      expect((await configure("adminToken", { columnRules: [MERGED, CI, CHECKLIST] })).status).toBe(200);
      for (const columnRules of [[], [MERGED, CI], [MERGED, CI, { ...CHECKLIST, column: "dropped" }]]) {
        expect((await configure("adminToken", { columnRules })).status).toBe(403);
      }
      expect(await rulesNow()).toEqual([MERGED, CI, CHECKLIST]);
      expect((await configure("owner", { columnRules: [MERGED] })).status).toBe(200);
    });

    it("cannot be gone round by a machine: no other done column, no other repository", async () => {
      const columns = (await db.Project.findById(projectId).lean())!.columns.map(({ id, label, role, color, order }) => ({ id, label, role, color, order }));
      const asDone = columns.map((column) => (column.id === "ready_to_test" ? { ...column, role: "done" } : column));
      expect((await call(routes.columns.POST, "adminToken", { label: "Closed", role: "done" })).status).toBe(403);
      expect((await call(routes.columns.PUT, "adminToken", { columns: asDone })).status).toBe(403);
      for (const change of [{ repositoryUrl: "https://github.com/me/own" }, { additionalRepositories: [] }, { gitlabHost: "https://gitlab.example.com" }]) {
        await db.Project.updateOne({ _id: projectId }, { $set: { "worker.enabled": false } });
        expect((await configure("adminToken", change)).status).toBe(403);
      }
      expect((await call(routes.columns.POST, "adminToken", { label: "Parked", role: "backlog" })).status).toBe(201);
      expect((await call(routes.columns.POST, "owner", { label: "Closed", role: "done" })).status).toBe(201);

      await board([]);
      expect((await call(routes.columns.POST, "adminToken", { label: "Closed", role: "done" })).status).toBe(201);
    });

    it("keep their column: it is neither removed nor given another role until they are taken off", async () => {
      const columns = (await db.Project.findById(projectId).lean())!.columns.map(({ id, label, role, color, order }) => ({ id, label, role, color, order }));
      expect((await call(routes.columns.PUT, "owner", { columns: columns.filter(({ id }) => id !== "done") })).status).toBe(409);
      expect((await call(routes.columns.PUT, "owner", { columns: columns.map((column) => (column.id === "done" ? { ...column, role: "review" } : column)) })).status).toBe(409);
      expect((await call(routes.columns.PUT, "owner", { columns: columns.filter(({ id }) => id !== "dropped") })).status).toBe(200);
    });

    it("follow a category that is renamed, and keep one they name from being deleted", async () => {
      expect((await call(routes.category.DELETE, "owner", { name: "feature" })).status).toBe(400);
      expect((await call(routes.category.PATCH, "owner", { name: "feature", newName: "story" })).status).toBe(200);
      expect(await rulesNow()).toEqual([{ ...MERGED, categories: ["story"] }, { ...CI, categories: ["story"] }]);
      expect((await call(routes.category.DELETE, "owner", { name: "docs" })).status).toBe(200);
    });

    it("are not narrowed by a machine renaming a category they name and adding the old name again", async () => {
      const refusal = 'Category "feature" is named by a rule of the column "Done", so a token or connection may not rename it. A person does it in the app.';
      for (const who of ["adminToken", "memberToken"] as Who[]) {
        expect(await call(routes.category.PATCH, who, { name: "feature", newName: "story" })).toMatchObject({ status: 403, body: { error: refusal } });
      }
      const { PROPOSAL_OPERATIONS } = await import("@/lib/pm/proposals");
      const machine = { _id: adminId, role: "admin", viaMachineCredential: true } as never;
      expect(await PROPOSAL_OPERATIONS["category.update"].apply(db, projectId, machine, { name: "feature", newName: "story" }, new Set())).toEqual({ ok: false, status: 403, error: refusal });
      expect(await rulesNow()).toEqual([MERGED, CI]);
      expect((await call(routes.category.PATCH, "adminToken", { name: "feature", color: "#333333" })).status).toBe(200);
      expect((await call(routes.category.PATCH, "adminToken", { name: "docs", newName: "guides" })).status).toBe(200);
      expect((await call(routes.category.PATCH, "member", { name: "feature", newName: "story" })).status).toBe(200);
      await board([]);
      expect((await call(routes.category.PATCH, "adminToken", { name: "feature", newName: "story" })).status).toBe(200);
    });

    it("are not lost when two people save them at once", async () => {
      const { Project } = await import("@/models/project");
      const real = Project.findOneAndUpdate.bind(Project);
      const spy = vi.spyOn(Project, "findOneAndUpdate").mockImplementationOnce(((...args: Parameters<typeof real>) => {
        const query = real(...args);
        const exec = query.exec.bind(query);
        query.exec = (async () => { await db.Project.updateOne({ _id: projectId }, { $set: { columnRules: [CHECKLIST] } }); return exec(); }) as never;
        return query;
      }) as never);
      const answer = await configure("owner", { columnRules: [MERGED] });
      spy.mockRestore();
      expect(answer.status).toBe(409);
      expect(await rulesNow()).toEqual([CHECKLIST]);
    });
  });

  describe("a save from a page that is out of date", () => {
    it("is refused, so that a rule somebody added since stays", async () => {
      const stale = { columnRules: [MERGED], columnRulesBefore: [MERGED] };
      const answer = await configure("owner", stale);
      expect(answer).toMatchObject({ status: 409, body: { error: "The column rules have changed meanwhile. Nothing was saved; reload and repeat the edit." } });
      expect((await db.Project.findById(projectId).lean())!.columnRules).toEqual([MERGED, CI]);
      expect((await configure("owner", { ...stale, columnRulesBefore: [CI, MERGED] })).status).toBe(200);
      expect((await configure("member", { columnRulesBefore: [MERGED] })).status).toBe(403);
    });
  });

  describe("a CI result in doubt beside an approval and beside GitLab (BP-1318, BP-1290)", () => {
    const APPROVED: IColumnRule = { ...MERGED, rule: "approved" };
    const asks = (path: string) => github.calls.filter((call) => call.endsWith(path)).length;
    const approve = (commit = "sha7") =>
      db.PullRequestApproval.create({ project: new Types.ObjectId(projectId), pullRequest: "github.com/acme/app#7", url: `${REPO}/pull/7`, commit, baseBranch: "main", user: new Types.ObjectId(adminId), approvedAt: new Date() } as never);
    const shown = async ({ body }: Answer) => (await import("./move-refusal")).missingItems(body.ruleConflict!);
    const open = (over: Partial<ILinkedPR> = {}) => link({ state: "open", ...over });

    beforeEach(async () => {
      await board([CI, APPROVED]);
      github.required = ["gate"];
      github.pulls.set(7, { number: 7, runs: [[10, "unit", "success"], [10, "gate", "success"], [11, "unit", null]] });
    });

    it.each([
      [403, "CI on #7 could not be read: the token may not read workflow runs"],
      [502, "CI on #7 could not be read: GitHub did not answer"],
    ])("lets in neither a machine nor a person on an approved commit it has just confirmed, until CI is known: %s", async (status, said) => {
      github.workflows = status;
      await approve();
      const id = await task({ linkedPRs: [open()] });
      for (const who of ["adminToken", "admin"] as Who[]) {
        const refused = await move(id, who);
        refusedFor(refused, "ci:unread");
        expect(await shown(refused)).toEqual({ items: [said], cause: undefined });
      }
      github.workflows = { 10: 1, 11: 2 };
      expect((await move(id, "adminToken")).status).toBe(200);
    });

    it("ends at the move's own deadline for a machine, whose approved commit nobody has confirmed by then", async () => {
      github.takes = 1_600;
      github.workflows = "hangs";
      await approve();
      github.pulls.set(8, { ...(github.pulls.get(7) as Pull), number: 8 });
      const older = { pullRequest: "github.com/acme/app#8", url: `${REPO}/pull/8`, commit: "before" };
      await db.PullRequestApproval.create({ ...older, project: new Types.ObjectId(projectId), baseBranch: "main", user: new Types.ObjectId(adminId), approvedAt: new Date() } as never);
      const [moved, edited] = [await task({ linkedPRs: [open()] }), await task({ linkedPRs: [open()] })];
      const outOfDate = await task({ linkedPRs: [open({ number: 8, url: older.url, headSha: "sha8" })] });
      const before = Date.now();
      const answers = await Promise.all([move(moved, "adminToken"), save(edited, "adminToken", { status: "done" }), move(outOfDate, "admin")]);
      expect(Date.now() - before).toBeLessThan(12_000);
      refusedFor(answers[0], "ci:unread");
      refusedFor(answers[1], "ci:unread");
      refusedFor(answers[2], "ci:unread", "approved:unread");
      expect((await shown(answers[2])).items).toEqual(["CI on #8 could not be read: GitHub did not answer", "Approval out of date on #8"]);
      for (const id of [moved, edited, outOfDate]) expect((await stored(id)).status).toBe("in_review");
    }, 20_000);

    it("takes the reason from the pull request in doubt, where another repository has one of the same number", async () => {
      const { whyUnread } = await import("./rule-evidence");
      const why = { why: "a", short: "a", rules: ["ci" as const] };
      const links = [open({ url: "https://github.com/acme/lib/pull/7" }), open()] as ILinkedPR[];
      const missing = [{ rule: "ci" as const, reason: "unread" as const, text: "", pullRequest: 7 }];
      expect(whyUnread(missing, links, { unread: null, doubted: new Map([[links[1].url, why]]) })).toMatchObject(why);
      expect(whyUnread(missing, [links[0]], { unread: null, doubted: new Map([[links[1].url, why]]) })).toBeNull();
    });

    it("says both, each once: that CI could not be read and that nobody has approved, or approved an older commit", async () => {
      github.workflows = 403;
      const id = await task({ linkedPRs: [open({ ciDoubted: true })] });
      const never = await move(id, "admin");
      refusedFor(never, "ci:unread", "approved:not_approved");
      const unread = "CI on #7 could not be read: the token may not read workflow runs";
      expect(await shown(never)).toEqual({ items: [unread, "Pull request #7 not approved"], cause: undefined });
      await approve("before");
      const older = await move(id, "admin");
      refusedFor(older, "ci:unread", "approved:approval_out_of_date");
      expect(await shown(older)).toEqual({ items: [unread, "Approval out of date on #7"], cause: undefined });
    });

    it("does not hold a machine where only the approval is asked for", async () => {
      await board([APPROVED]);
      github.workflows = 403;
      await approve();
      const id = await task({ linkedPRs: [open()] });
      expect((await move(id, "adminToken")).status).toBe(200);
      expect((await stored(id)).linkedPRs![0]).toMatchObject({ ciDoubted: true });
    });

    describe("on a board that has both", () => {
      const both = async (over: Partial<ILinkedPR> = {}, rule = CI) => {
        const { encryptSecret } = await import("./encryption");
        await board([rule], { repositories: [{ url: REPO }, { url: "https://gitlab.com/acme/lib" }], gitlabToken: encryptSecret("glpat", db.organisation) });
        const mr = link({ provider: "gitlab", number: 9, url: "https://gitlab.com/acme/lib/-/merge_requests/9", state: "open", headSha: "older", ci: "none", ciPassed: false, updatedAt: new Date("2027-01-01T09:00:00Z") });
        return task({ linkedPRs: [open(over), mr] });
      };

      it.each(["sha9", 502])("reads GitLab too before it refuses, and still names GitHub for the CI it could not read: GitLab says %s", async (says) => {
        github.mergeRequest = says;
        github.workflows = 403;
        const id = await both();
        const refused = await move(id, "admin");
        refusedFor(refused, "ci:unread");
        expect((await shown(refused)).items).toEqual(["CI on #7 could not be read: the token may not read workflow runs"]);
        expect(asks("/merge_requests/9")).toBe(1);
      });

      it("names GitHub for it too when both are read in one round, and GitLab for what GitLab alone did not say", async () => {
        github.mergeRequest = 502;
        github.workflows = 403;
        const inDoubt = await move(await both({ ciDoubted: true }), "admin");
        refusedFor(inDoubt, "ci:unread");
        expect((await shown(inDoubt)).items).toEqual(["CI on #7 could not be read: the token may not read workflow runs"]);

        const id = await both({ headSha: "before", updatedAt: new Date("2027-01-01T08:00:00Z") }, APPROVED);
        await db.PullRequestApproval.create({ project: new Types.ObjectId(projectId), pullRequest: "gitlab.com/acme/lib#9", url: "https://gitlab.com/acme/lib/-/merge_requests/9", commit: "approved", baseBranch: "main", user: new Types.ObjectId(adminId), approvedAt: new Date() } as never);
        github.pulls.set(7, { number: 7, at: "2027-01-01T08:00:00Z", runs: [[10, "unit", "success"], [10, "gate", "success"], [11, "unit", null]] });
        const unapproved = await move(id, "admin");
        refusedFor(unapproved, "approved:unread");
        expect(unapproved.body.error).toContain("could not be read again now: GitLab answered 502");
      });

      it("has one deadline for the lookup and for GitLab", async () => {
        github.mergeRequest = "hangs";
        github.workflows = "hangs";
        const id = await both();
        const before = Date.now();
        const refused = await move(id, "admin");
        refusedFor(refused, "ci:unread");
        expect((await shown(refused)).items).toEqual(["CI on #7 could not be read: GitHub did not answer"]);
        expect(asks("/merge_requests/9")).toBe(1);
        expect(Date.now() - before).toBeLessThan(11_000);
      }, 20_000);
    });
  });

  describe("the preview of a board's rules", () => {
    const ask = async (who: Who, body: object) => {
      const { status, body: answer } = await call(routes.preview.POST, who, body);
      return { status, answer: answer as unknown as import("@/types").ColumnRulesPreview & { error?: string } };
    };

    it("counts the tasks in review each done column would stop, and by what, writing and asking nothing", async () => {
      await board(undefined);
      await task({ linkedPRs: [link()] });
      const without = [await task(), await task({ status: "ready_to_test" }), await task(), await task()];
      const branch = await task({ linkedPRs: [link({ number: 8, url: `${REPO}/pull/8`, baseBranch: "develop" })] });
      await task({ category: "docs" });
      await task({ status: "done" });
      await task({ status: "doing" });
      await task({ archivedAt: new Date() });
      const before = await db.Task.find({ project: projectId }).lean();
      const key = async (id: string) => `B${String(number).padStart(3, "0")}-${(await stored(id)).taskNumber}`;

      const { status, answer } = await ask("owner", { columnRules: [MERGED, CI, { ...CHECKLIST, column: "dropped" }] });

      expect(status, JSON.stringify(answer)).toBe(200);
      expect(answer).toEqual({
        inReview: 7,
        columns: [
          {
            column: "done",
            stopped: 5,
            reasons: [
              { reason: "no_pull_request", count: 4, tasks: [await key(without[3]), await key(without[2]), await key(without[1])] },
              { reason: "other_branch", count: 1, tasks: [await key(branch)] },
            ],
          },
          { column: "dropped", stopped: 0, reasons: [] },
        ],
      });
      expect(await db.Task.find({ project: projectId }).lean()).toEqual(before);
      expect((await db.Project.findById(projectId).lean())!.columnRules ?? []).toEqual([]);
      expect(github.calls).toEqual([]);
    });

    it("judges by the base branch the page is about to save", async () => {
      await task({ linkedPRs: [link({ baseBranch: "develop" })] });
      const stopped = async (body: object) => (await ask("owner", { columnRules: [MERGED], ...body })).answer.columns[0].stopped;
      expect([await stopped({}), await stopped({ baseBranch: "develop" })]).toEqual([1, 0]);
      expect((await ask("owner", { columnRules: [MERGED], baseBranch: "--upload-pack=x" })).status).toBe(400);
    });

    it("does not count a CI result in doubt as a pass, open or merged, nor asks about it (BP-1318)", async () => {
      await task({ linkedPRs: [link({ state: "open" })] });
      const ofState = async (state: "open" | "merged") => task({ linkedPRs: [link({ state, ciDoubted: true })] });
      await ofState("open");
      await ofState("merged");
      const { answer } = await ask("owner", { columnRules: [CI] });
      expect(answer.columns[0]).toMatchObject({ stopped: 2, reasons: [{ reason: "unread", count: 2 }] });
      expect(github.calls).toEqual([]);
    });

    it("counts an approval somebody gave, though the rule is not saved yet", async () => {
      await task({ linkedPRs: [link({ state: "open" })] });
      const APPROVED: IColumnRule = { ...MERGED, rule: "approved" };
      const stopped = async () => (await ask("owner", { columnRules: [APPROVED] })).answer.columns[0];
      expect(await stopped()).toMatchObject({ stopped: 1, reasons: [{ reason: "not_approved", count: 1 }] });
      await db.PullRequestApproval.create({ project: new Types.ObjectId(projectId), pullRequest: "github.com/acme/app#7", url: `${REPO}/pull/7`, commit: "sha7", baseBranch: "main", user: new Types.ObjectId(adminId), approvedAt: new Date() } as never);
      expect(await stopped()).toMatchObject({ stopped: 0 });
      await db.Task.updateMany({ project: projectId }, { $set: { "linkedPRs.0.headSha": "pushed" } });
      expect(await stopped()).toMatchObject({ stopped: 1, reasons: [{ reason: "approval_out_of_date", count: 1 }] });
    });

    it("finds an approval given before its repository was renamed, by the commit", async () => {
      const head = "c".repeat(40);
      await task({ linkedPRs: [link({ headSha: head })] });
      await db.PullRequestApproval.create({ project: new Types.ObjectId(projectId), pullRequest: "github.com/acme/before#7", url: "https://github.com/acme/before/pull/7", commit: head, baseBranch: "main", user: new Types.ObjectId(adminId), approvedAt: new Date() } as never);
      expect((await ask("owner", { columnRules: [{ ...MERGED, rule: "approved" }] })).answer.columns[0].stopped).toBe(0);
    });

    it("gives the reason a move gives for a task with no merge request on GitLab, which only a sync links", async () => {
      const { encryptSecret } = await import("./encryption");
      await board([MERGED], { repositoryUrl: "https://gitlab.com/acme/app", gitlabToken: encryptSecret("glpat", db.organisation), githubToken: "" });
      const ids = [await task(), await task({ linkedPRs: [link({ provider: "gitlab", url: "https://gitlab.com/acme/other/-/merge_requests/7" })] })];
      const { answer } = await ask("owner", { columnRules: [MERGED] });
      const moved = [(await move(ids[0], "admin")).body, (await move(ids[1], "admin")).body].map(({ ruleConflict }) => ruleConflict!.missing[0].reason);
      expect(moved).toEqual(["unread", "other_repository"]);
      expect(answer.columns[0].reasons.map(({ reason }) => reason).sort()).toEqual([...moved].sort());
    });

    it("gives the reason a move gives where the host of a pull request has no token", async () => {
      const { encryptSecret } = await import("./encryption");
      const onGitlab = link({ provider: "gitlab", state: "open", url: "https://gitlab.com/acme/app/-/merge_requests/7" });
      const both = { repositories: [{ url: REPO }, { url: "https://gitlab.com/acme/app" }] };
      const reasons = async (over: object, linkedPRs: object[]) => {
        await board([MERGED], over);
        const id = await task({ linkedPRs });
        const { answer } = await ask("owner", { columnRules: [MERGED] });
        return [answer.columns[0].reasons[0].reason, (await move(id, "admin")).body.ruleConflict!.missing[0].reason];
      };
      expect(await reasons({ githubToken: "" }, [])).toEqual(["unread", "unread"]);
      expect(await reasons({ githubToken: "" }, [link({ state: "open" })])).toEqual(["unread", "unread"]);
      expect(await reasons({ ...both, gitlabToken: "" }, [onGitlab])).toEqual(["unread", "unread"]);
      expect((await reasons({ ...both, githubToken: "", gitlabToken: encryptSecret("glpat", db.organisation) }, [onGitlab]))[0]).toBe("not_merged");
    });

    it("is for whoever may set the rules, a connection of theirs included, and refuses a rule the board cannot have", async () => {
      expect((await ask("member", { columnRules: [MERGED] })).status).toBe(403);
      expect((await ask("adminToken", { columnRules: [MERGED] })).status).toBe(200);
      expect(await ask("owner", { columnRules: [{ ...MERGED, categories: ["gone"] }] })).toMatchObject({ status: 400, answer: { error: 'columnRules names a category this board does not have: "gone"' } });
    });
  });

  it("moves a merged task into a done column on a repository sync only when that column's rules are met", async () => {
    const { syncGithubPullRequests } = await import("./github-sync");
    const columns = COLUMNS.map((column) => (column.id === "ready_to_test" ? { ...column, role: "done" } : column));
    const [merged, ci, checklist] = [MERGED, CI, CHECKLIST].map((rule) => ({ ...rule, column: "ready_to_test" }));
    const cases: [IColumnRule[], Partial<Pull>, string][] = [
      [[], {}, "ready_to_test"],
      [[merged], {}, "ready_to_test"],
      [[merged, ci], {}, "ready_to_test"],
      [[merged], { base: "playground" }, "in_review"],
      [[merged, ci], { check: "failure" }, "in_review"],
      [[merged, checklist], {}, "in_review"],
    ];
    for (const [rules, over, landsIn] of cases) {
      await board(rules, { columns });
      const id = await task({ checklist: [{ text: "One", done: false }] });
      const project = (await db.Project.findById(projectId).lean())!;
      github.pulls.set(5, { number: 5, merged: true, title: `feat: it (${project.key}-1)`, ...over });
      await syncGithubPullRequests(db, project as never, adminId);
      expect(await stored(id)).toMatchObject({ status: landsIn, linkedPRs: [{ number: 5 }] });
    }
  });

  it("does not move it on a sync while a newer run may have replaced the pass that is stored (BP-1318)", async () => {
    const { syncGithubPullRequests } = await import("./github-sync");
    const columns = COLUMNS.map((column) => (column.id === "ready_to_test" ? { ...column, role: "done" } : column));
    github.required = ["gate"];
    for (const [workflows, landsIn] of [[502, "in_review"], [{ 30: 1, 31: 2 }, "ready_to_test"]] as const) {
      await board([{ ...CI, column: "ready_to_test" }], { columns });
      const project = (await db.Project.findById(projectId).lean())!;
      const title = `feat: it (${project.key}-1)`;
      const mergedAt = new Date();
      github.workflows = workflows;
      github.pulls.set(5, { number: 5, merged: true, mergedAt, title, runs: [[30, "unit", "success"], [30, "gate", "success"], [31, "unit", null]] });
      const id = await task({ linkedPRs: [link({ number: 5, url: `${REPO}/pull/5`, headSha: "sha5", mergedAt, ciReadAt: null })] });
      await syncGithubPullRequests(db, project as never, adminId);
      expect(await stored(id)).toMatchObject({ status: landsIn, linkedPRs: [{ ci: "success", ciPassed: true }] });
    }
  });

  it.each([403, 502])("does not move it on a person's sync after the merge, when the pass stored before it was doubted: %s (BP-1318)", async (status) => {
    const { syncGithubPullRequests } = await import("./github-sync");
    const { encryptSecret } = await import("./encryption");
    const columns = COLUMNS.map((column) => (column.id === "ready_to_test" ? { ...column, role: "done" } : column));
    await board([{ ...CI, column: "ready_to_test" }], { columns });
    await db.Project.updateOne({ _id: projectId }, { $set: { githubToken: encryptSecret(`ghp_${projectId}`, db.organisation) } });
    const project = (await db.Project.findById(projectId).lean())!;
    const pull: Pull = { number: 5, title: `feat: it (${project.key}-1)`, runs: [[40, "unit", "success"], [40, "gate", "success"]] };
    github.required = ["gate"];
    github.workflows = status;
    github.pulls.set(5, pull);
    const id = await task();
    const link = async () => (await stored(id)).linkedPRs![0];
    await syncGithubPullRequests(db, project as never, null);
    expect(await link()).toMatchObject({ ci: "success", ciPassed: true, ciDoubted: false });

    const later: Pull = { ...pull, runs: [...pull.runs!, [41, "unit", null]] };
    github.pulls.set(5, later);
    await syncGithubPullRequests(db, project as never, null);
    expect(await link()).toMatchObject({ ci: "success", ciPassed: true, ciDoubted: true });

    github.pulls.set(5, { ...later, merged: true, mergedAt: new Date() });
    for (let sync = 0; sync < 2; sync++) {
      await syncGithubPullRequests(db, project as never, adminId);
      expect(await stored(id)).toMatchObject({ status: "in_review", linkedPRs: [{ state: "merged", ciDoubted: true }] });
    }
    github.workflows = { 40: 1, 41: 2 };
    await syncGithubPullRequests(db, project as never, adminId);
    expect(await stored(id)).toMatchObject({ status: "ready_to_test", linkedPRs: [{ state: "merged", ciPassed: true, ciDoubted: false }] });
  });

  it.each([403, 502])("does not move it on a person's first sync after the merge, when nobody had read the newer run before: %s (BP-1318)", async (status) => {
    const { syncGithubPullRequests } = await import("./github-sync");
    const columns = COLUMNS.map((column) => (column.id === "ready_to_test" ? { ...column, role: "done" } : column));
    github.required = ["gate"];
    github.workflows = status;
    const mergedAt = new Date();
    for (const [rule, landsIn] of [[CI, "in_review"], [MERGED, "ready_to_test"]] as const) {
      await board([{ ...rule, column: "ready_to_test" }], { columns });
      const project = (await db.Project.findById(projectId).lean())!;
      github.pulls.set(5, { number: 5, merged: true, mergedAt, title: `feat: it (${project.key}-1)`, runs: [[60, "unit", "success"], [60, "gate", "success"], [61, "unit", null]] });
      const id = await task({ linkedPRs: [link({ number: 5, url: `${REPO}/pull/5`, state: "open", headSha: "sha5", ciReadAt: new Date(mergedAt.getTime() - 60_000) })] });
      await syncGithubPullRequests(db, project as never, adminId);
      expect((await stored(id)).status).toBe(landsIn);
    }
  });

  it.each([403, 502])("asks again about a merge it first read while GitHub did not say which run counts: %s (BP-1318)", async (status) => {
    const { syncGithubPullRequests } = await import("./github-sync");
    const project = (await db.Project.findById(projectId).lean())!;
    github.required = ["gate"];
    github.workflows = status;
    github.pulls.set(5, { number: 5, merged: true, mergedAt: new Date(), title: `feat: it (${project.key}-1)`, runs: [[70, "unit", "success"], [70, "gate", "success"], [71, "unit", null]] });
    const id = await task();
    await syncGithubPullRequests(db, project as never, null);
    expect((await stored(id)).linkedPRs).toMatchObject([{ state: "merged", ci: "unknown", ciPassed: false }]);
    github.workflows = { 70: 1, 71: 2 };
    await syncGithubPullRequests(db, project as never, adminId);
    expect((await stored(id)).linkedPRs).toMatchObject([{ state: "merged", ci: "success", ciPassed: true, ciDoubted: false }]);
  });

  it.each([
    ["a pass", { ci: "success", ciPassed: true }, [[null, 1], [null, 0], [ADMIN, 0]]],
    ["a failure", { ci: "failure", ciPassed: false }, [[null, 0], [ADMIN, 1], [ADMIN, 0]]],
  ] as const)("reads %s from before the merge once more, a failure for a person's sync only (BP-1318, BP-1340)", async (_what, said, rounds) => {
    const { syncGithubPullRequests } = await import("./github-sync");
    const columns = COLUMNS.map((column) => (column.id === "ready_to_test" ? { ...column, role: "done" } : column));
    await board([{ ...CI, column: "ready_to_test" }], { columns });
    const project = (await db.Project.findById(projectId).lean())!;
    github.required = ["gate"];
    const mergedAt = new Date();
    const pull: Pull = { number: 5, merged: true, mergedAt, title: `feat: it (${project.key}-1)`, runs: [[80, "gate", "success"]] };
    github.pulls.set(5, pull);
    const before = link({ number: 5, url: `${REPO}/pull/5`, state: "open", headSha: "sha5", ciReadAt: new Date(mergedAt.getTime() - 60_000), ...said });
    await task({ linkedPRs: [before] });
    for (const [who, reads] of rounds) {
      github.calls.length = 0;
      await syncGithubPullRequests(db, project as never, who && adminId);
      expect(github.calls.filter((path) => path.includes("/commits/sha5/check-runs"))).toHaveLength(reads);
    }
  });

  describe("a merge the background sync stored after CI was read (BP-1340)", () => {
    const merge = async (over: Partial<Pull> = {}) => {
      const { syncGithubPullRequests } = await import("./github-sync");
      const { encryptSecret } = await import("./encryption");
      await board([MERGED, CI]);
      await db.Project.updateOne({ _id: projectId }, { $set: { githubToken: encryptSecret(`ghp_${projectId}`, db.organisation) } });
      const project = (await db.Project.findById(projectId).lean())!;
      const mergedAt = new Date();
      github.pulls.set(7, { number: 7, merged: true, mergedAt, title: `feat: it (${project.key}-1)`, ...over });
      const id = await task({ linkedPRs: [link({ state: "open", ciReadAt: new Date(mergedAt.getTime() - 60_000) })] });
      const sync = () => syncGithubPullRequests(db, project as never, null);
      await sync();
      return { id, sync };
    };

    it.each(["admin", "adminToken"] as Who[])("does not let %s in on the older green when the newest run is red", async (who) => {
      const { id } = await merge({ check: "failure" });
      const answer = await move(id, who);
      refusedFor(answer, "ci:ci_failed");
      expect(await stored(id)).toMatchObject({ status: "in_review", linkedPRs: [{ state: "merged", ci: "failure" }] });
    });

    it("lets a task in whose newest run is green, and asks GitHub nothing more", async () => {
      const { id } = await merge();
      github.calls.length = 0;
      expect((await move(id, "adminToken")).status).toBe(200);
      expect(github.calls).toEqual([]);
    });

    it.each([502, 403])("refuses while CI cannot be read, says so, and lets the task in once it can: %s", async (status) => {
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      github.ci = status;
      const { id } = await merge();
      expect((await stored(id)).linkedPRs).toMatchObject([{ state: "merged", ci: "success", ciDoubted: true }]);
      const answer = await move(id, "admin");
      refusedFor(answer, "ci:unread");
      expect(answer.body.error).toContain("what CI says about its pull request #7 is not known");
      expect(answer.body.ruleConflict?.unread).toBeTruthy();

      github.ci = 200;
      expect((await move(id, "admin")).status).toBe(200);
      warned.mockRestore();
    });

    it("asks in the move itself when the sync could not, and refuses on the red it finds", async () => {
      github.ci = 502;
      const { id } = await merge({ check: "failure" });
      github.ci = 200;
      refusedFor(await move(id, "adminToken"), "ci:ci_failed");
    });

    it.each([["success", 200], ["failure", 409]] as const)("judges by a workflow that started after the merge once it ends: %s", async (conclusion, status) => {
      const { id, sync } = await merge({ check: "running" });
      refusedFor(await move(id, "adminToken"), "ci:ci_running");
      (github.pulls.get(7) as Pull).check = conclusion;
      await sync();
      github.calls.length = 0;
      const answer = await move(id, "adminToken");
      expect(answer.status).toBe(status);
      if (status === 409) refusedFor(answer, "ci:ci_failed");
      else expect(github.calls).toEqual([]);
    });

    it("moves the task on by a person's sync once the build that was going has ended", async () => {
      const { syncGithubPullRequests } = await import("./github-sync");
      const { id } = await merge({ check: "running" });
      const columns = COLUMNS.map((column) => (column.id === "ready_to_test" ? { ...column, role: "done" } : column));
      await db.Project.updateOne({ _id: projectId }, { $set: { columns, columnRules: [{ ...CI, column: "ready_to_test" }] } });
      const sync = async () => syncGithubPullRequests(db, (await db.Project.findById(projectId).lean()) as never, adminId);
      await sync();
      expect((await stored(id)).status).toBe("in_review");
      (github.pulls.get(7) as Pull).check = "success";
      await sync();
      expect((await stored(id)).status).toBe("ready_to_test");
    });

    it("does not let a task in on a green an older version stored, when the cap left no room to read it", async () => {
      const { id, sync } = await merge({ check: "failure" });
      const { key } = (await db.Project.findById(projectId).lean())!;
      await db.Task.updateOne({ _id: id }, { $set: { linkedPRs: [link({ mergedAt: (github.pulls.get(7) as Pull).mergedAt, ciReadAt: new Date(Date.now() - 600_000) })] } });
      for (let number = 20; number < 40; number++) {
        await task();
        github.pulls.set(number, { number, title: `feat: it (${key}-${number - 18})`, at: "2027-01-01T12:00:00Z" });
      }
      await sync();
      expect((await stored(id)).linkedPRs).toMatchObject([{ state: "merged", ci: "success", ciDoubted: true }]);
      refusedFor(await move(id, "adminToken"), "ci:ci_failed");
    });

    it("takes turns where a required check has not reported, without the task reading as edited", async () => {
      github.required = ["gate"];
      const { id, sync } = await merge();
      const { key } = (await db.Project.findById(projectId).lean())!;
      const other = await task();
      github.pulls.set(8, { number: 8, merged: true, mergedAt: new Date(), title: `feat: it (${key}-2)` });
      await sync();
      const before = await Promise.all([id, other].map(stored));
      const asked: string[] = [];
      for (let i = 0; i < 4; i++) {
        github.calls.length = 0;
        await sync();
        asked.push(...github.calls.filter((path) => path.endsWith("/check-runs")).map((path) => /sha\d/.exec(path)![0]));
      }
      expect(asked).toHaveLength(4);
      expect(new Set(asked.slice(0, 2))).toEqual(new Set(["sha7", "sha8"]));
      expect(asked.slice(2)).toEqual(asked.slice(0, 2));
      const after = await Promise.all([id, other].map(stored));
      expect(after.map(({ updatedAt }) => updatedAt)).toEqual(before.map(({ updatedAt }) => updatedAt));
    });

    it("makes the same requests as before for what did not change", async () => {
      const { sync } = await merge();
      github.calls.length = 0;
      await sync();
      expect(github.calls.filter((path) => !path.endsWith("/pulls"))).toEqual([]);
    });
  });

  it("asks by itself about only the latest merge whose pass is doubted, and a person's sync about each (BP-1318)", async () => {
    const { syncGithubPullRequests } = await import("./github-sync");
    const project = (await db.Project.findById(projectId).lean())!;
    github.required = ["gate"];
    github.workflows = 502;
    for (const number of [5, 6]) {
      const mergedAt = new Date(Date.now() - 60_000 * (10 - number));
      github.pulls.set(number, { number, merged: true, mergedAt, title: `feat: it (${project.key}-${number - 4})`, runs: [[50, "unit", "success"], [50, "gate", "success"], [51, "unit", null]] });
      await task({ linkedPRs: [link({ number, url: `${REPO}/pull/${number}`, headSha: `sha${number}`, mergedAt, ciReadAt: mergedAt, ciDoubted: true })] });
    }
    const read = () => github.calls.splice(0).flatMap((path) => /commits\/(sha\d)\/check-runs/.exec(path)?.[1] ?? []).sort();
    await syncGithubPullRequests(db, project as never, null);
    expect(read()).toEqual(["sha6"]);
    await syncGithubPullRequests(db, project as never, adminId);
    expect(read()).toEqual(["sha5", "sha6"]);
  });

  it("moves it on a sync of a repository renamed on GitHub, and not when a criterion is unticked before the write", async () => {
    const { syncGithubPullRequests } = await import("./github-sync");
    const { Task } = await import("@/models/task");
    const columns = COLUMNS.map((column) => (column.id === "ready_to_test" ? { ...column, role: "done" } : column));
    github.repositories = { "acme/app": "acme/renamed" };
    for (const [unticked, landsIn] of [[false, "ready_to_test"], [true, "in_review"]] as const) {
      await board([MERGED, CHECKLIST].map((rule) => ({ ...rule, column: "ready_to_test" })), { columns });
      const id = await task({ checklist: [{ text: "One", done: true }] });
      const project = (await db.Project.findById(projectId).lean())!;
      github.pulls.set(5, { number: 5, merged: true, title: `feat: it (${project.key}-1)` });
      const real = Task.updateOne.bind(Task);
      const spy = vi.spyOn(Task, "updateOne").mockImplementation(((...args: Parameters<typeof real>) => {
        const query = real(...args);
        if (!unticked || (args[1] as { $set?: { status?: string } })?.$set?.status !== "ready_to_test") return query;
        const exec = query.exec.bind(query);
        query.exec = (async () => { await Task.collection.updateOne({ _id: new Types.ObjectId(id) }, { $set: { "checklist.0.done": false } }); return exec(); }) as never;
        return query;
      }) as never);
      await syncGithubPullRequests(db, project as never, adminId);
      spy.mockRestore();
      expect(await stored(id)).toMatchObject({ status: landsIn, checklist: [{ done: !unticked }] });
    }
  });

  it("costs no query of its own, without rules or with rules that are met", async () => {
    const measure = async (over: Record<string, unknown>) => {
      const calls: string[] = [];
      const [one, two] = [await task(over), await task(over)];
      mongoose.set("debug", (collection: string, method: string) => void (/^(projects|tasks)$/.test(collection) && calls.push(`${collection}.${method}`)));
      const counted = async (run: () => Promise<Answer>, status: number) => {
        calls.length = 0;
        expect((await run()).status).toBe(status);
        return [...calls].sort().join(" ");
      };
      try {
        return [
          await counted(() => move(one, "admin"), 200),
          await counted(() => save(two, "admin", { status: "done" }), 200),
          await counted(() => create("admin", { status: "done", category: "docs" }), 201),
        ];
      } finally {
        mongoose.set("debug", false);
      }
    };
    const ruled = await measure({ linkedPRs: [link()] });
    await board(undefined);
    const plain = await measure({});
    expect(plain.map((calls) => calls.split(" ").length)).toEqual([10, 16, 7]);
    expect(ruled).toEqual(plain);
    expect(github.calls).toEqual([]);
  });
});
