import crypto from "crypto";
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose, { Types } from "mongoose";

// Runs against a real mongod, which the unit job does not have:
// MONGODB_INTEGRATION_URI=mongodb://127.0.0.1:27017/db_integration npx vitest run src/lib/github-webhook.integration.test.ts
const uri = process.env.MONGODB_INTEGRATION_URI;

const followUps: Promise<unknown>[] = [];
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (work: () => Promise<unknown>) => void followUps.push(work()),
}));

const SHA = "a".repeat(40);
const REPOSITORY = "https://github.com/o/r";
const ENCRYPTION_KEY = "11".repeat(32);

describe.skipIf(!uri)("a delivery from GitHub, on a real database (BP-1256)", () => {
  let db: import("./db-scope").ScopedDb;
  let POST: typeof import("@/app/api/projects/[projectId]/github/webhook/route").POST;
  let projectId: Types.ObjectId;
  let secret: string;
  let conclusion: string | null;
  let pullState: Record<string, unknown>;
  let asked: string[];
  let slow: number;
  let ciStatus: number;
  let pullStatus: number;
  let required: string[];

  const pull = () => ({
    number: 1, title: "fix: it", state: "open", html_url: `${REPOSITORY}/pull/1`, merged_at: null, draft: false,
    updated_at: "2027-01-02T10:00:00Z", head: { ref: "wh-5/fix", sha: SHA, repo: { full_name: "o/r" } }, base: { ref: "main" }, ...pullState,
  });
  const checkRun = (over: object = {}) => ({ repository: { html_url: REPOSITORY }, check_run: { head_sha: SHA, conclusion: "failure", pull_requests: [], ...over } });

  async function deliver(event: string, payload: object, signedWith = secret): Promise<number> {
    const body = JSON.stringify(payload);
    const response = await POST(
      new Request("http://127.0.0.1/api", {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "x-github-event": event,
          "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", signedWith).update(body).digest("hex")}`,
        },
      }),
      { params: Promise.resolve({ projectId: String(projectId) }) }
    );
    return response.status;
  }
  const followedUp = async () => {
    while (followUps.length > 0) await Promise.all(followUps.splice(0));
  };
  const task = async () => (await db.Task.findOne({ project: projectId, taskNumber: 5 }).lean())!;
  const boardVersion = async () => (await db.Project.findById(projectId).select("boardVersion").lean())!.boardVersion;
  const webhook = async () => (await db.Project.findById(projectId).lean())!.githubWebhook!;
  const pullReads = () => asked.filter((path) => path.endsWith("/pulls/1")).length;

  beforeAll(async () => {
    vi.stubEnv("MONGODB_URI", uri!);
    vi.stubEnv("ENCRYPTION_KEY", ENCRYPTION_KEY);
    vi.stubEnv("ORGANISATION_DOMAIN", "");
    vi.stubEnv("GITHUB_API_BASE_URL", "");
    const { connectDB } = await import("./db");
    await connectDB();
    db = (await import("./db-scope")).scopedToDefaultOrganisation();
    ({ POST } = await import("@/app/api/projects/[projectId]/github/webhook/route"));
    await (await import("@/models/githubReread")).GithubReread.init();
  });

  afterAll(async () => {
    if (projectId) await cleanUp();
    await mongoose.disconnect();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  async function cleanUp() {
    await db.Task.deleteMany({ project: projectId });
    await db.GithubReread.deleteMany({ project: projectId });
    await db.Project.deleteOne({ _id: projectId });
  }

  beforeEach(async () => {
    if (projectId) await cleanUp();
    const { encryptSecret } = await import("./encryption");
    secret = crypto.randomBytes(32).toString("hex");
    conclusion = "success";
    pullState = {};
    asked = [];
    slow = 0;
    ciStatus = 200;
    pullStatus = 200;
    required = [];
    const createdBy = new Types.ObjectId();
    const project = await db.Project.create({
      name: "Webhooks", key: `W${Date.now().toString(36).slice(-6).toUpperCase()}`, formerKeys: ["WH"], createdBy, repositoryUrl: REPOSITORY,
      githubToken: encryptSecret(`stand-in-${secret}`, db.organisation),
      githubWebhook: { secret: encryptSecret(secret, db.organisation), createdAt: new Date() },
    } as never);
    projectId = project._id as Types.ObjectId;
    await db.Task.create({ project: projectId, taskNumber: 5, title: "Five", status: "todo", createdBy } as never);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const { pathname } = new URL(String(url));
        asked.push(pathname);
        await new Promise((resolve) => setTimeout(resolve, slow));
        const answer = pathname.endsWith("/check-runs")
          ? { total_count: 1, check_runs: [{ name: "e2e", status: conclusion ? "completed" : "in_progress", conclusion }] }
          : pathname.endsWith("/status") ? { state: "pending", statuses: [] }
          : pathname.includes("/rules/branches/") ? required.map((context) => ({ type: "required_status_checks", parameters: { required_status_checks: [{ context }] } }))
          : pathname.includes("/branches/") ? { protected: false } : pull();
        return new Response(JSON.stringify(answer), { status: /\/(check-runs|status)$/.test(pathname) ? ciStatus : pullStatus });
      })
    );
  });

  it("links a new pull request, then stores what CI says within ten seconds, and moves nothing", async () => {
    conclusion = null;
    expect(await deliver("pull_request", { action: "opened", repository: { html_url: REPOSITORY }, pull_request: pull() })).toBe(202);
    expect(await webhook()).toMatchObject({ lastDelivery: { event: "pull_request", result: "reading" } });
    await followedUp();
    expect(await task()).toMatchObject({ status: "todo", linkedPRs: [{ number: 1, ci: "running" }] });
    const { updatedAt } = await task();
    const linked = await boardVersion();
    expect(linked).toBeGreaterThan(0);

    conclusion = "success";
    const sent = Date.now();
    await deliver("check_run", checkRun());
    await followedUp();
    expect(Date.now() - sent).toBeLessThan(10_000);
    expect(await task()).toMatchObject({ status: "todo", linkedPRs: [{ ci: "success", ciPassed: true }], updatedAt });
    expect(await webhook()).toMatchObject({ lastDelivery: { event: "check_run", result: "stored" } });
    expect(await boardVersion()).toBeGreaterThan(linked!);

    pullState = { state: "closed", merged_at: "2027-01-02T11:00:00Z", updated_at: "2027-01-02T11:00:00Z" };
    await deliver("pull_request", { action: "closed", repository: { html_url: REPOSITORY }, pull_request: pull() });
    await followedUp();
    expect(await task()).toMatchObject({ status: "todo", linkedPRs: [{ state: "merged", ci: "success" }] });
  }, 40_000);

  it("stores CI that ends after the merge", async () => {
    conclusion = null;
    await deliver("pull_request", { action: "opened", repository: { html_url: REPOSITORY }, pull_request: pull() });
    await followedUp();
    pullState = { state: "closed", merged_at: "2027-01-02T11:00:00Z", updated_at: "2027-01-02T11:00:00Z" };
    await deliver("pull_request", { action: "closed", repository: { html_url: REPOSITORY }, pull_request: pull() });
    await followedUp();
    expect((await task()).linkedPRs).toMatchObject([{ state: "merged", ci: "running" }]);

    conclusion = "failure";
    await deliver("check_run", checkRun());
    await followedUp();
    expect((await task()).linkedPRs).toMatchObject([{ state: "merged", ci: "failure" }]);
    expect(await webhook()).toMatchObject({ lastDelivery: { event: "check_run", result: "stored" } });
  }, 40_000);

  it("stores it too when the pull request was edited in the same moment, so that one reread answers both", async () => {
    conclusion = null;
    await deliver("pull_request", { action: "opened", repository: { html_url: REPOSITORY }, pull_request: pull() });
    await followedUp();
    pullState = { state: "closed", merged_at: "2027-01-02T11:00:00Z", updated_at: "2027-01-02T11:00:00Z" };
    await deliver("pull_request", { action: "closed", repository: { html_url: REPOSITORY }, pull_request: pull() });
    await followedUp();

    conclusion = "failure";
    await deliver("pull_request", { action: "edited", repository: { html_url: REPOSITORY }, pull_request: pull() });
    await deliver("check_run", checkRun());
    await followedUp();
    expect((await task()).linkedPRs).toMatchObject([{ state: "merged", ci: "failure" }]);
  }, 40_000);

  it("stores no green from one check while a required one has not reported, and asks what is required once for a build", async () => {
    required = ["gate"];
    await deliver("pull_request", { action: "opened", repository: { html_url: REPOSITORY }, pull_request: pull() });
    await followedUp();
    for (let i = 0; i < 2; i++) {
      await deliver("check_run", checkRun({ name: "e2e", conclusion: "success" }));
      await followedUp();
      expect((await task()).linkedPRs).toMatchObject([{ ci: "running", ciLabel: "gate", ciNotReported: true, ciPassed: false }]);
    }
    expect(pullReads()).toBe(3);
    expect(asked.filter((path) => path.includes("/branches/"))).toHaveLength(2);
  }, 40_000);

  it("judges a merge by what the branch requires at that moment, not by the list a build's events share", async () => {
    required = ["e2e", "stuck"];
    await deliver("pull_request", { action: "opened", repository: { html_url: REPOSITORY }, pull_request: pull() });
    await followedUp();
    expect((await task()).linkedPRs).toMatchObject([{ ci: "running", ciLabel: "stuck", ciNotReported: true }]);

    required = ["e2e"];
    asked = [];
    pullState = { state: "closed", merged_at: "2027-01-02T11:00:00Z", updated_at: "2027-01-02T11:00:00Z" };
    await deliver("pull_request", { action: "closed", repository: { html_url: REPOSITORY }, pull_request: pull() });
    await followedUp();
    expect((await task()).linkedPRs).toMatchObject([{ state: "merged", ci: "success", ciLabel: "e2e", ciPassed: true, ciNotReported: false }]);
    expect({ reads: pullReads(), aboutRules: asked.filter((path) => path.includes("/branches/")).length }).toEqual({ reads: 2, aboutRules: 4 });
  }, 40_000);

  it("says that CI was not read when GitHub did not answer about it", async () => {
    ciStatus = 502;
    await deliver("pull_request", { action: "opened", repository: { html_url: REPOSITORY }, pull_request: pull() });
    await followedUp();
    expect((await task()).linkedPRs).toMatchObject([{ state: "open", ci: "unknown" }]);
    expect(await webhook()).toMatchObject({ lastDelivery: { result: "ci_unread" } });
  }, 40_000);

  it("remembers a pull request GitHub could not be asked about, and links it on the next delivery for its commit", async () => {
    pullStatus = 502;
    await deliver("pull_request", { action: "opened", repository: { html_url: REPOSITORY }, pull_request: pull() });
    await followedUp();
    expect((await task()).linkedPRs ?? []).toEqual([]);
    expect(await webhook()).toMatchObject({ lastDelivery: { result: "failed" } });

    pullStatus = 200;
    await deliver("check_run", checkRun());
    await followedUp();
    expect((await task()).linkedPRs).toMatchObject([{ number: 1, ci: "success" }]);
    expect(await webhook()).toMatchObject({ lastDelivery: { event: "check_run", result: "stored" } });
  }, 40_000);

  it("finishes the last delivery in whichever order two of them were recorded", async () => {
    const { recordDelivery } = await import("./github-webhook");
    const { askForReread, rereadWhenQuiet } = await import("./github-reread");
    const sealed = (await webhook()).secret;
    const subject = { repository: REPOSITORY, sha: SHA, pulls: [1], mentioned: [] };
    for (const event of ["pull_request", "check_run"]) await recordDelivery(db, String(projectId), sealed, { event, result: "reading", repository: REPOSITORY, sha: SHA });
    await askForReread(db, String(projectId), subject);
    await askForReread(db, String(projectId), { ...subject, pulls: [] });
    await rereadWhenQuiet(db, String(projectId), subject);
    expect(await webhook()).toMatchObject({ lastDelivery: { event: "check_run", result: "stored" } });
  }, 40_000);

  it("says the board changed when a retitled pull request left its task", async () => {
    await deliver("pull_request", { action: "opened", repository: { html_url: REPOSITORY }, pull_request: pull() });
    await followedUp();
    expect((await task()).linkedPRs).toHaveLength(1);
    pullState = { head: { ref: "other", sha: SHA, repo: { full_name: "o/r" } }, updated_at: "2027-01-02T12:00:00Z" };
    await deliver("pull_request", { action: "edited", repository: { html_url: REPOSITORY }, pull_request: pull() });
    await followedUp();
    expect((await task()).linkedPRs).toEqual([]);
    expect(await webhook()).toMatchObject({ lastDelivery: { result: "stored" } });
  }, 40_000);

  it("stores what GitHub says now when an old delivery is sent again", async () => {
    const old = { action: "closed", repository: { html_url: REPOSITORY }, pull_request: { ...pull(), state: "closed", merged: true } };
    await deliver("pull_request", old);
    await followedUp();
    const before = (await task()).linkedPRs;
    expect(before).toMatchObject([{ state: "open", ci: "success" }]);

    await deliver("pull_request", old);
    await deliver("check_run", checkRun());
    await followedUp();
    expect((await task()).linkedPRs).toEqual(before);
  }, 40_000);

  it("reads once for sixty deliveries at the same moment, and once more for one that came while it was reading", async () => {
    slow = 2_000;
    const burst = Array.from({ length: 60 }, () => deliver("check_run", checkRun({ pull_requests: [{ number: 1 }] })));
    expect(new Set(await Promise.all(burst))).toEqual(new Set([202]));
    await followedUp();
    expect(pullReads()).toBe(0);

    await deliver("pull_request", { action: "opened", repository: { html_url: REPOSITORY }, pull_request: pull() });
    await followedUp();
    asked = [];
    await Promise.all(Array.from({ length: 60 }, () => deliver("check_run", checkRun())));
    await vi.waitFor(() => expect(pullReads()).toBe(1), 8_000);
    await deliver("check_run", checkRun());
    await followedUp();
    expect(pullReads()).toBe(2);
    expect(await db.GithubReread.find({ project: projectId }).lean()).toMatchObject([{ asked: 0, pulls: [], mentioned: [], leaseUntil: null, organisation: db.organisation }]);
  }, 60_000);

  it("keeps nothing of a delivery signed with another secret", async () => {
    expect(await deliver("check_run", checkRun(), "another")).toBe(401);
    expect((await webhook()).lastDelivery ?? null).toBeNull();
    expect(await db.GithubReread.countDocuments({ project: projectId })).toBe(0);
  });
});
