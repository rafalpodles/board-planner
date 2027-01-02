import mongoose, { Types } from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { scoped, type ScopedDb } from "@/lib/db-scope";
import { pullRequestKey } from "@/lib/approval";
import { MAX_REVIEW_ROWS, reviewQueue } from "@/lib/review-queue";
import { SENT_BACK_FIELDS, sendBackView } from "@/lib/task-send-back";
import { PROOF_BOARD_PATHS, proofsAcrossBoards, taskProofs } from "@/lib/task-proof";
import type { ApiReviewRow, IUser } from "@/types";

// Runs against a real mongod, which the unit job does not have:
// MONGODB_INTEGRATION_URI=mongodb://127.0.0.1:27017/db_integration npx vitest run src/lib/review-queue.integration.test.ts
const uri = process.env.MONGODB_INTEGRATION_URI;

vi.mock("@/lib/db", () => ({ connectDB: async () => mongoose }));

const REPO = "https://github.com/acme/board";
const HEAD = "a".repeat(40);
const OLDER = "b".repeat(40);
const day = (n: number) => new Date(Date.UTC(2027, 0, n, 9));

// An index may still be building in the background, and is not a question of the list's
const READS = ["find", "findOne", "aggregate"];

const COLUMNS = [
  { id: "todo", label: "To Do", color: "#111111", role: "approved", order: 0 },
  { id: "doing", label: "Doing", color: "#222222", role: "active", order: 1 },
  { id: "checking", label: "Checking", color: "#333333", role: "review", order: 2 },
  { id: "asked", label: "Asked", color: "#444444", role: "review", order: 3, triggersPmReview: true },
  { id: "stuck", label: "Stuck", color: "#555555", role: "blocked", order: 4 },
  { id: "done", label: "Done", color: "#666666", role: "done", order: 5 },
];

describe.skipIf(!uri)("reviewQueue against a real mongod", () => {
  let db: ScopedDb;
  let ann: IUser;
  let bob: IUser;
  let mine: string;
  let theirs: string;
  let hidden: string;
  let machine: string;
  let number: number;

  const person = async (name: string, over = {}) =>
    (await db.User.create({ username: `${name}-${new Types.ObjectId()}`, fullName: name, password: "not-a-hash", ...over } as never)).toObject() as IUser;
  const board = async (key: string, over = {}) =>
    String((await db.Project.create({ name: `Board ${key}`, key, owner: ann._id, columns: COLUMNS, repositoryUrl: REPO, ...over } as never))._id);
  const grant = (user: IUser, project: string, relation: string) =>
    db.Grant.create({ subject: user._id, objectType: "project", object: project, relation } as never);
  const link = (pull: number, over = {}) => ({
    provider: "github",
    number: pull,
    title: `Change ${pull}`,
    url: `${REPO}/pull/${pull}`,
    state: "open",
    mergedAt: null,
    updatedAt: day(1),
    ci: "success",
    ciPassed: true,
    ciReadAt: day(1),
    headSha: HEAD,
    headRepository: "acme/board",
    baseBranch: "main",
    ...over,
  });
  async function task(title: string, over: Record<string, unknown> = {}, entered: Date | null = day(5)) {
    const { _id, status } = await db.Task.create({
      project: mine,
      taskNumber: ++number,
      title,
      category: "feature",
      status: "checking",
      assignee: ann._id,
      createdBy: bob._id,
      ...over,
    } as never);
    if (entered) {
      await db.ActivityLog.create({ task: _id, project: over.project ?? mine, user: bob._id, action: "status_changed", newValue: status, createdAt: entered } as never);
    }
    return _id;
  }
  const question = (over = {}) => ({
    kind: "question",
    askedBy: { kind: "worker", runId: "run-1", stepName: "Build" },
    text: "Which one?",
    options: ["One", "Two"],
    state: "open",
    askedIn: "asked",
    askedAt: day(4),
    ...over,
  });
  const asking = (over = {}) => ({ status: "asked", assignee: null, project: theirs, question: question(), execution: { lastRunId: "run-1" }, ...over });
  const refused = (over = {}) => ({
    status: "asked",
    assignee: null,
    project: theirs,
    decision: { gate: "review", files: [], commit: HEAD, workerId: machine, state: "pending", acceptable: true, patch: "the patch", createdAt: day(3), ...over },
  });
  const approve = (pull: number, commit: string, project = mine) =>
    db.PullRequestApproval.create({
      project,
      pullRequest: pullRequestKey(`${REPO}/pull/${pull}`),
      url: `${REPO}/pull/${pull}`,
      commit,
      baseBranch: "main",
      user: bob._id,
      approvedAt: day(2),
    } as never);

  const titles = async (user = ann) => (await reviewQueue(db, user)).rows.map(({ title }) => title);
  const only = async (user = ann): Promise<ApiReviewRow> => {
    const { rows } = await reviewQueue(db, user);
    expect(rows).toHaveLength(1);
    return rows[0];
  };

  beforeAll(async () => {
    await mongoose.connect(uri!);
  });
  afterAll(async () => {
    await mongoose.disconnect();
  });
  beforeEach(async () => {
    db = scoped(new Types.ObjectId());
    number = 0;
    ann = await person("ann");
    bob = await person("bob");
    mine = await board("MINE");
    theirs = await board("THEIRS");
    hidden = await board("HIDDEN");
    await grant(ann, mine, "owner");
    await grant(ann, theirs, "member");
    machine = String((await db.Worker.create({ name: "laptop", owner: ann._id, protocolVersion: 1, credentialHash: `unused-${new Types.ObjectId()}` } as never))._id);
  });

  it("lists my reviews from every board I can read, oldest first, and no other board's", async () => {
    await task("newer, here", {}, day(6));
    await task("oldest, on the other board", { project: theirs }, day(2));
    await task("between", {}, day(4));
    await task("on a board I cannot read", { project: hidden }, day(1));

    const queue = await reviewQueue(db, ann);
    expect(queue.rows.map(({ title }) => title)).toEqual(["oldest, on the other board", "between", "newer, here"]);
    expect(queue.rows[0]).toMatchObject({ project: theirs, waitsFor: "review", since: day(2).toISOString(), may: { edit: true, move: true, approve: true } });
    expect(Object.keys(queue.boards).sort()).toEqual([mine, theirs].sort());
    expect(queue.boards[theirs]).toMatchObject({ key: "THEIRS", name: "Board THEIRS" });
    expect(queue.omitted).toBe(0);
  });

  it("keeps to the caller's organisation, for an administrator too", async () => {
    await task("ours");
    const admin = await person("root", { role: "admin" });
    const elsewhere = scoped(new Types.ObjectId());
    const stranger = (await elsewhere.User.create({ username: `eve-${new Types.ObjectId()}`, fullName: "Eve", password: "not-a-hash", role: "admin" } as never)).toObject() as IUser;
    await db.Task.updateMany({}, { $set: { assignee: null } });
    await grant(admin, mine, "owner");
    expect(await titles(admin)).toEqual(["ours"]);
    expect((await reviewQueue(elsewhere, stranger)).rows).toEqual([]);
  });

  it("takes a task nobody has only for the owner of its board", async () => {
    await task("nobody's, on my board", { assignee: null });
    await task("nobody's, where I am a member", { assignee: null, project: theirs });
    await task("bob's, on my board", { assignee: bob._id });
    expect(await titles()).toEqual(["nobody's, on my board"]);

    const admin = await person("root", { role: "admin" });
    expect(await titles(admin)).toEqual([]);
  });

  it("leaves out what is not in a review column, is archived, or is with a machine", async () => {
    await task("doing", { status: "doing" });
    await task("blocked", { status: "stuck" });
    await task("done", { status: "done" });
    await task("archived", { archivedAt: day(6) });
    await task("running", { execution: { runId: "run-9", workerId: machine } });
    await task("accepted, not pushed yet", { ...refused({ state: "accepted" }), assignee: ann._id });
    await task("handed to a person", { status: "asked" });
    expect(await titles()).toEqual(["handed to a person"]);
  });

  it("judges a column by its own board, where the same name may mean work and not review", async () => {
    const otherwise = COLUMNS.map((column) => (column.id === "checking" ? { ...column, role: "active" } : column));
    await db.Project.updateOne({ _id: theirs }, { $set: { columns: otherwise } });
    await task("in work there", { project: theirs });
    await task("in review here");
    expect(await titles()).toEqual(["in review here"]);
  });

  it("offers no action on a review to somebody who may only read its board", async () => {
    await db.Grant.updateOne({ subject: ann._id, object: theirs }, { $set: { relation: "viewer" } });
    await task("mine, where I only read", { project: theirs });
    expect((await only()).may).toEqual({ edit: false, move: false, approve: false });
  });

  it("puts a review the history does not date first, without a time", async () => {
    await task("dated", {}, day(1));
    await task("not dated", {}, null);
    const { rows } = await reviewQueue(db, ann);
    expect(rows.map(({ title, since }) => [title, since])).toEqual([
      ["not dated", undefined],
      ["dated", day(1).toISOString()],
    ]);
  });

  describe("a question", () => {
    it("is for whoever may edit and move the task, whoever it is assigned to", async () => {
      await task("asks", asking({ assignee: bob._id }));
      expect(await only()).toMatchObject({
        waitsFor: "question",
        since: day(4).toISOString(),
        question: { text: "Which one?", options: ["One", "Two"], canAnswer: true },
      });
      const viewer = await person("vic");
      await grant(viewer, theirs, "viewer");
      expect(await titles(viewer)).toEqual([]);
    });

    it("that is a plan comes as the start of it, in plain text", async () => {
      await task("asks", asking({ question: question({ kind: "plan", options: [], text: `## What Changes\n\n- keep **the owner**\n${"and more ".repeat(1_000)}` }) }));
      const { question: plan } = await only();
      expect(plan).toMatchObject({ kind: "plan", text: expect.stringMatching(/^What Changes: keep the owner and more .*…$/) });
      expect(plan!.text.length).toBeLessThanOrEqual(300);
    });

    it("is a session's too, in the column it works in, as long as the hold waits for it", async () => {
      const _id = new Types.ObjectId();
      const hold = { user: bob._id, client: "Claude Code", takenAt: day(4), renewedAt: day(4), question: _id, credentialHash: "c", from: { status: "todo", assignee: bob._id } };
      await task("asks", { project: theirs, status: "doing", assignee: bob._id, question: question({ _id, askedBy: { kind: "session" }, askedIn: "doing" }), hold });
      expect(await only()).toMatchObject({ waitsFor: "question", question: { askedBy: { kind: "session" }, canAnswer: true } });
      await db.Task.updateMany({ project: theirs }, { $unset: { hold: "" } });
      expect(await titles()).toEqual([]);
    });

    it("and a refused change never leave a board the reader cannot read, the machine's owner or not", async () => {
      await task("asks", asking({ project: hidden }));
      await task("mine, asks", asking({ project: hidden, assignee: ann._id }));
      await task("refused", { ...refused(), project: hidden });
      const queue = await reviewQueue(db, ann);
      expect(queue).toEqual({ rows: [], omitted: 0, boards: {} });
      await grant(ann, hidden, "member");
      expect((await titles()).sort()).toEqual(["asks", "mine, asks", "refused"]);
    });

    it("and a refused change are not for a role that may only move tasks", async () => {
      const mover = await db.Role.create({ name: `Mover ${new Types.ObjectId()}`, nameKey: `mover-${new Types.ObjectId()}`, permissions: ["project.read", "task.move"], basedOn: "viewer", createdBy: null } as never);
      await db.Grant.updateOne({ subject: ann._id, object: theirs }, { $set: { relation: String((mover as { _id: unknown })._id) } });
      await task("asks", asking());
      await task("refused", refused());
      await task("mine to review", { project: theirs });
      expect((await only()).may).toEqual({ edit: false, move: true, approve: true });
      expect(await titles()).toEqual(["mine to review"]);
    });

    it.each([
      ["answered", { question: question({ state: "answered", answer: { text: "One", by: new Types.ObjectId(), at: day(5) } }) }],
      ["moved since", { status: "todo" }],
      ["taken up by another run", { execution: { lastRunId: "run-2" } }],
    ])("is not one once it was %s", async (_why, over) => {
      await task("asked before", asking(over));
      expect(await titles()).toEqual([]);
    });

    it("and a refused change are not offered to a machine credential, which still reads the reviews", async () => {
      await task("asks", asking());
      await task("refused", refused());
      await task("to review");
      const overApi = { ...ann, viaMachineCredential: true } as IUser;
      const { rows } = await reviewQueue(db, overApi);
      expect(rows.map(({ title, may }) => [title, may.approve])).toEqual([["to review", false]]);
    });
  });

  describe("a refused change", () => {
    it("is for the machine's owner and an administrator who reads the board", async () => {
      await task("refused", refused());
      expect(await only()).toMatchObject({ waitsFor: "verdict", since: day(3).toISOString() });
      await grant(bob, theirs, "owner");
      expect((await reviewQueue(db, bob)).rows.map(({ waitsFor }) => waitsFor)).toEqual(["review"]);
      expect((await reviewQueue(db, await person("root", { role: "admin" }))).rows.map(({ waitsFor }) => waitsFor)).toEqual(["verdict"]);
    });

    it("is not for a machine's owner who may only read the board", async () => {
      await db.Grant.updateOne({ subject: ann._id, object: theirs }, { $set: { relation: "viewer" } });
      await task("refused", refused());
      expect(await titles()).toEqual([]);
    });

    it("keeps its place by its own date once the machine could not deliver it", async () => {
      await task("failed", refused({ state: "failed" }));
      await task("waits longer", {}, day(1));
      expect(await titles()).toEqual(["waits longer", "failed"]);
    });

    it("comes back when the machine could not deliver it, and never carries the patch", async () => {
      await task("failed", refused({ state: "failed", workerId: machine }));
      await task("its machine was removed", refused({ workerId: "gone" }));
      const row = await only();
      expect(row).toMatchObject({ title: "failed", waitsFor: "verdict" });
      expect(row.since).toBeUndefined();
      expect(JSON.stringify(row)).not.toContain("the patch");
    });
  });

  describe("the pull requests of a review", () => {
    it("carry what is proven and approved, out of date included", async () => {
      const id = await task("to review", { linkedPRs: [link(1, { ci: "failure", ciLabel: "unit" }), link(2, { state: "closed" })] });
      await approve(1, OLDER);
      await db.AgentRun.create({ project: mine, task: id, taskKey: "MINE-1", worker: machine, outcome: "delivered", startedAt: day(1), finishedAt: day(1), pullRequests: [{ url: `${REPO}/pull/1`, commit: OLDER, checks: [{ name: "build", result: "passed" }] }] } as never);
      const row = await only();
      expect(row.linkedPRs).toMatchObject([{ number: 1, headSha: HEAD }]);
      expect(row.approvals).toMatchObject([{ url: `${REPO}/pull/1`, outOfDate: true, by: { fullName: "bob" } }]);
      expect(row.proof!.pullRequests).toMatchObject([{ verdict: "notProven", ci: "failure", failedCheck: "unit", reports: [{ standing: "outOfDate", machine: "laptop" }] }]);
    });

    it("end the review once each of them is approved as it stands now", async () => {
      await task("half approved", { linkedPRs: [link(1), link(2)] }, day(1));
      await task("approved", { linkedPRs: [link(1), link(3, { state: "closed" })] }, day(2));
      await task("approved on another board only", { linkedPRs: [link(4)] }, day(3));
      await approve(1, HEAD);
      await approve(4, HEAD, theirs);
      expect(await titles()).toEqual(["half approved", "approved on another board only"]);
    });

    it("do not wait for the approval of a merged one, unless the done column asks for it", async () => {
      const merged = (number: number) => link(number, { state: "merged", ciPassed: true });
      await task("one of two approved", { linkedPRs: [link(1, { state: "merged" }), merged(2)] }, day(1));
      await task("merged and never approved", { linkedPRs: [merged(3)] }, day(2));
      await task("closed", { linkedPRs: [link(5, { state: "closed" })] }, day(3));
      await task("open beside a merged one", { linkedPRs: [merged(1), link(4)] }, day(4));
      await task("no pull request", {}, day(5));
      await approve(1, HEAD);
      expect(await titles()).toEqual(["open beside a merged one", "no pull request"]);
      expect((await reviewQueue(db, ann)).rows[0]).not.toHaveProperty("approvalAsked");

      await db.Project.updateOne({ _id: mine }, { $set: { columnRules: [{ column: "done", rule: "approved", categories: ["feature"] }] } });
      const waiting = async () => (await reviewQueue(db, ann)).rows.map(({ title, approvalAsked }) => [title, approvalAsked?.map((url) => url.replace(`${REPO}/pull/`, "#"))]);
      expect(await waiting()).toEqual([["merged and never approved", ["#3"]], ["open beside a merged one", ["#1", "#4"]], ["no pull request", []]]);

      await db.Project.updateOne({ _id: mine }, { $set: { "worker.policy.baseBranch": "develop" } });
      expect((await waiting())[0]).toEqual(["one of two approved", []]);
    });

    it("carry the few reports a row shows, a refusal before a pass, and count the others", async () => {
      const id = await task("to review", { linkedPRs: [link(1)] });
      const NEWER = "d".repeat(40);
      const report = (minute: number, commit: string, result = "passed") => ({
        project: mine, task: id, taskKey: "MINE-1", worker: machine, outcome: "delivered", startedAt: day(1), finishedAt: new Date(day(1).getTime() + minute * 60_000),
        pullRequests: [{ url: `${REPO}/pull/1`, commit, checks: [{ name: `run ${minute}`, result }] }],
      });
      await db.AgentRun.insertMany([...Array.from({ length: 6 }, (_, at) => report(at, HEAD)), report(7, NEWER, "refused"), ...Array.from({ length: 16 }, (_, at) => report(at - 3000, OLDER, "refused"))] as never);
      const { proof } = await only();
      const [{ reports, omitted, omittedRefused }] = proof!.pullRequests;
      expect(reports.map(({ commit, checks }) => [commit, checks![0].name])).toEqual([[NEWER, "run 7"], [HEAD, "run 5"], [HEAD, "run 4"]]);
      expect({ omitted, omittedRefused }).toEqual({ omitted: 20, omittedRefused: 16 });
      expect(proof).not.toHaveProperty("lastRunWithoutPullRequest");

      await db.Task.updateOne({ _id: id }, { $set: { "linkedPRs.0.headSha": "c".repeat(40), "linkedPRs.0.updatedAt": day(9) } });
      const [later] = (await only()).proof!.pullRequests;
      expect(later.reports.map(({ standing }) => standing)).toEqual(["outOfDate"]);
      expect(later).toMatchObject({ omitted: 22, omittedRefused: 16 });
    });

    it("say nothing of one that only a run has named", async () => {
      const id = await task("to review");
      await db.AgentRun.create({ project: mine, task: id, taskKey: "MINE-1", worker: machine, outcome: "delivered", startedAt: day(1), finishedAt: day(1), pullRequests: [{ url: `${REPO}/pull/77`, commit: HEAD }] } as never);
      expect((await taskProofs(db, mine, [{ _id: id, linkedPRs: [] }])).get(String(id))!.pullRequests).toMatchObject([{ state: null }]);
      expect(JSON.stringify(await only())).not.toContain("/pull/77");
    });
  });

  it("reads the proofs of many tasks as it reads one, each with its own limit of runs", async () => {
    const busy = await task("busy", { linkedPRs: [link(1)] });
    const quiet = await task("quiet", { linkedPRs: [link(2)], project: theirs });
    const run = (on: Types.ObjectId, project: string, pull: number, minute: number, over = {}) => ({
      project, task: on, taskKey: "X-1", worker: machine, outcome: "delivered", startedAt: day(1), finishedAt: new Date(day(1).getTime() + minute * 60_000),
      pullRequests: [{ url: `${REPO}/pull/${pull}`, commit: HEAD, checks: [{ name: `run ${minute}`, result: "passed" }] }], ...over,
    });
    await db.AgentRun.insertMany([
      ...Array.from({ length: 205 }, (_, minute) => run(busy, mine, 1, minute)),
      run(quiet, theirs, 2, -5),
      run(quiet, theirs, 2, 3, { outcome: "failed", detail: "gh pr merge failed: text", pullRequests: [] }),
    ] as never);
    const tasks = [{ _id: busy, project: mine, linkedPRs: [link(1)] }, { _id: quiet, project: theirs, linkedPRs: [link(2)] }] as never[];
    const boards = new Map((await db.Project.find({}).select(PROOF_BOARD_PATHS).lean()).map((each) => [String(each._id), each]));
    const together = await proofsAcrossBoards(db, boards as never, tasks);
    const apart = new Map([...(await taskProofs(db, mine, [tasks[0]])), ...(await taskProofs(db, theirs, [tasks[1]]))]);
    expect(together).toEqual(apart);
    expect(together.get(String(busy))!.pullRequests[0].against).toContain("tooManyRuns");
    expect(together.get(String(quiet))!.pullRequests[0].reports).toHaveLength(1);
  });

  async function filtersOfTasks(during: () => Promise<unknown>) {
    const filters: Record<string, unknown>[] = [];
    mongoose.set("debug", (collection: string, method: string, filter: Record<string, unknown>) => void (collection === "tasks" && method === "find" && filters.push(filter)));
    try {
      await during();
    } finally {
      mongoose.set("debug", false);
    }
    return filters;
  }

  it("asks for nobody's tasks only where the reader owns a board, and for none where they read none", async () => {
    const nobodys = async (user: typeof ann) => (await filtersOfTasks(() => reviewQueue(db, user))).map(({ $or }) => ($or as { assignee?: unknown }[]).some(({ assignee }) => assignee === null));
    expect(await nobodys(ann)).toEqual([true]);
    expect(await nobodys(bob)).toEqual([]);
    await grant(bob, theirs, "member");
    expect(await nobodys(bob)).toEqual([false]);
  });

  it("reads by an index the tasks that may wait, and not every task of every board", async () => {
    await mongoose.models.Task.createIndexes();
    const elsewhere = ["todo", "doing", "done", "checking"];
    await db.Task.insertMany(
      Array.from({ length: 1000 }, (_, at) => ({
        project: [mine, theirs][at % 2], taskNumber: 5000 + at, title: "of others", category: "feature", status: elsewhere[at % 4], assignee: bob._id, createdBy: bob._id,
      })) as never
    );
    await task("mine");
    await task("asks", asking());
    await task("refused", refused());
    const filters = await filtersOfTasks(async () => expect(await titles()).toHaveLength(3));
    expect(filters).toHaveLength(1);
    expect(filters[0].organisation).toEqual(db.organisation);
    const { executionStats, queryPlanner } = (await mongoose.connection.db!.collection("tasks").find(filters[0]).explain("executionStats")) as {
      executionStats: { totalDocsExamined: number };
      queryPlanner: { winningPlan: unknown };
    };
    expect(JSON.stringify(queryPlanner.winningPlan)).not.toContain("COLLSCAN");
    // The 250 in a review column may be looked at, the others not
    expect(executionStats.totalDocsExamined).toBeLessThan(500);
  });

  describe("offers to send back", () => {
    const AGENT = new Types.ObjectId();
    const pull = (over = {}, rest = {}) => ({ agent: AGENT, linkedPRs: [link(7, over)], ...rest });
    const run = (task: unknown, url: string, over = {}) =>
      db.AgentRun.create({ project: mine, task, taskKey: "X-1", worker: machine, outcome: "delivered", startedAt: day(1), finishedAt: day(1), pullRequests: [{ url, commit: HEAD }], ...over } as never);

    it.each<[string, Record<string, unknown>, true | undefined]>([
      ["an open pull request of a task with an agent", pull(), true],
      ["no agent to correct it", pull({}, { agent: null }), undefined],
      ["a merged one the done column still asks about", pull({ state: "merged" }), undefined],
      ["one from a fork", pull({ headRepository: "stranger/board" }), undefined],
      ["one into another branch than the board's", pull({ baseBranch: "release" }), undefined],
      ["a change accepted and under way", pull({}, { decision: { gate: "review", files: [], commit: HEAD, workerId: "x", state: "accepted", createdAt: day(3) } }), undefined],
    ])("as the task's page does: %s", async (_, over, offered) => {
      await db.Project.updateOne({ _id: mine }, { $set: { "worker.policy.baseBranch": "main", columnRules: [{ column: "done", rule: "approved", categories: ["feature"] }] } });
      const id = await task("one", over);
      const row = (await reviewQueue(db, ann)).rows.find(({ _id }) => _id === String(id));
      const page = await sendBackView(db, ann, mine, (await db.Task.findById(id).select(SENT_BACK_FIELDS).lean()) as never);
      expect(row?.sendBack).toBe(offered);
      expect(page?.canSend).toBe(offered);
    });

    it("of two open ones only when the last run says which", async () => {
      const two = { agent: AGENT, linkedPRs: [link(7), link(8)] };
      const unknown = await task("unknown", two);
      const known = await task("known", two);
      await run(known, `${REPO}/pull/8`);
      await run(unknown, `${REPO}/pull/8`, { held: false });
      const { rows } = await reviewQueue(db, ann);
      expect(rows.map(({ _id, sendBack }) => [_id, sendBack])).toEqual(expect.arrayContaining([[String(known), true], [String(unknown), undefined]]));
    });

    it("and the page names the one of the newest delivery", async () => {
      const id = await task("one", { agent: AGENT, linkedPRs: [link(7), link(8)] });
      await run(id, `${REPO}/pull/7`);
      await run(id, "", { pullRequests: [7, 8].map((n) => ({ url: `${REPO}/pull/${n}`, commit: HEAD })) });
      const page = await sendBackView(db, ann, mine, (await db.Task.findById(id).lean()) as never);
      expect(page?.pullRequest?.number).toBe(8);
      expect((await only()).sendBack).toBe(true);
    });

    it("neither to a machine nor to somebody who may not move the task", async () => {
      await task("one", pull());
      expect((await only({ ...ann, viaMachineCredential: true } as IUser)).sendBack).toBeUndefined();
      const reader = await person("reader");
      await grant(reader, mine, "viewer");
      await db.Task.updateMany({}, { $set: { assignee: reader._id } });
      const row = await only(reader);
      expect([row.may.move, row.sendBack]).toEqual([false, undefined]);
    });

    it.each([["task.edit"], ["task.move"]])("nor to somebody whose role has only %s", async (right) => {
      const id = new Types.ObjectId();
      const role = await db.Role.create({ name: `Half ${id}`, nameKey: `half-${id}`, permissions: ["project.read", right], basedOn: "viewer", createdBy: null } as never);
      const half = await person("half");
      await grant(half, mine, String(role._id));
      await task("one", pull({}, { assignee: half._id }));
      const row = await only(half);
      expect([row.may.edit, row.may.move, row.sendBack]).toEqual([right === "task.edit", right === "task.move", undefined]);
    });
  });

  it("asks the database as often for 200 tasks as for a few, and answers no more than that many", async () => {
    const asked: string[] = [];
    const fill = async (from: number, to: number) => {
      const made = Array.from({ length: to - from }, (_, at) => ({
        _id: new Types.ObjectId(), project: (from + at) % 2 ? mine : theirs, taskNumber: 1000 + from + at, title: `task ${from + at}`, category: "feature",
        status: "checking", assignee: ann._id, createdBy: bob._id, agent: machine, linkedPRs: [link(100 + from + at)],
      }));
      await db.Task.insertMany(made as never);
      await db.ActivityLog.insertMany(made.map((each) => ({ task: each._id, project: each.project, user: bob._id, action: "created", newValue: "checking", createdAt: day(5) })) as never);
      await db.AgentRun.insertMany(made.map((each) => ({ project: each.project, task: each._id, taskKey: "X-1", worker: machine, outcome: "failed", startedAt: day(1), finishedAt: day(1) })) as never);
    };
    const counted = async () => {
      asked.length = 0;
      mongoose.set("debug", (collection: string, method: string) => void (READS.includes(method) && asked.push(`${collection}.${method}`)));
      try {
        return await reviewQueue(db, ann);
      } finally {
        mongoose.set("debug", false);
      }
    };
    await task("asks", asking());
    await task("refused", refused());
    await fill(0, 2);
    expect((await counted()).rows).toHaveLength(4);
    const few = [...asked].sort();
    await fill(2, 205);
    const queue = await counted();
    expect(asked.sort()).toEqual(few);
    expect(few.length).toBeLessThanOrEqual(19);
    expect(queue.rows).toHaveLength(MAX_REVIEW_ROWS);
    expect(queue.omitted).toBe(7);
  });
});
