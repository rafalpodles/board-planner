import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import mongoose, { Types } from "mongoose";
import type { ActivityAction, ApiTask, IColumnRule, ILinkedPR, RuleConflict } from "@/types";

// Real routes, credentials and database; only GitHub and GitLab are played. The unit job has no mongod:
// MONGODB_INTEGRATION_URI=mongodb://127.0.0.1:27017/db_integration npx vitest run src/lib/approval.integration.test.ts
const uri = process.env.MONGODB_INTEGRATION_URI?.replace(/\/([^/?]*)(\?|$)/, "/approval_integration$2");
if (uri) {
  process.env.MONGODB_URI = uri;
  process.env.ENCRYPTION_KEY = "ab".repeat(32);
}

interface Change {
  head: string;
  state?: "open" | "closed";
  merged?: boolean;
  title?: string;
  base?: string;
}

const host = vi.hoisted(() => ({
  changes: new Map<string, unknown>(),
  calls: [] as string[],
  down: false,
  refusing: 0,
  spent: false,
  site: "https://gitlab.com",
  reading: null as null | (() => Promise<void>),
  answering: null as null | ((path: string) => Promise<void>),
}));

const AT = "2027-01-01T10:00:00Z";
vi.mock("@/lib/safe-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/safe-fetch")>()),
  safeFetch: async (url: string) => {
    const { pathname } = new URL(url);
    host.calls.push(pathname);
    if (host.down) throw new Error("connect ECONNREFUSED");
    if (host.refusing) return new Response("{}", { status: host.refusing, headers: host.spent ? { "x-ratelimit-remaining": "0" } : {} });
    await host.reading?.();
    const json = async (body: unknown) => {
      const sent = JSON.stringify(body);
      await host.answering?.(pathname);
      return new Response(sent, { status: 200, headers: { "content-type": "application/json" } });
    };
    const github = /^\/repos\/(.+)\/pulls\/(\d+)$/.exec(pathname);
    const gitlab = /^\/api\/v4\/projects\/([^/]+)\/merge_requests(?:\/(\d+))?$/.exec(pathname);
    const mergeRequest = (path: string, iid: string) => {
      const change = host.changes.get(`${path}#${iid}`) as Change;
      return {
        iid: Number(iid), title: "A change (G001-1)", web_url: `${host.site}/${path}/-/merge_requests/${iid}`, sha: change.head, source_branch: "branch", target_branch: change.base ?? "main",
        state: change.merged ? "merged" : change.state === "closed" ? "closed" : "opened", merged_at: change.merged ? AT : null, updated_at: AT, draft: false,
      };
    };
    const pullRequest = (path: string, number: string) => {
      const change = host.changes.get(`${path}#${number}`) as Change;
      return {
        number: Number(number), title: change.title ?? "A change", html_url: `https://github.com/${path}/pull/${number}`, draft: false, updated_at: AT, created_at: AT,
        state: change.merged ? "closed" : (change.state ?? "open"), merged_at: change.merged ? AT : null, head: { ref: "branch", sha: change.head }, base: { ref: change.base ?? "main" }, user: { login: "maya" },
      };
    };
    if (github) {
      if (!host.changes.has(`${github[1]}#${github[2]}`)) return new Response("{}", { status: 404 });
      return json(pullRequest(github[1], github[2]));
    }
    if (gitlab) {
      const path = decodeURIComponent(gitlab[1]);
      if (gitlab[2]) return json(mergeRequest(path, gitlab[2]));
      return json([...host.changes.keys()].filter((key) => key.startsWith(`${path}#`)).map((key) => mergeRequest(path, key.split("#")[1])));
    }
    if (pathname.endsWith("/pulls")) {
      const pulls = [...host.changes.keys()].filter((key) => key.startsWith("acme/app#")).map((key) => pullRequest("acme/app", key.split("#")[1]));
      return json(pulls.filter(({ state }) => (state === "open") === url.includes("state=open")));
    }
    if (pathname.endsWith("/check-runs")) return json({ total_count: 0, check_runs: [] });
    return json({ state: "pending", statuses: [], total_count: 0 });
  },
}));
vi.mock("@/lib/webhooks", () => ({ dispatchWebhooks: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ dispatchNotifications: vi.fn() }));

const REPO = "https://github.com/acme/app";
const URL7 = `${REPO}/pull/7`;
const [A, B, C] = ["a", "b", "c"].map((letter) => letter.repeat(40));
const COLUMNS = [
  ["todo", "To Do", "approved"],
  ["in_review", "In Review", "review"],
  ["ready_to_test", "Released", "done"],
  ["done", "Done", "done"],
].map(([id, label, role], order) => ({ id, label, role, order, color: "#123456", triggersPmReview: false }));
const APPROVED: IColumnRule = { column: "done", rule: "approved", categories: ["feature"] };
const MERGED: IColumnRule = { column: "done", rule: "merged", categories: ["feature"] };

type Who = "admin" | "member" | "commenter" | "outsider" | "adminToken" | "worker" | "oauth";
type Answer = { status: number; body: ApiTask & { asOfLastSync?: boolean; error?: string; commit?: string; reason?: string; ruleConflict?: RuleConflict } };
type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

describe.skipIf(!uri)("a person's approval of a pull request, through the real routes on a real mongod (BP-1290)", () => {
  const headers = {} as Record<Who, Record<string, string>>;
  const ids = {} as Record<string, Types.ObjectId>;
  let db: import("./db-scope").ScopedDb;
  let projectId: string;
  let number = 0;
  const routes = {} as Record<"approval" | "status" | "task" | "project" | "gitlab" | "import", Record<string, Handler>>;

  beforeAll(async () => {
    const { connectDB } = await import("./db");
    await connectDB();
    await mongoose.connection.db!.dropDatabase();
    db = (await import("./db-scope")).scopedToDefaultOrganisation();
    await (await import("@/models/pullRequestApproval")).PullRequestApproval.syncIndexes();
    Object.assign(routes, {
      approval: await import("@/app/api/projects/[projectId]/tasks/[taskId]/approval/route"),
      status: await import("@/app/api/projects/[projectId]/tasks/[taskId]/status/route"),
      task: await import("@/app/api/projects/[projectId]/tasks/[taskId]/route"),
      project: await import("@/app/api/projects/[projectId]/route"),
      import: await import("@/app/api/projects/[projectId]/import/route"),
      gitlab: await import("@/app/api/projects/[projectId]/gitlab/sync/route"),
    });
    const { createSession } = await import("./session");
    const password = await bcrypt.hash("not used here", 4);
    for (const who of ["admin", "member", "commenter", "outsider"] as const) {
      const user = await db.User.create({ username: who, password, fullName: `The ${who}`, email: "", role: who === "admin" ? "admin" : "member" });
      ids[who] = user._id;
      const { token } = await createSession({ userId: user._id, organisation: db.organisation as never });
      headers[who] = { cookie: `__Host-bp_session=${token}`, "sec-fetch-site": "same-origin" };
    }
    const secret = `cp_admin000${"x".repeat(20)}`;
    await db.ApiToken.create({ user: ids.admin, name: "admin", prefix: secret.slice(0, 11), tokenHash: await bcrypt.hash(secret, 4) });
    headers.adminToken = { authorization: `Bearer ${secret}` };
    const { createHash } = await import("node:crypto");
    const oauth = `cpat_${"y".repeat(40)}`;
    await db.OAuthClient.create({ clientId: "client", clientName: "An agent", redirectUris: ["http://127.0.0.1/callback"] } as never);
    await db.OAuthToken.create({
      user: ids.admin, clientId: "client", accessTokenHash: createHash("sha256").update(oauth).digest("hex"), refreshTokenHash: "r", accessExpiresAt: new Date(Date.now() + 3_600_000), refreshExpiresAt: new Date(Date.now() + 3_600_000), scope: "mcp",
    } as never);
    headers.oauth = { authorization: `Bearer ${oauth}` };
    const machine = await db.User.create({ username: "machine-1", password, fullName: "Machine", email: "", role: "member", kind: "machine" });
    const worker = await db.Worker.create({
      name: "laptop", protocolVersion: 1, credentialHash: await bcrypt.hash("secret", 4), owner: ids.admin, identity: machine._id, repos: [{ remote: REPO, path: "/x" }], lastSeenAt: new Date(),
    });
    headers.worker = { authorization: "Bearer secret", "x-worker-id": String(worker._id) };
  }, 60_000);

  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase();
    await mongoose.disconnect();
  });

  async function board(over: object = {}) {
    const { encryptSecret } = await import("./encryption");
    const project = await db.Project.create({
      key: `G${String(++number).padStart(3, "0")}`, name: "Board", owner: ids.admin, createdBy: ids.admin, repositoryUrl: REPO, columns: COLUMNS, githubToken: encryptSecret("ghp_x", db.organisation),
      categories: [{ name: "feature", color: "#111111" }], worker: { enabled: true, policy: { baseBranch: "main" } }, taskCounter: 0, columnRules: [APPROVED], ...over,
    } as never);
    projectId = String(project._id);
    await db.Grant.create({ subject: ids.member, relation: "member", object: project._id });
    await db.Grant.create({ subject: ids.commenter, relation: "commenter", object: project._id });
  }

  beforeEach(async () => {
    host.changes.clear();
    host.calls.length = 0;
    host.down = false;
    host.refusing = 0;
    host.spent = false;
    host.site = "https://gitlab.com";
    host.reading = null;
    host.answering = null;
    host.changes.set("acme/app#7", { head: A });
    await board();
  });

  const link = (over: Partial<ILinkedPR> = {}) => ({
    provider: "github", number: 7, title: "A change", url: URL7, state: "open", baseBranch: "main", headSha: A, draft: false, ci: "none", ciPassed: false, updatedAt: new Date(AT), ...over,
  });
  async function task(...linkedPRs: object[]) {
    const { taskCounter } = (await db.Project.findOneAndUpdate({ _id: projectId }, { $inc: { taskCounter: 1 } }, { returnDocument: "after" }))!;
    const made = await db.Task.create({
      project: new Types.ObjectId(projectId), taskNumber: taskCounter, title: "A task", description: "", status: "in_review", category: "feature", createdBy: ids.admin, linkedPRs: linkedPRs.length > 0 ? linkedPRs : [link()],
    } as never);
    return String(made._id);
  }
  const rows = async (id: string, ...actions: ActivityAction[]) =>
    (await db.ActivityLog.find({ task: id, action: { $in: actions.length > 0 ? actions : ["approval_given", "approval_withdrawn"] } }).sort({ createdAt: 1, _id: 1 }).lean()).map(({ action, oldValue, newValue, user }) => ({ action, oldValue, newValue, user: String(user) }));
  async function call(handler: Handler, who: Who, method: string, body: unknown, params: Record<string, string> = {}): Promise<Answer> {
    const answer = await handler(
      new Request("https://board.example/api", { method, headers: { "content-type": "application/json", ...headers[who] }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
      { params: Promise.resolve({ projectId, ...params }) }
    );
    return { status: answer.status, body: await answer.json() };
  }
  const approve = (id: string, who: Who = "member", commit: unknown = A, url: unknown = URL7, baseBranch: unknown = "main") =>
    call(routes.approval.POST, who, "POST", { url, commit, baseBranch }, { taskId: id });
  const saw = async (id: string, url = URL7) => (await call(routes.task.GET, "admin", "GET", undefined, { taskId: id })).body.approvals?.find((one) => one.url === url)?.at ?? AT;
  const withdraw = async (id: string, who: Who = "member", commit: unknown = A, url = URL7, at?: unknown) =>
    call(routes.approval.DELETE, who, "DELETE", { url, commit, at: at ?? (await saw(id, url)) }, { taskId: id });
  const read = async (id: string, who: Who = "member") => (await call(routes.task.GET, who, "GET", undefined, { taskId: id })).body.approvals;
  const move = (id: string, who: Who = "member", body: object = {}) => call(routes.status.PATCH, who, "PATCH", { status: "done", ...body }, { taskId: id });
  const missing = ({ status, body }: Answer) => [status, ...(body.ruleConflict?.missing ?? []).map(({ rule, reason }) => `${rule}:${reason}`)];
  const push = (head: string, more: Partial<Change> = {}) => host.changes.set("acme/app#7", { head, ...more });
  const sync = (head: string, over: object = {}) => db.Task.updateMany({ project: projectId, "linkedPRs.url": URL7 }, { $set: { "linkedPRs.$.headSha": head, ...over } });

  async function onGitlab(over: object = {}) {
    const { encryptSecret } = await import("./encryption");
    await board({ repositoryUrl: "https://gitlab.com/acme/app", githubToken: "", gitlabToken: encryptSecret("glpat", db.organisation), ...over });
  }
  async function spendTheBoards() {
    const { BOARD_READS } = await import("./rule-evidence");
    const { RateLimit } = await import("@/models/rateLimit");
    await RateLimit.updateOne({ _id: `rule-reread:${projectId}` }, { $set: { count: BOARD_READS, resetAt: new Date(Date.now() + 540_000) } }, { upsert: true });
  }

  describe("giving and withdrawing one", () => {
    it("names the person, the time and the commit, to everybody who reads the task", async () => {
      const id = await task();
      expect(await read(id)).toEqual([]);
      const from = Date.now();
      expect((await approve(id)).status).toBe(200);
      const [approval] = (await read(id, "commenter"))!;
      expect(approval).toMatchObject({ url: URL7, commit: A, outOfDate: false, by: { username: "member", fullName: "The member" } });
      expect(new Date(approval.at).getTime()).toBeGreaterThanOrEqual(from);
      expect(await db.PullRequestApproval.findOne({ project: projectId }).lean()).toMatchObject({ pullRequest: "github.com/acme/app#7", url: URL7, commit: A });
    });

    it.each(["adminToken", "oauth", "worker"] as Who[])("is refused to %s with 403, given or withdrawn, and writes nothing", async (who) => {
      const id = await task();
      expect(await approve(id, who)).toMatchObject({ status: 403, body: { error: expect.stringMatching(/Only a person signed in/) } });
      expect(await read(id)).toEqual([]);
      await approve(id);
      expect(await withdraw(id, who)).toMatchObject({ status: 403, body: { error: expect.stringMatching(/Only a person signed in/) } });
      expect(await read(id)).toHaveLength(1);
      expect(await rows(id)).toHaveLength(1);
    });

    it.each(["commenter", "outsider"] as Who[])("is refused to a %s, who may not move the task", async (who) => {
      const id = await task();
      expect((await approve(id, who)).status).toBe(403);
      await approve(id);
      expect((await withdraw(id, who)).status).toBe(403);
      expect(await read(id)).toHaveLength(1);
    });

    it("is open to somebody who may move only their own tasks, on those", async () => {
      const role = await db.Role.create({ name: "Contractor", nameKey: "contractor", permissions: ["project.read", "task.edit.assigned"], basedOn: "commenter", createdBy: null });
      await db.Grant.updateOne({ object: new Types.ObjectId(projectId), subject: ids.commenter }, { $set: { relation: String(role._id) } });
      const id = await task();
      expect((await approve(id, "commenter")).status).toBe(403);
      await db.Task.updateOne({ _id: id }, { $set: { assignee: ids.commenter } });
      expect((await approve(id, "commenter")).status).toBe(200);
    });

    it("keeps both in the history, with who did which", async () => {
      const id = await task();
      await approve(id, "member");
      expect((await withdraw(id, "admin")).body.approvals).toEqual([]);
      expect(await read(id)).toEqual([]);
      expect(await rows(id)).toEqual([
        { action: "approval_given", oldValue: `${A} main`, newValue: URL7, user: String(ids.member) },
        { action: "approval_withdrawn", oldValue: `${A} main`, newValue: URL7, user: String(ids.admin) },
      ]);
      expect((await withdraw(id)).status).toBe(404);
      expect(await rows(id)).toHaveLength(2);
    });

    it("is one for each pull request: a second person at the same commit leaves the first, at a later one replaces it", async () => {
      const id = await task();
      await approve(id, "member");
      expect(await approve(id, "admin")).toMatchObject({ status: 200, body: { approvals: [{ by: { username: "member" } }] } });
      expect(await rows(id)).toHaveLength(1);
      push(B);
      expect(await approve(id, "admin", B)).toMatchObject({ status: 200, body: { approvals: [{ commit: B, outOfDate: false, by: { username: "admin" } }] } });
      expect(await db.PullRequestApproval.countDocuments({ project: projectId })).toBe(1);
      expect(await rows(id)).toHaveLength(2);
    });

    it("is one when several people approve at the same moment", async () => {
      const id = await task();
      let waiting = 0;
      let open = () => {};
      const all = new Promise<void>((resolve) => (open = resolve));
      host.reading = async () => {
        if (++waiting === 4) open();
        await all;
      };
      const answers = await Promise.all((["member", "admin", "member", "admin"] as Who[]).map((who) => approve(id, who)));
      expect(answers.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
      expect(await db.PullRequestApproval.countDocuments({ project: projectId })).toBe(1);
      expect(await rows(id)).toHaveLength(1);
    });

    it.each([
      ["no commit", undefined, URL7, 400],
      ["a commit that is not text", { $ne: "" }, URL7, 400],
      ["an address that is not text", A, { $ne: "" }, 400],
      ["a pull request the task does not link", A, `${REPO}/pull/8`, 404],
    ])("refuses %s", async (_what, commit, url, status) => {
      const id = await task();
      expect((await call(routes.approval.POST, "member", "POST", { url, commit }, { taskId: id })).status).toBe(status);
      expect(await db.PullRequestApproval.countDocuments({ project: projectId })).toBe(0);
    });
  });

  describe("what an open board is told (BP-1248)", () => {
    const version = async () => (await db.Project.findById(projectId, "boardVersion").lean())!.boardVersion ?? 0;
    const head = async (id: string) => (await db.Task.findById(id).lean())!.linkedPRs![0].headSha;

    it("is one change for an approval given and one for it withdrawn", async () => {
      const id = await task();
      expect((await approve(id)).status).toBe(200);
      expect(await version()).toBe(1);
      expect((await withdraw(id)).status).toBe(200);
      expect(await version()).toBe(2);
    });

    it.each(["GitHub", "GitLab"])("is the commit %s named, though the approval is refused for it", async (site) => {
      if (site === "GitLab") await onGitlab();
      const url = site === "GitLab" ? "https://gitlab.com/acme/app/-/merge_requests/7" : URL7;
      const id = await task(link(site === "GitLab" ? { provider: "gitlab", url } : {}));
      push(B);
      expect((await approve(id, "member", A, url)).status).toBe(409);
      expect(await head(id)).toBe(B);
      expect(await version()).toBe(1);
    });

    it("is nothing when the approval is refused and nothing was read", async () => {
      const id = await task();
      host.down = true;
      expect((await approve(id, "member", B)).status).toBe(409);
      expect((await withdraw(id)).status).toBe(404);
      expect((await approve(id, "adminToken")).status).toBe(403);
      expect(await version()).toBe(0);
    });
  });

  describe("the commit the person saw", () => {
    it("is refused with 409 and the new one when the head has moved, though the board had not read it yet", async () => {
      const id = await task();
      push(B);
      const answer = await approve(id);
      expect(answer).toMatchObject({ status: 409, body: { commit: B } });
      expect(answer.body.error).toBe("New commits since. Nothing was approved.");
      expect(await read(id)).toEqual([]);
      expect((await db.Task.findById(id).lean())!.linkedPRs![0].headSha).toBe(B);
      expect((await approve(id, "member", B)).status).toBe(200);
    });

    it("is not one the client made up", async () => {
      const id = await task();
      expect(await approve(id, "member", C)).toMatchObject({ status: 409, body: { commit: A } });
    });

    it("is the one the board knows when GitHub does not answer", async () => {
      const id = await task();
      host.down = true;
      expect(await approve(id)).toMatchObject({ status: 200, body: { asOfLastSync: true, approvals: [{ commit: A }] } });
      expect(await approve(id, "member", B)).toMatchObject({ status: 409, body: { commit: A } });
      host.down = false;
      expect((await approve(id)).body).not.toHaveProperty("asOfLastSync");
    });

    it("is only read, and not approved, for a screen that had none to show", async () => {
      const [unread, known] = [await task(link({ headSha: null })), await task()];
      push(B);
      for (const id of [unread, known]) {
        expect(await approve(id, "member", null)).toEqual({ status: 200, body: { approvals: [], commit: B } });
        expect((await db.Task.findById(id).lean())!.linkedPRs![0].headSha).toBe(B);
        expect(await rows(id)).toEqual([]);
      }
      expect(await db.PullRequestApproval.countDocuments({ project: projectId })).toBe(0);
      expect((await approve(unread, "member", B)).body).toMatchObject({ approvals: [{ commit: B, outOfDate: false }] });
      host.down = true;
      expect((await approve(known, "member", null)).body).toMatchObject({ commit: B, asOfLastSync: true });
    });

    it("is not known for a reason that is said, with when to try again", async () => {
      const id = await task(link({ headSha: null }));
      const said = async () => {
        const { status, body } = await approve(id, "member", null);
        expect(status).toBe(409);
        return body.error;
      };
      host.down = true;
      expect(await said()).toBe("GitHub could not be read. Try again.");
      host.down = false;
      host.refusing = 401;
      expect(await said()).toBe("GitHub could not be read. Check Settings, Integrations.");
      for (const status of [429, 500, 503]) {
        host.refusing = status;
        expect(await said()).toBe("GitHub could not be read. Try again later.");
      }
      host.refusing = 403;
      host.spent = true;
      expect(await said()).toBe("GitHub could not be read. Try again later.");
      host.spent = false;
      expect(await said()).toBe("GitHub could not be read. Check Settings, Integrations.");
      host.refusing = 0;
      await spendTheBoards();
      expect(await said()).toMatch(/^GitHub was asked too often\. Try again in ([2-9]|10) minutes\.$/);
      const { RateLimit } = await import("@/models/rateLimit");
      await RateLimit.updateOne({ _id: `rule-reread:${projectId}` }, { $set: { resetAt: new Date(Date.now() + 20_000) } });
      expect(await said()).toMatch(/Try again in 1 minute\.$/);
      await RateLimit.deleteMany({});
      await db.Project.updateOne({ _id: projectId }, { $set: { githubToken: "" } });
      expect(await said()).toBe("GitHub could not be read. Check Settings, Integrations.");
      await onGitlab();
      const elsewhere = await task(link({ provider: "gitlab", url: "https://gitlab.com/acme/other/-/merge_requests/7", headSha: null }));
      expect((await approve(elsewhere, "member", null, "https://gitlab.com/acme/other/-/merge_requests/7")).body.error).toBe(
        "GitLab could not be read. Check Settings, Integrations."
      );
      expect(await db.PullRequestApproval.countDocuments({ project: projectId })).toBe(0);
    });

    it("is the whole of it: its first seven characters approve nothing and withdraw nothing", async () => {
      const id = await task();
      expect(await approve(id, "member", A.slice(0, 7))).toMatchObject({ status: 409, body: { commit: A } });
      expect(await read(id)).toEqual([]);
      await approve(id);
      expect(await withdraw(id, "member", A.slice(0, 7))).toMatchObject({ status: 409, body: { commit: A } });
      expect(await read(id)).toHaveLength(1);
    });

    it("may be that of a draft or a merged pull request, not of a closed one, whose approval can still be withdrawn", async () => {
      const draft = await task(link({ draft: true }));
      expect((await approve(draft)).status).toBe(200);
      push(A, { state: "closed" });
      expect(await approve(draft)).toMatchObject({ status: 409, body: { error: expect.stringMatching("It was closed without merging. Nothing was approved.") } });
      expect((await withdraw(draft)).status).toBe(200);
      push(A, { merged: true });
      expect((await approve(draft)).status).toBe(200);
    });
  });

  describe("withdrawing the one the person saw", () => {
    it("is refused with the one that stands now when somebody approved a later commit since", async () => {
      const id = await task();
      await approve(id);
      push(B);
      await approve(id, "admin", B);
      const answer = await withdraw(id);
      expect(answer).toMatchObject({ status: 409, body: { commit: B } });
      expect(answer.body.error).toBe("Somebody approved again. Nothing was withdrawn.");
      expect(await read(id)).toMatchObject([{ commit: B, by: { username: "admin" } }]);
      expect(await rows(id, "approval_withdrawn")).toEqual([]);
      expect((await withdraw(id, "member", B)).status).toBe(200);
    });

    it("is refused when the same commit was approved since for another branch, or withdrawn and approved again", async () => {
      const id = await task();
      await approve(id);
      const old = await saw(id);
      push(A, { base: "release" });
      await approve(id, "admin", A, URL7, "release");
      const answer = await withdraw(id, "member", A, URL7, old);
      expect(answer).toMatchObject({ status: 409, body: { error: "Somebody approved again. Nothing was withdrawn." } });
      expect(await read(id)).toMatchObject([{ commit: A, baseBranch: "release", by: { username: "admin" } }]);

      const older = await saw(id);
      expect((await withdraw(id, "admin")).status).toBe(200);
      await approve(id, "admin", A, URL7, "release");
      expect((await withdraw(id, "member", A, URL7, older)).status).toBe(409);
      expect(await read(id)).toHaveLength(1);
      expect(await rows(id, "approval_withdrawn")).toMatchObject([{ oldValue: `${A} release` }]);
    });

    it("takes with it the one it replaced under the repository's old name", async () => {
      const renamed = "https://github.com/acme/renamed/pull/7";
      const id = await task();
      await approve(id);
      await db.Task.updateOne({ _id: id }, { $set: { "linkedPRs.0.url": renamed, "linkedPRs.0.baseBranch": "release" } });
      expect((await approve(id, "admin", A, renamed, "release")).body.approvals).toMatchObject([{ baseBranch: "release" }]);
      expect(await db.PullRequestApproval.countDocuments({ project: projectId })).toBe(2);
      expect((await withdraw(id, "admin", A, renamed)).status).toBe(200);
      expect(await db.PullRequestApproval.countDocuments({ project: projectId })).toBe(0);
    });

    it.each([
      ["replaced", 409, 1],
      ["approved again", 409, 1],
      ["withdrawn", 404, 0],
    ])("leaves alone one %s between the reading and the deleting", async (what, status, left) => {
      const id = await task();
      await approve(id);
      const { withdrawApproval } = await import("./approval-service");
      let meanwhile: (() => Promise<unknown>) | null = async () => {
        if (what === "withdrawn") return db.PullRequestApproval.deleteMany({ project: projectId });
        return db.PullRequestApproval.updateOne({ project: projectId }, { $set: what === "replaced" ? { commit: B } : { approvedAt: new Date(0) } });
      };
      const model = new Proxy(db.PullRequestApproval, {
        get(target, name) {
          if (name !== "deleteOne") return Reflect.get(target, name);
          return async (filter: never) => {
            const first = meanwhile;
            meanwhile = null;
            await first?.();
            return target.deleteOne(filter);
          };
        },
      });
      const racing = new Proxy(db, { get: (target, name) => (name === "PullRequestApproval" ? model : Reflect.get(target, name)) });
      expect(await withdrawApproval(racing, { projectId, taskId: id, userId: String(ids.member), url: URL7, commit: A, at: await saw(id) })).toMatchObject({ ok: false, status });
      expect(meanwhile).toBeNull();
      expect(await db.PullRequestApproval.countDocuments({ project: projectId })).toBe(left);
      expect(await rows(id, "approval_withdrawn")).toEqual([]);
    });

    it.each([
      ["commit", undefined],
      ["commit", null],
      ["commit", { $ne: "" }],
      ["commit", "a".repeat(65)],
      ["at", undefined],
      ["at", { $ne: "" }],
    ])("needs its %s: %j is refused", async (what, value) => {
      const id = await task();
      await approve(id);
      expect((await call(routes.approval.DELETE, "member", "DELETE", { url: URL7, commit: A, at: await saw(id), [what]: value }, { taskId: id })).status).toBe(400);
      expect(await read(id)).toHaveLength(1);
    });
  });

  it("is refused on an archived task, given or withdrawn", async () => {
    const [id, apart] = [await task(), await task()];
    await approve(apart);
    await db.Task.updateOne({ _id: id }, { $set: { archivedAt: new Date() } });
    const refused = { status: 409, body: { error: "This task is archived. Restore it first." } };
    expect(await withdraw(id)).toMatchObject(refused);
    await withdraw(apart);
    expect(await approve(id)).toMatchObject(refused);
    expect(await read(id)).toEqual([]);
  });

  describe("the branch it goes into", () => {
    it("is the one the person saw: moved onto another at the same commit, it is refused and recorded for neither", async () => {
      const id = await task();
      push(A, { base: "release" });
      expect(await approve(id)).toMatchObject({ status: 409, body: { commit: A, error: "It goes into release now. Nothing was approved." } });
      expect(await db.PullRequestApproval.countDocuments({ project: projectId })).toBe(0);
      expect(await rows(id)).toEqual([]);
      expect((await db.Task.findById(id).lean())!.linkedPRs![0].baseBranch).toBe("release");
      expect((await approve(id, "member", A, URL7, "release")).body.approvals).toMatchObject([{ baseBranch: "release", outOfDate: false }]);
    });

    it("is refused when the page showed none and it is known by now, and when it is not text", async () => {
      const id = await task(link({ baseBranch: null }));
      const said = { status: 409, body: { error: "It goes into main now. Nothing was approved." } };
      expect(await approve(id, "member", A, URL7, null)).toMatchObject(said);
      expect((await call(routes.approval.POST, "member", "POST", { url: URL7, commit: A }, { taskId: id })).status).toBe(409);
      expect((await approve(id, "member", A, URL7, { $ne: "" })).status).toBe(400);
      expect((await approve(id)).status).toBe(200);
    });

    it("is kept with the approval, and another one puts it out of date at the same commit", async () => {
      push(A, { base: "playground" });
      const id = await task(link({ baseBranch: "playground" }));
      expect((await approve(id, "member", A, URL7, "playground")).body.approvals).toMatchObject([{ baseBranch: "playground", outOfDate: false }]);
      push(A);
      await db.Task.updateOne({ _id: id }, { $set: { "linkedPRs.0.baseBranch": "main" } });
      expect(await read(id)).toMatchObject([{ commit: A, baseBranch: "playground", outOfDate: true }]);
      const refused = await move(id);
      expect(missing(refused)).toEqual([409, "approved:approval_out_of_date"]);
      expect(refused.body.error).toMatch(/its pull request #7 was approved for going into playground, and it goes into main now: a person approves it/);
      expect((await approve(id, "admin")).body.approvals).toMatchObject([{ baseBranch: "main", outOfDate: false, by: { username: "admin" } }]);
      expect(await rows(id)).toHaveLength(2);
      expect((await move(id)).status).toBe(200);
    });

    it("counts as the same while the approval was given before the board had read it", async () => {
      const id = await task(link({ baseBranch: null }));
      host.down = true;
      expect((await approve(id, "member", A, URL7, null)).body.approvals).toMatchObject([{ baseBranch: null, outOfDate: false }]);
      await sync(A, { "linkedPRs.$.baseBranch": "main" });
      expect(await read(id)).toMatchObject([{ outOfDate: false }]);
      await approve(id, "admin");
      expect(await rows(id)).toHaveLength(1);
    });
  });

  describe("a commit the board has not read yet, when the rule would pass on the one before", () => {
    const MR = "https://gitlab.com/acme/app/-/merge_requests/7";

    it("is read from GitHub first, in both writers of a status", async () => {
      const [id, edited] = [await task(), await task()];
      await approve(id);
      push(B);
      expect(missing(await move(id))).toEqual([409, "approved:approval_out_of_date"]);
      await sync(A);
      expect((await call(routes.task.PUT, "member", "PUT", { status: "done" }, { taskId: edited })).status).toBe(409);
    });

    it("is read from GitLab first, for a move over MCP", async () => {
      const { encryptSecret } = await import("./encryption");
      await board({ repositoryUrl: "https://gitlab.com/acme/app", githubToken: "", gitlabToken: encryptSecret("glpat", db.organisation) });
      const id = await task(link({ provider: "gitlab", url: MR }));
      expect((await approve(id, "member", A, MR)).status).toBe(200);
      push(B);
      expect(missing(await move(id, "oauth"))).toEqual([409, "approved:approval_out_of_date"]);
      expect((await db.Task.findById(id).lean())!.linkedPRs![0].headSha).toBe(B);
    });

    it("is not one GitLab will not tell: the approval stands on what the board knows, and the reason is GitLab's own", async () => {
      const { encryptSecret } = await import("./encryption");
      const { rereadOne } = await import("./rule-evidence");
      await board({ repositoryUrl: "https://gitlab.com/acme/app", githubToken: "", gitlabToken: encryptSecret("glpat", db.organisation) });
      const id = await task(link({ provider: "gitlab", url: MR }));
      await approve(id, "member", A, MR);
      const why = async () => {
        const asking = { reread: "linked" as const, asker: null, asked: [] as string[], confirmed: [] as string[], unread: null as { why: string; again?: string } | null };
        await rereadOne(db, projectId, (await db.Task.findById(id).lean())!, MR, asking as never);
        expect(asking).toMatchObject({ asked: [MR], confirmed: [] });
        return [asking.unread?.why, asking.unread?.again];
      };
      host.down = true;
      expect(await why()).toEqual(["GitLab did not answer", "now"]);
      host.down = false;
      host.refusing = 401;
      expect(await why()).toEqual(["GitLab refused this board's token", "fixed"]);
      host.refusing = 404;
      expect(await why()).toEqual(["GitLab answered 404: check the repository's address in Settings, Integrations, and that the board's token may read it", "fixed"]);
      expect((await move(id)).status).toBe(200);
    });

    it("stays when an older answer of GitLab arrives after it", async () => {
      const { encryptSecret } = await import("./encryption");
      await board({ repositoryUrl: "https://gitlab.com/acme/app", githubToken: "", gitlabToken: encryptSecret("glpat", db.organisation) });
      const id = await task(link({ provider: "gitlab", url: MR, headSha: B, updatedAt: new Date("2027-01-01T11:00:00Z") }));
      expect(await approve(id, "member", A, MR)).toMatchObject({ status: 409, body: { commit: B } });
      expect((await db.Task.findById(id).lean())!.linkedPRs![0].headSha).toBe(B);
    });

    it("is not hidden by a sync that read the one before and writes it while the move reads", async () => {
      const { syncGithubPullRequests } = await import("./github-sync");
      const id = await task();
      await approve(id);
      const project = (await db.Project.findById(projectId).lean())!;
      push(A, { title: `feat: it (${project.key}-1)` });
      let letSyncWrite = () => {};
      const held = new Promise<void>((resolve) => (letSyncWrite = resolve));
      let listed = () => {};
      const hasListed = new Promise<void>((resolve) => (listed = resolve));
      let syncing: Promise<unknown> = Promise.resolve();
      host.answering = async (path) => {
        if (path.endsWith("/pulls")) {
          listed();
          await held;
        } else if (path.endsWith("/pulls/7")) {
          letSyncWrite();
          await syncing;
        }
      };
      syncing = syncGithubPullRequests(db, project as never, String(ids.admin));
      await hasListed;
      push(B);
      const answer = await move(id);
      letSyncWrite();
      await syncing;
      expect(missing(answer)).toEqual([409, "approved:approval_out_of_date"]);
    });
  });

  describe("a machine that has spent the rereads", () => {
    const MR = "https://gitlab.com/acme/app/-/merge_requests/7";
    const wait = /: try again in ([1-9]|10) minutes\.$/;

    it.each([
      ["GitHub", "adminToken"],
      ["GitLab", "oauth"],
    ] as const)("does not pass on a commit %s was not asked about, having spent its own on another task", async (on, who) => {
      const { OWN_READS } = await import("./rule-evidence");
      if (on === "GitLab") await onGitlab();
      const made = on === "GitLab" ? { provider: "gitlab" as const, url: MR } : {};
      const other = on === "GitLab" ? "https://gitlab.com/acme/app/-/merge_requests/8" : `${REPO}/pull/8`;
      host.changes.set("acme/app#8", { head: C });
      const [approved, apart] = [await task(link(made)), await task(link({ ...made, number: 8, url: other, headSha: C }))];
      await approve(approved, "member", A, made.url ?? URL7);
      await approve(apart, "member", C, other);
      host.changes.set("acme/app#8", { head: B });
      for (let i = 0; i <= OWN_READS; i++) expect((await move(apart, who)).status).toBe(409);
      push(B);
      host.calls.length = 0;
      const refused = await move(approved, who);
      expect(missing(refused)).toEqual([409, "approved:unread"]);
      expect(refused.body.error).toContain(`its pull request ${on === "GitLab" ? "!" : "#"}7 was approved, and whether there are new commits since is not known. This is what`);
      expect(refused.body.error).toContain(`this account or token has asked ${on} too often in the last ten minutes`);
      expect(refused.body.error).toMatch(wait);
      expect(host.calls).toEqual([]);
      expect((await db.Task.findById(approved).lean())!.status).toBe("in_review");
      expect(await rows(approved, "rule_refused")).toHaveLength(1);
      expect((await call(routes.task.PUT, who, "PUT", { status: "done" }, { taskId: approved })).status).toBe(409);
    });

    it("does not when it is the board's that are spent, and a person and a worker pass as before", async () => {
      const [id, second, third] = [await task(), await task(), await task()];
      const first = projectId;
      await approve(id);
      await spendTheBoards();
      const refused = await move(id, "adminToken");
      expect(missing(refused)).toEqual([409, "approved:unread"]);
      expect(refused.body.error).toMatch(/this board has asked GitHub too often/);
      await onGitlab({ repositories: [{ url: REPO }, { url: "https://gitlab.com/acme/app" }], columnRules: [MERGED, APPROVED] });
      await spendTheBoards();
      const closed = link({ provider: "gitlab", url: MR, state: "closed" });
      expect((await move(await task(closed), "adminToken")).body.error).toMatch(/this board has asked GitLab too often/);
      projectId = first;
      expect((await move(second, "member")).status).toBe(200);
      expect((await move(third, "worker")).status).toBe(200);
      expect(host.calls.filter((path) => path.endsWith("/pulls/7"))).toHaveLength(2);
    });

    it.each([
      ["is down", () => (host.down = true), "GitHub did not answer", "move it again to have it checked"],
      ["has a limit of its own, which is spent", () => (host.refusing = 429), "GitHub", "once that is fixed, move it again to have it checked"],
      ["refuses the board's token", () => (host.refusing = 401), "GitHub refused this board's token", "once that is fixed, move it again to have it checked"],
    ])("passes on an approval only when GitHub has confirmed the commit: not when it %s, and a worker's task waits in review", async (_what, goes, why, advice) => {
      const [id, ofWorker] = [await task(), await task()];
      await approve(id);
      await db.Task.updateOne({ _id: ofWorker }, { $set: { status: "todo" } });
      goes();
      const refused = await move(id, "adminToken");
      expect(missing(refused)).toEqual([409, "approved:unread"]);
      expect(refused.body.error).toContain(`it could not be read again now: ${why}`);
      expect(await move(ofWorker, "worker")).toMatchObject({ status: 200, body: { status: "in_review" } });
      expect((await rows(ofWorker, "rule_refused"))[0].newValue).toContain(`The task waits in review: ${advice}`);
      expect((await move(id, "member")).status).toBe(200);
      host.down = false;
      host.refusing = 0;
      expect((await move(ofWorker, "adminToken")).status).toBe(200);
    });

    it("is not let in by a commit GitHub failed to confirm, though the approval came while it was asked", async () => {
      const id = await task(link({ headSha: B }));
      await approve(id);
      await sync(B);
      host.answering = async (path) => {
        if (!path.endsWith("/pulls/7")) return;
        host.answering = null;
        await sync(A);
        throw new Error("socket hang up");
      };
      expect(missing(await move(id, "adminToken"))).toEqual([409, "approved:unread"]);
      expect((await move(id, "adminToken")).status).toBe(200);
    });

    it("passes where the approval is not asked for: another category's rule, and CI, which stands on what is stored", async () => {
      const CI: IColumnRule = { column: "done", rule: "ci", categories: ["feature"] };
      await board({ columnRules: [{ ...APPROVED, categories: ["bug"] }, CI], categories: ["feature", "bug"].map((name) => ({ name, color: "#111111" })) });
      await spendTheBoards();
      expect((await move(await task(link({ ci: "success", ciPassed: true })), "adminToken")).status).toBe(200);
      expect(host.calls).toEqual([]);
    });
  });

  describe("a later commit", () => {
    it("puts it out of date and a push back to the approved one brings it back, with nothing written", async () => {
      const id = await task();
      await approve(id);
      const before = await db.PullRequestApproval.findOne({ project: projectId }).lean();
      await sync(B);
      expect(await read(id)).toMatchObject([{ commit: A, outOfDate: true }]);
      await sync(A);
      expect(await read(id)).toMatchObject([{ commit: A, outOfDate: false }]);
      expect(await db.PullRequestApproval.findOne({ project: projectId }).lean()).toEqual(before);
    });

    it("no longer satisfies the rule", async () => {
      const id = await task();
      expect(missing(await move(id))).toEqual([409, "approved:not_approved"]);
      await approve(id);
      push(B);
      await sync(B);
      const refused = await move(id);
      expect(missing(refused), JSON.stringify(refused.body)).toEqual([409, "approved:approval_out_of_date"]);
      expect(refused.body.error).toMatch(/was not moved to Done: its pull request #7 was approved, and there are new commits since: a person approves it on the task, under Linked Work\.$/);
      await approve(id, "member", B);
      expect((await move(id)).status).toBe(200);
    });

    it("that lands between the judgement and the write is caught by the write", async () => {
      const id = await task();
      await approve(id);
      const { withApprovals } = await import("./approvals");
      const { judgeHold, PERSON } = await import("./task-hold");
      const project = (await db.Project.findById(projectId).lean())!;
      const stored = (await db.Task.findById(id).lean())!;
      const { filter, rules } = judgeHold(await withApprovals(db, projectId, project, "done", stored) as never, { status: "done" }, PERSON, project);
      expect(rules.missing).toEqual([]);
      expect(await db.Task.countDocuments({ _id: id, ...filter })).toBe(1);
      await sync(B);
      expect(await db.Task.countDocuments({ _id: id, ...filter })).toBe(0);
    });
  });

  describe("the rule", () => {
    it("asks GitHub nothing when all that is missing is a person", async () => {
      const id = await task();
      const answer = await move(id, "adminToken");
      expect(missing(answer)).toEqual([409, "approved:not_approved"]);
      expect(answer.body.error).toMatch(/was not moved to Done: nobody has approved its pull request #7 on this board: a person approves it on the task, under Linked Work\.$/);
      expect(host.calls).toEqual([]);
    });

    it("is met for a machine by what a person approved, in both writers of a status", async () => {
      const [id, edited] = [await task(), await task()];
      await approve(id);
      expect((await move(id, "adminToken")).status).toBe(200);
      expect((await call(routes.task.PUT, "adminToken", "PUT", { status: "done" }, { taskId: edited })).body).toMatchObject({ status: "done" });
    });

    it("may be overridden by an owner or an admin in person, not by a member or a machine", async () => {
      const id = await task();
      const overrideReason = "it was approved on a call";
      expect((await move(id, "adminToken", { overrideReason })).status).toBe(403);
      expect((await move(id, "member", { overrideReason })).status).toBe(403);
      expect((await move(id, "admin", { overrideReason })).status).toBe(200);
      expect(await rows(id, "rule_overridden")).toMatchObject([{ oldValue: "it was approved on a call" }]);
    });

    it("wants the same pull request to be merged and approved", async () => {
      await board({ columnRules: [MERGED, APPROVED] });
      host.changes.set("acme/app#8", { head: B, merged: true });
      const id = await task(link(), link({ number: 8, url: `${REPO}/pull/8`, headSha: B, state: "merged" }));
      await approve(id);
      expect((await move(id)).status).toBe(409);
      await approve(id, "member", B, `${REPO}/pull/8`);
      expect((await move(id)).status).toBe(200);
    });

    it("holds a sync that would move a merged task into a done column", async () => {
      const { syncGithubPullRequests } = await import("./github-sync");
      await board({ columnRules: [{ ...APPROVED, column: "ready_to_test" }] });
      const id = await task();
      const project = (await db.Project.findById(projectId).lean())!;
      push(A, { merged: true, title: `feat: it (${project.key}-1)` });
      const status = async () => (await db.Task.findById(id).lean())!.status;
      await syncGithubPullRequests(db, project as never, String(ids.admin));
      expect(await status()).toBe("in_review");
      await approve(id);
      await syncGithubPullRequests(db, project as never, String(ids.admin));
      expect(await status()).toBe("ready_to_test");
    });

    it("holds one repository's round when only the stored approval of another's would let the task in", async () => {
      const { syncGithubPullRequests } = await import("./github-sync");
      const docs = "https://github.com/acme/docs";
      await board({ columnRules: [{ ...APPROVED, column: "ready_to_test" }], repositories: [{ url: REPO }, { url: docs }] });
      const other = `${docs}/pull/7`;
      host.changes.set("acme/docs#7", { head: A });
      const id = await task(link({ state: "merged" }), link({ url: other }));
      await approve(id, "member", A, other);
      const project = (await db.Project.findById(projectId).lean())!;
      push(A, { merged: true, title: `feat: it (${project.key}-1)` });
      await syncGithubPullRequests(db, project as never, String(ids.admin));
      expect((await db.Task.findById(id).lean())!.status).toBe("in_review");
    });

    it("is asked about by a round of a tracker, which reads nothing else again, and holds the move when a commit came since", async () => {
      const { updateTask } = await import("./task-service");
      const round = (id: string) => updateTask(db, projectId, id, { status: "done" }, String(ids.admin), false, null, { rules: { reread: "none", repeated: true } });
      const id = await task();
      await approve(id);
      push(B);
      host.calls.length = 0;
      expect(await round(id)).toMatchObject({ ok: false, status: 409, ruleConflict: { missing: [{ rule: "approved", reason: "approval_out_of_date" }] } });
      expect(host.calls.filter((path) => path.endsWith("/pulls/7"))).toHaveLength(1);
      await sync(A);
      host.down = true;
      for (const _again of [1, 2]) expect(await round(id)).toMatchObject({ ok: false, status: 409, ruleConflict: { missing: [{ rule: "approved", reason: "unread" }] } });
      host.down = false;
      push(A);
      expect(await round(id)).toMatchObject({ ok: true });
    });

    it("holds what a tracker's round brings in, on an approval that is only stored", async () => {
      const { runImport } = await import("./import/engine");
      const id = await task();
      await db.Task.updateOne({ _id: id }, { $set: { externalRef: { source: "jira", id: "J-1" } } });
      await approve(id);
      const bring = (over: object) =>
        runImport(db, projectId, ids.admin, { source: "jira", tasks: [{ id: "J-1", title: "An issue", status: "Done" }] } as never, {} as never, { dryRun: false, ...over });
      expect((await bring({ through: { source: "sync", detail: "jira" } })).notImported).toMatchObject([{ what: expect.stringContaining("whether there are new commits since is not known") }]);
      expect((await db.Task.findById(id).lean())!.status).toBe("in_review");
      await bring({ byPerson: true });
      expect((await db.Task.findById(id).lean())!.status).toBe("done");
    });

    it("holds an import that would", async () => {
      const id = await task();
      await db.Task.updateOne({ _id: id }, { $set: { externalRef: { source: "jira", id: "J-1" } } });
      const bring = async (dryRun = false) =>
        (await call(routes.import.POST, "admin", "POST", { bundle: { source: "jira", tasks: [{ id: "J-1", title: "From the file", status: "Done" }] }, mapping: {}, dryRun })).body as unknown as { notImported: { what: string }[] };
      const said = [{ id: "J-1", what: "its column, Done: nobody has approved its pull request #7 on this board: a person approves it on the task, under Linked Work" }];
      expect((await bring(true)).notImported).toEqual(said);
      expect((await bring()).notImported).toEqual(said);
      await approve(id);
      expect((await bring(true)).notImported).toEqual([]);
      expect((await bring()).notImported).toEqual([]);
      expect((await db.Task.findById(id).lean())!.status).toBe("done");
    });

    it("can be set on a board that can read its pull requests", async () => {
      await board({ columnRules: [] });
      expect((await call(routes.project.PUT, "admin", "PUT", { columnRules: [APPROVED] })).status).toBe(200);
      await board({ columnRules: [], githubToken: "" });
      expect((await call(routes.project.PUT, "admin", "PUT", { columnRules: [APPROVED] })).body.error).toMatch(/needs the board's GitHub token/);
    });
  });

  describe("whose it is: the pull request's, not the task's", () => {
    it("counts on every task that links it, and each says so in its history", async () => {
      const [one, two, apart] = [await task(), await task(), await task(link({ number: 8, url: `${REPO}/pull/8`, headSha: C }))];
      await approve(one);
      expect(await read(two)).toMatchObject([{ url: URL7, commit: A }]);
      expect(await read(apart)).toEqual([]);
      expect(await rows(two)).toEqual(await rows(one));
      expect(await rows(apart)).toEqual([]);
      expect((await move(two)).status).toBe(200);
      await withdraw(two);
      expect(await read(one)).toEqual([]);
      expect(missing(await move(one))).toEqual([409, "approved:not_approved"]);
    });

    it("keeps two pull requests of one task apart, and the same number in two repositories", async () => {
      const other = "https://github.com/acme/docs/pull/7";
      await board({ repositories: [{ url: REPO }, { url: "https://github.com/acme/docs" }] });
      host.changes.set("acme/docs#7", { head: A });
      const id = await task(link(), link({ url: other }));
      await approve(id, "member", A, other);
      expect(await read(id)).toMatchObject([{ url: other }]);
      await withdraw(id, "member", A, other);
      await approve(id);
      expect(await read(id)).toMatchObject([{ url: URL7 }]);
    });

    it("follows a repository that was renamed, for as long as the commit is the same", async () => {
      const id = await task();
      await approve(id);
      const renamed = "https://github.com/acme/renamed";
      await db.Project.updateOne({ _id: projectId }, { $set: { repositoryUrl: renamed } });
      await db.Task.updateOne({ _id: id }, { $set: { "linkedPRs.0.url": `${renamed}/pull/7` } });
      expect(await read(id)).toMatchObject([{ url: `${renamed}/pull/7`, commit: A, outOfDate: false }]);
      expect((await move(id)).status).toBe(200);
      expect((await withdraw(id, "member", A, `${renamed}/pull/7`)).status).toBe(200);
      expect(await read(id)).toEqual([]);
    });

    it.each(["replaced", "withdrawn"])("does not bring one under the repository's old name back by a push to its commit, once it was %s", async (what) => {
      const id = await task();
      await approve(id);
      const [renamed, other] = ["https://github.com/acme/renamed/pull/7", `${REPO}/pull/17`];
      await db.PullRequestApproval.create({ project: new Types.ObjectId(projectId), pullRequest: "github.com/acme/app#17", url: other, commit: C, user: ids.member, approvedAt: new Date() });
      const nameItInSettings = () => db.Project.updateOne({ _id: projectId }, { $set: { repositoryUrl: "https://github.com/acme/renamed" } });
      await db.Task.updateOne({ _id: id }, { $set: { "linkedPRs.0.url": renamed, "linkedPRs.0.headSha": B } });
      host.changes.set("acme/renamed#7", { head: B });
      if (what === "replaced") await nameItInSettings();
      expect((await approve(id, "admin", B, renamed)).status).toBe(200);
      if (what === "withdrawn") {
        await nameItInSettings();
        expect((await withdraw(id, "admin", B, renamed)).status).toBe(200);
      }
      await db.Task.updateOne({ _id: id }, { $set: { "linkedPRs.0.headSha": A } });
      expect((await read(id))!.filter(({ outOfDate }) => !outOfDate)).toEqual([]);
      expect((await db.PullRequestApproval.find({ project: projectId, url: { $ne: renamed } }).lean()).map(({ url }) => url)).toEqual([other]);
    });

    it("says nothing on another board that links the same pull request", async () => {
      await approve(await task());
      await board();
      expect(await read(await task())).toEqual([]);
    });
  });

  describe("GitLab", () => {
    const MR = "https://gitlab.com/acme/app/-/merge_requests/7";

    it("is approved at the commit GitLab names now, and refused when it has moved", async () => {
      await onGitlab();
      const id = await task(link({ provider: "gitlab", url: MR }));
      expect((await approve(id, "member", A, MR)).status).toBe(200);
      expect((await move(id)).status).toBe(200);
      host.changes.set("acme/app#7", { head: B });
      expect(await approve(id, "member", A, MR)).toMatchObject({ status: 409, body: { commit: B } });
      expect(await read(id)).toMatchObject([{ commit: A, outOfDate: true }]);
    });

    it("is read when no sync had, on this board's tasks only, and is approved as it was last read when GitLab does not answer", async () => {
      await onGitlab();
      const elsewhere = await task(link({ provider: "gitlab", url: MR, headSha: null }));
      await onGitlab();
      const id = await task(link({ provider: "gitlab", url: MR, headSha: null }));
      host.down = true;
      expect((await approve(id, "member", null, MR)).body.error).toBe("GitLab could not be read. Try again.");
      host.down = false;
      expect(await approve(id, "member", null, MR)).toEqual({ status: 200, body: { approvals: [], commit: A } });
      expect((await approve(id, "member", A, MR)).body).not.toHaveProperty("asOfLastSync");
      expect((await db.Task.findById(elsewhere).lean())!.linkedPRs![0].headSha).toBeNull();
      host.down = true;
      expect((await approve(id, "member", A, MR)).body.asOfLastSync).toBe(true);
      host.down = false;
      await db.Project.updateOne({ _id: projectId }, { $set: { gitlabToken: "" } });
      expect((await approve(id, "member", A, MR)).body.asOfLastSync).toBe(true);
    });

    it("is read again before a move is refused, each time, so the refusal ends with where a person approves", async () => {
      await onGitlab();
      const id = await task(link({ provider: "gitlab", url: MR }));
      await approve(id, "member", A, MR);
      push(B);
      for (const _again of [1, 2]) {
        host.calls.length = 0;
        const refused = await move(id);
        expect(missing(refused)).toEqual([409, "approved:approval_out_of_date"]);
        expect(refused.body.error).toMatch(/was approved, and there are new commits since: a person approves it on the task, under Linked Work\.$/);
        expect(host.calls).toHaveLength(1);
      }
      push(A);
      expect((await move(id)).status).toBe(200);
    });

    it("is read for a rule by a move, though no sync has read it", async () => {
      await onGitlab();
      const id = await task(link({ provider: "gitlab", url: MR, headSha: null, baseBranch: null }));
      const refused = await move(id);
      expect(missing(refused)).toEqual([409, "approved:not_approved"]);
      expect(refused.body.error).toMatch(/nobody has approved its pull request !7 on this board: a person approves it on the task, under Linked Work\.$/);
      await db.Task.updateOne({ _id: id }, { $set: { "linkedPRs.0.headSha": null } });
      host.down = true;
      expect((await move(id)).body.error).toMatch(/the latest commit of its pull request !7 is not known\. .*: GitLab did not answer\.$/);
      await db.Project.updateOne({ _id: projectId }, { $set: { gitlabToken: "" } });
      expect((await move(id)).body.error).toMatch(/: the board has no GitLab token\.$/);
    });

    it("is found merged by the move itself", async () => {
      await onGitlab();
      await db.Project.updateOne({ _id: projectId }, { $set: { columnRules: [MERGED] } });
      const id = await task(link({ provider: "gitlab", url: MR }));
      push(A, { merged: true });
      expect((await move(id, "oauth")).status).toBe(200);
    });

    it("is read beside one on GitHub, on a board that has both", async () => {
      const { encryptSecret } = await import("./encryption");
      await board({ repositories: [{ url: REPO }, { url: "https://gitlab.com/acme/lib" }], gitlabToken: encryptSecret("glpat", db.organisation) });
      const lib = "https://gitlab.com/acme/lib/-/merge_requests/7";
      host.changes.set("acme/lib#7", { head: C });
      const id = await task(link({ provider: "gitlab", url: lib, headSha: B }), link({ headSha: B }));
      await approve(id, "member", C, lib);
      await db.Task.updateOne({ _id: id }, { $set: { "linkedPRs.0.headSha": B } });
      expect((await move(id)).status).toBe(200);
      expect((await db.Task.findById(id).lean())!.linkedPRs!.map(({ headSha }) => headSha)).toEqual([C, A]);
      await db.Project.updateOne({ _id: projectId }, { $set: { githubToken: "" } });
      await db.Task.updateOne({ _id: id }, { $set: { status: "in_review" } });
      host.changes.set("acme/lib#7", { head: B });
      const withoutIt = /: the board has no GitHub token\.$/;
      expect((await move(id)).body.error).toMatch(withoutIt);
      host.calls.length = 0;
      expect((await move(id)).body.error).toMatch(withoutIt);
      expect(host.calls).toHaveLength(1);
      expect((await db.Task.findById(id).lean())!.linkedPRs![0].headSha).toBe(B);
    });

    it("is not one of the same path and number on another GitLab, which the board has named since", async () => {
      for (const columnRules of [[MERGED], [APPROVED]]) {
        await onGitlab({ columnRules });
        const id = await task(link({ provider: "gitlab", url: MR }));
        await approve(id, "member", A, MR);
        await db.Project.updateOne({ _id: projectId }, { $set: { gitlabHost: "https://gitlab.example.com" } });
        host.site = "https://gitlab.example.com";
        host.changes.set("acme/app#7", { head: A, merged: true });
        const refused = await move(id, "oauth");
        expect(refused.status).toBe(409);
        expect(refused.body.error).toMatch(/could not be read again now: this board's GitLab host is another one \(Settings, Integrations\)\.$/);
        expect(refused.body.ruleConflict?.unreadShort).toBe("Another GitLab host in Settings");
        expect(host.calls.at(-1)).toContain("/merge_requests/7");
        expect((await db.Task.findById(id).lean())!.linkedPRs).toMatchObject([{ state: "open" }]);
        host.site = "https://gitlab.com";
        host.changes.set("acme/app#7", { head: A });
      }
    });

    it("is not asked about when it is in another repository than the board's", async () => {
      const id = await task(link({ provider: "gitlab", url: MR }), link({ headSha: B }));
      const refused = await move(id);
      expect(missing(refused)).toEqual([409, "approved:not_approved"]);
      await approve(id);
      push(B);
      expect((await move(id)).body.error).toMatch(/under Linked Work\.$/);
      expect(host.calls.filter((path) => path.startsWith("/api/v4"))).toEqual([]);
    });

    it("has its latest commit from a sync", async () => {
      await onGitlab();
      const { key } = (await db.Project.findById(projectId).lean())!;
      await db.Project.updateOne({ _id: projectId }, { $set: { formerKeys: ["G001"] } });
      const id = await task(link({ provider: "gitlab", url: MR, headSha: null }));
      expect(key).not.toBe("");
      host.changes.set("acme/app#7", { head: C });
      expect((await call(routes.gitlab.POST, "admin", "POST", {})).status).toBe(200);
      expect((await db.Task.findById(id).lean())!.linkedPRs).toMatchObject([{ url: MR, headSha: C }]);
    });
  });

  describe("what is left when something else goes", () => {
    it("stands without its author when the account is deleted", async () => {
      const user = await db.User.create({ username: "leaver", password: "x", fullName: "A Leaver", email: "", role: "member" });
      const id = await task();
      await db.PullRequestApproval.create({ project: new Types.ObjectId(projectId), pullRequest: "github.com/acme/app#7", url: URL7, commit: A, user: user._id, approvedAt: new Date() });
      await db.User.deleteOne({ _id: user._id });
      expect(await read(id)).toMatchObject([{ by: null, outOfDate: false }]);
      expect((await move(id)).status).toBe(200);
    });

    it("goes with the project, and is in the organisation's export", async () => {
      await approve(await task());
      const { NOT_EXPORTED } = await import("./organisation-life-cycle");
      const { scopedModelNames } = await import("./organisation-migration");
      expect(scopedModelNames()).toContain("PullRequestApproval");
      expect(NOT_EXPORTED).not.toHaveProperty("PullRequestApproval");
      expect((await call(routes.project.DELETE, "admin", "DELETE", undefined)).status).toBe(200);
      expect(await db.PullRequestApproval.countDocuments({ project: projectId })).toBe(0);
    });
  });
});
