import mongoose, { Types } from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { scoped, type ScopedDb } from "@/lib/db-scope";
import { taskProofs } from "./task-proof";

// Runs against a real mongod, which the unit job does not have:
// MONGODB_INTEGRATION_URI=mongodb://127.0.0.1:27017/db_integration npx vitest run src/lib/task-proof.integration.test.ts
const uri = process.env.MONGODB_INTEGRATION_URI;

const REPO = "https://github.com/acme/board";
const HEAD = "a".repeat(40);
const CHANGED = new Date("2027-01-02T10:00:00Z");
const LATER = new Date("2027-01-02T10:05:00Z");

describe.skipIf(!uri)("taskProofs against a real mongod", () => {
  let db: ScopedDb;
  let project: string;
  let task: Types.ObjectId;
  let worker: string;

  const link = (over = {}) => ({
    provider: "github" as const,
    url: `${REPO}/pull/1`,
    state: "open" as const,
    updatedAt: CHANGED,
    ci: "success" as const,
    ciPassed: true,
    ciReadAt: CHANGED,
    headSha: HEAD,
    headRepository: "acme/board",
    ...over,
  });
  const proof = async (linkedPRs: ReturnType<typeof link>[] = [link()]) =>
    (await taskProofs(db, project, [{ _id: task, linkedPRs }])).get(String(task))!;
  const record = (over: Record<string, unknown>) =>
    db.AgentRun.create({
      project,
      task,
      taskKey: "AB-1",
      worker,
      outcome: "delivered",
      detail: "private text",
      startedAt: CHANGED,
      finishedAt: LATER,
      ...over,
    } as never);
  const board = (fields: Record<string, unknown>) => db.Project.updateOne({ _id: project }, { $set: fields });

  beforeAll(async () => {
    await mongoose.connect(uri!);
  });

  beforeEach(async () => {
    db = scoped(new Types.ObjectId());
    task = new Types.ObjectId();
    const suffix = String(task).slice(-8);
    const owner = await db.User.create({ username: `ann-${suffix}`, fullName: "Ann", password: "not-a-hash" } as never);
    project = String((await db.Project.create({ name: "Board", key: "AB", owner, repositoryUrl: REPO } as never))._id);
    worker = String(
      (await db.Worker.create({ name: "laptop", owner, protocolVersion: 1, credentialHash: `unused-${suffix}` } as never))._id
    );
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  it("names the machine and its owner, and a report with no machine", async () => {
    await record({ pullRequests: [{ url: `${REPO}/pull/1`, commit: HEAD, checks: [{ name: "build", result: "passed" }] }] });
    await record({ worker: null, runId: "r1", finishedAt: CHANGED, pullRequests: [{ url: `${REPO}/pull/1`, commit: HEAD }] });

    expect(await proof()).toMatchObject({
      pullRequests: [
        {
          verdict: "proven",
          reports: [
            { commit: HEAD, standing: "current", checks: [{ name: "build", result: "passed" }], fromWorker: true, machine: "laptop", owner: expect.stringMatching(/^ann-/), at: LATER.toISOString() },
            { checks: null, fromWorker: true, machine: null, owner: null },
          ],
        },
      ],
      lastRunWithoutPullRequest: null,
    });
  });

  it("reads what a refusal is told by, and when the run began", async () => {
    await record({ outcome: "refused", refusedBy: "review", pullRequests: [] });
    expect(await proof()).toMatchObject({
      pullRequests: [{ verdict: "notProven", against: ["laterRunRefused"] }],
      lastRunWithoutPullRequest: { outcome: "refused", refusedBy: "review" },
    });
    await db.AgentRun.deleteMany({ task });
    await record({ outcome: "refused", refusedBy: "review", pushedCommits: [{ commit: HEAD, checks: [{ name: "review", result: "refused" }] }] });
    expect((await proof()).pullRequests[0].against).toEqual(["checkRefused"]);
    await db.AgentRun.deleteMany({ task });
    await record({ outcome: "refused", refusedBy: "review", pullRequests: [] });
    expect((await proof([link({ state: "merged", mergedAt: CHANGED })])).pullRequests[0].verdict).toBe("proven");
    expect((await proof([link({ state: "merged", mergedAt: LATER })])).pullRequests[0].verdict).toBe("notProven");
  });

  it.each([
    [{ stoppedAtMerge: true, detail: "private text" }, true],
    [{ detail: "gh pr merge failed: private text" }, true],
    [{ stoppedAtMerge: false, detail: "gh pr merge failed: private text" }, false],
  ])("knows a run that stopped at the merge: %o", async (over, mergeRefused) => {
    await record({ outcome: "failed", ...over });
    const found = await proof();
    expect(found.lastRunWithoutPullRequest).toMatchObject({ mergeRefused });
    expect(JSON.stringify(found)).not.toContain("private");
  });

  it.each([
    ["its address", { repositoryUrl: REPO }, `${REPO}/pull/40`],
    ["its list of repositories", { repositoryUrl: "", repositories: [{ url: REPO }] }, `${REPO}/pull/40`],
    ["the older GitHub field", { repositoryUrl: "", githubRepo: "acme/board" }, `${REPO}/pull/40`],
    ["the older GitLab field and its host", { repositoryUrl: "", gitlabRepo: "acme/board", gitlabHost: "https://git.acme.test" }, "https://git.acme.test/acme/board/-/merge_requests/40"],
  ])("lists a pull request only a run knows when the board names its repository by %s", async (_by, fields, url) => {
    await board(fields);
    await record({ pullRequests: [{ url, commit: HEAD }, { url: "https://evil.example/acme/board/pull/1", commit: HEAD }] });
    expect((await proof([])).pullRequests.map((pull) => pull.url)).toEqual([url]);
  });

  const at = (minute: number) => new Date(Date.UTC(2027, 0, 2, 10, minute));
  it.each([
    ["the record of an earlier run comes late, its machine having slept", at(50), at(30)],
    ["its machine's clock is behind", at(10), at(5)],
  ])("names the run that ended last where %s", async (_what, earlier, its) => {
    await record({ runId: "r1", outcome: "refused", refusedBy: "review", finishedAt: earlier, endedAt: at(10) });
    await record({ runId: "r2", outcome: "failed", detail: "gh pr merge failed: private text", finishedAt: its, endedAt: at(30) });
    expect((await proof()).lastRunWithoutPullRequest).toMatchObject({ outcome: "failed", mergeRefused: true, at: at(30).toISOString() });
  });

  it("expects a report once an agent has run on the task, and reads since when GitHub refuses the board", async () => {
    await board({ "worker.enabled": true, "githubConnection.rejectedAt": CHANGED });
    expect(await proof()).toMatchObject({ expectsReports: false, githubRejectedAt: CHANGED.toISOString() });
    await record({});
    expect(await proof()).toMatchObject({ expectsReports: true });
  });

  it("reads the records of the task asked about and no other's, newest first", async () => {
    for (const minute of [1, 3, 2]) {
      await record({ finishedAt: new Date(Date.UTC(2027, 0, 2, 9, minute)), pullRequests: [{ url: `${REPO}/pull/1`, commit: HEAD }] });
    }
    await record({ task: new Types.ObjectId(), pullRequests: [{ url: `${REPO}/pull/1`, commit: HEAD }] });
    await record({ project: new Types.ObjectId(), pullRequests: [{ url: `${REPO}/pull/1`, commit: HEAD }] });
    expect((await proof()).pullRequests[0].reports.map(({ at }) => at.slice(14, 16))).toEqual(["03", "02", "01"]);
  });
});
