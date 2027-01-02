import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import mongoose, { Types } from "mongoose";
import type { ScopedDb } from "@/lib/db-scope";
import { JOURNAL_BATCH, MAX_JOURNAL_ENTRIES } from "./run-journal-shapes";

// Real writes, because what is being asked is what a batch sent twice, late or by somebody else leaves behind:
// MONGODB_INTEGRATION_URI=mongodb://127.0.0.1:27017/db_integration npx vitest run src/lib/run-journal.integration.test.ts
const uri = process.env.MONGODB_INTEGRATION_URI;

describe.skipIf(!uri)("a run's journal, against a real mongod", () => {
  let db: ScopedDb;
  let journal: typeof import("./run-journal");
  let RunJournal: typeof import("@/models/runJournal").RunJournal;
  const project = new Types.ObjectId();
  const workerId = String(new Types.ObjectId());
  const startedAt = new Date(Date.now() - 60_000);
  const WEB = new Types.ObjectId();
  const API = new Types.ObjectId();
  let taskId: string;
  let n = 0;

  const holds = { workerId, runId: "run-1", lastRunId: "run-1", startedAt, attempts: 1 };
  async function task(execution: Record<string, unknown> = holds) {
    const made = await db.Task.create({ project, taskNumber: (n += 1), title: "t", status: "doing", createdBy: new Types.ObjectId(), execution } as never);
    return String(made._id);
  }
  const ended = (id: string) => db.Task.updateOne({ _id: id }, { $unset: { "execution.runId": "" } });
  const command = (seq: number, over = {}) => ({ seq, age: 0, kind: "command", command: "npm", ...over });
  const upTo = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => command(from + i));
  const record = (entries: unknown[], by = {}) => journal.recordJournal(db, { taskId, runId: "run-1", workerId, ...by }, entries);
  const read = async (asked = {}, id = taskId) => (await journal.readJournal(db, String(project), id, asked))!;
  const seqs = async () => (await read()).entries.map(({ seq }) => seq);

  beforeAll(async () => {
    const target = new URL(uri!);
    target.pathname = "/run_journal_integration";
    process.env.MONGODB_URI = target.toString();
    const { connectDB } = await import("./db");
    await connectDB();
    await mongoose.connection.dropDatabase();
    const { scopedToDefaultOrganisation } = await import("./db-scope");
    db = scopedToDefaultOrganisation();
    journal = await import("./run-journal");
    ({ RunJournal } = await import("@/models/runJournal"));
    await RunJournal.createIndexes();
    await db.Project.create({
      _id: project, name: "P", key: "PR", createdBy: new Types.ObjectId(),
      repositories: [{ _id: WEB, url: "https://github.com/acme/web", name: "Web" }, { _id: API, url: "https://github.com/acme/api" }],
    } as never);
    const owner = await db.User.create({ username: "owner", password: "x", fullName: "Owner", email: "", role: "member" });
    await db.Grant.create({ subject: owner._id, relation: "member", objectType: "project", object: project });
    await db.Worker.create({ _id: workerId, name: "mac", protocolVersion: 1, credentialHash: "h", owner: owner._id, enabled: true } as never);
    await db.AgentBlock.create({ key: "implement", kind: "step", name: "Implement" }, { key: "test-run", kind: "gate", name: "Tests pass" });
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  beforeEach(async () => {
    await db.RunJournal.deleteMany({});
    taskId = await task();
  });

  it("stores what the run did with the board's own names, and never the run's id to a reader", async () => {
    expect(
      await record([
        { seq: 1, age: 5_000, kind: "step", key: "implement", state: "started" },
        { seq: 2, age: 4_000, kind: "file", state: "read", path: "src/a.ts", repositoryId: String(WEB) },
        { seq: 3, age: 3_000, kind: "check", key: "test-run", state: "failed", repositoryId: String(API) },
        { seq: 4, age: 2_000, kind: "step", key: "gone", state: "started", repositoryId: String(new Types.ObjectId()) },
      ])
    ).toEqual({ ok: true, full: false });

    const answer = await read();
    expect(answer).toMatchObject({ runningSince: startedAt.toISOString(), startedAt: startedAt.toISOString() });
    expect(answer.entries.map(({ at: _at, ...entry }) => entry)).toEqual([
      { seq: 1, kind: "step", state: "started", name: "Implement" },
      { seq: 2, kind: "file", state: "read", path: "src/a.ts", repository: "Web" },
      { seq: 3, kind: "check", state: "failed", name: "Tests pass", repository: "acme/api" },
      { seq: 4, kind: "step", state: "started" },
    ]);
    expect(Date.now() - Date.parse(answer.entries[0].at)).toBeGreaterThanOrEqual(5_000);
    expect(JSON.stringify(answer)).not.toContain("run-1");
  });

  it("dates nothing before the run began, whatever age it is given", async () => {
    await record([command(1, { age: 30 * 86_400_000 })]);
    expect((await read()).entries[0].at).toBe(startedAt.toISOString());
  });

  it("drops a bad entry alone", async () => {
    await record([command(1), { seq: 2, age: 0, kind: "file", state: "read", path: "/etc/passwd" }, command(3)]);
    expect(await seqs()).toEqual([1, 3]);
  });

  it("stores once what is sent again, with what follows it, one after another or at the same time", async () => {
    await record(upTo(1, 3));
    await record(upTo(1, 5));
    expect(await seqs()).toEqual([1, 2, 3, 4, 5]);

    await Promise.all([record(upTo(6, 7)), record(upTo(6, 9))]);
    expect(await seqs()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].slice(0, (await seqs()).length));
    await record(upTo(6, 9));
    expect(await seqs()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("takes an entry named twice in one batch once", async () => {
    await record([command(1), command(2), command(2), command(1)]);
    expect(await seqs()).toEqual([1, 2]);
  });

  it("takes only the machine that holds the run", async () => {
    const other = { workerId: String(new Types.ObjectId()) };
    for (const by of [other, { runId: "run-2" }, { taskId: String(new Types.ObjectId()) }]) {
      expect(await record([command(1)], by)).toMatchObject({ ok: false, status: 409 });
    }
    await record([command(1)]);
    expect(await record([command(2)], other)).toMatchObject({ ok: false, status: 409 });
    expect(await seqs()).toEqual([1]);
  });

  it("takes what arrives after the run has ended, whether or not anything came before, and from nobody else", async () => {
    await record([command(1)]);
    await ended(taskId);
    expect(await record([command(2)])).toMatchObject({ ok: true });
    expect(await read()).toMatchObject({ runningSince: null, entries: [{ seq: 1 }, { seq: 2 }] });

    taskId = await task({ ...holds, runId: "" });
    expect(await record([command(1)], { workerId: String(new Types.ObjectId()) })).toMatchObject({ ok: false });
    expect(await record([command(1)])).toMatchObject({ ok: true });
    expect(await read()).toMatchObject({ startedAt: startedAt.toISOString(), entries: [{ seq: 1 }] });
  });

  it("takes nothing new of a run once another has begun", async () => {
    await db.Task.updateOne({ _id: taskId }, { $set: { "execution.runId": "run-2", "execution.lastRunId": "run-2" } });
    expect(await record([command(1)])).toMatchObject({ ok: false, status: 409 });
  });

  it("takes nothing from a machine that recorded a run it never held, and the one that holds it goes on", async () => {
    const [runs, sends, reads] = (await Promise.all([
      import("@/app/api/projects/[projectId]/runs/route"),
      import("@/app/api/workers/[workerId]/journal/route"),
      import("@/app/api/projects/[projectId]/tasks/[taskId]/journal/route"),
    ])) as unknown as Record<"GET" | "POST", (request: Request, context: unknown) => Promise<Response>>[];
    const { createSession } = await import("./session");
    const REPO = "https://github.com/acme/one";
    const board = await db.Project.create({ name: "Real", key: "RE", createdBy: new Types.ObjectId(), repositoryUrl: REPO, worker: { enabled: true } } as never);
    const member = async (name: string) => {
      const person = await db.User.create({ username: name, password: "x", fullName: name, email: "", role: "member" });
      await db.Grant.create({ subject: person._id, relation: "member", objectType: "project", object: board._id });
      const identity = await db.User.create({ username: `${name}-mac`, password: "x", fullName: "Mac", email: "", role: "member", kind: "machine" });
      const machine = await db.Worker.create({
        name: `${name}-mac`, protocolVersion: 1, credentialHash: await bcrypt.hash("secret", 4), owner: person._id, identity: identity._id, enabled: true,
        repos: [{ remote: REPO, path: "/x" }], lastSeenAt: new Date(),
      } as never);
      const { token } = await createSession({ userId: person._id, organisation: db.organisation as never });
      return {
        owner: person._id,
        id: String(machine._id),
        machine: { authorization: "Bearer secret", "x-worker-id": String(machine._id), "x-cp-protocol": "1" },
        person: { cookie: `__Host-bp_session=${token}`, "sec-fetch-site": "same-origin" },
      };
    };
    const [ann, bob] = [await member("ann"), await member("bob")];
    const made = await db.Task.create({
      project: board._id, taskNumber: 1, title: "t", status: "doing", createdBy: new Types.ObjectId(),
      execution: { ...holds, workerId: ann.id, runId: "run-ann", lastRunId: "run-ann" },
    } as never);
    const params = (workerId = "") => ({ params: Promise.resolve({ projectId: String(board._id), taskId: String(made._id), workerId }) });
    const send = (headers: Record<string, string>, body: object) =>
      new Request("http://localhost/x", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ taskId: String(made._id), ...body }) });
    const journalOf = (who: typeof ann, runId: string, entries: unknown[]) => sends.POST(send(who.machine, { runId, entries }), params(who.id));
    const invented = (runId: string, start: Date) =>
      runs.POST(send(bob.machine, { taskKey: "RE-1", runId, outcome: "delivered", startedAt: start.toISOString() }), params());

    for (const [runId, start] of [["run-bob", startedAt], ["run-ann", startedAt], ["run-later", new Date()]] as const) {
      expect((await invented(runId, start)).status).toBe(201);
      expect((await journalOf(bob, runId, [command(1, { command: "planted" })])).status).toBe(409);
    }
    expect((await journalOf(ann, "run-ann", [command(1)])).status).toBe(200);
    await ended(String(made._id));
    expect((await journalOf(ann, "run-ann", [command(2)])).status).toBe(200);
    expect((await journalOf(bob, "run-later", [command(1, { command: "planted" })])).status).toBe(409);

    const shown = await (await reads.GET(new Request("http://localhost/x?after=0", { headers: ann.person }), params())).json();
    expect(shown).toMatchObject({ startedAt: startedAt.toISOString(), entries: [{ seq: 1, name: "npm" }, { seq: 2, name: "npm" }] });

    const begun = (runId: string) => db.Task.updateOne({ _id: made._id }, { $set: { "execution.runId": runId, "execution.lastRunId": runId, "execution.startedAt": new Date() } });
    await begun("run-next");
    await db.Grant.deleteMany({ subject: ann.owner });
    expect((await journalOf(ann, "run-next", [command(1)])).status).toBe(200);
    await ended(String(made._id));
    expect((await journalOf(ann, "run-next", [command(2, { command: "planted" })])).status).toBe(403);
    expect((await journalOf(ann, "run-ann", [command(3, { command: "planted" })])).status).toBe(403);
    await begun("run-silent");
    await ended(String(made._id));
    expect((await journalOf(ann, "run-silent", [command(1, { command: "planted" })])).status).toBe(403);
    expect(await db.RunJournal.countDocuments({ task: made._id, "entries.name": "planted" })).toBe(0);
  });

  it("stores nothing for a task that is gone, whether or not something was written before", async () => {
    await record([command(1)]);
    await db.Task.deleteOne({ _id: taskId });
    expect(await record([command(2)])).toMatchObject({ ok: false, status: 409 });
    await db.RunJournal.deleteMany({});
    expect(await record([command(1)])).toMatchObject({ ok: false, status: 409 });
  });

  it("stops at its limit, says so last, and tells the worker", async () => {
    await record([command(MAX_JOURNAL_ENTRIES - 1)]);
    expect(await record([command(MAX_JOURNAL_ENTRIES), command(MAX_JOURNAL_ENTRIES + 1)])).toEqual({ ok: true, full: true });
    expect(await record([command(MAX_JOURNAL_ENTRIES + 2)])).toEqual({ ok: true, full: true });
    expect((await read()).entries.map(({ seq, kind }) => [seq, kind])).toEqual([[MAX_JOURNAL_ENTRIES - 1, "command"], [MAX_JOURNAL_ENTRIES, "limit"]]);
    expect(await record(upTo(1, JOURNAL_BATCH + 1))).toMatchObject({ ok: false, status: 400 });
  });

  it("reads the run under way and not the one before it, then the last that left anything", async () => {
    await record([command(1)]);
    const since = new Date();
    await db.Task.updateOne({ _id: taskId }, { $set: { "execution.runId": "run-2", "execution.lastRunId": "run-2", "execution.startedAt": since } });
    expect(await read()).toEqual({ runningSince: since.toISOString(), startedAt: since.toISOString(), entries: [] });

    await ended(taskId);
    expect(await read()).toMatchObject({ runningSince: null, startedAt: startedAt.toISOString(), entries: [{ seq: 1 }] });
    expect(await read({}, await task({}))).toEqual({ runningSince: null, startedAt: null, entries: [] });
  });

  describe("the last run's journal beside what is recorded of how runs ended", () => {
    const last = async () => journal.lastRunJournal(db, (await db.Task.findById(taskId).lean())!);
    const isNow = (runId: string, worker = workerId) =>
      db.Task.updateOne({ _id: taskId }, { $set: { "execution.lastRunId": runId, "execution.workerId": worker } });
    const ends = (afterStart: number, over = {}) =>
      db.AgentRun.create({ project, task: taskId, taskKey: "PR-1", worker: workerId, outcome: "refused", startedAt, finishedAt: new Date(startedAt.getTime() + afterStart), ...over } as never);
    beforeEach(async () => {
      await record([command(1)]);
      await ended(taskId);
    });

    it("says whether the newest record is of that run", async () => {
      expect(await last()).toEqual({ startedAt, reported: false });
      await ends(-1_000, { runId: "run-0" });
      expect(await last()).toEqual({ startedAt, reported: false });
      await ends(5_000, { runId: "run-1", worker: new Types.ObjectId() });
      expect(await last()).toEqual({ startedAt, reported: false });
      await ends(10_000, { runId: "run-1" });
      expect(await last()).toEqual({ startedAt, reported: true });
      expect((await read()).startedAt).toBe(startedAt.toISOString());
    });

    it.each([
      ["of the run the task names", { runId: "run-2" }, true],
      ["of an older worker, which names no run", {}, true],
      ["a person's", { worker: null }, true],
      ["of another machine", { runId: "run-2", worker: new Types.ObjectId() }, false],
      ["of a run the task never had", { runId: "made-up" }, false],
    ])("gives way to a later record %s: %#", async (_whose, over, givesWay) => {
      await isNow("run-2");
      await ends(20_000, over);
      expect(await last()).toEqual(givesWay ? null : { startedAt, reported: false });
      expect((await read()).startedAt).toBe(givesWay ? null : startedAt.toISOString());
    });

    it("goes by the board's own clock for when a later run ended, where it has it", async () => {
      await isNow("run-2");
      await ends(-5_000, { runId: "run-2", endedAt: new Date() });
      expect(await last()).toBeNull();
    });

    it.each([
      ["an earlier run's record, late because its machine slept,", 50_000, 10_000],
      ["an earlier run's record beside one of a machine whose clock is behind", -2_000, -20_000],
    ])("does not take %s for the last run's", async (_what, earlier, its) => {
      await ends(earlier, { runId: "run-0", endedAt: startedAt });
      await ends(its, { runId: "run-1", endedAt: new Date(startedAt.getTime() + 10_000) });
      expect(await last()).toEqual({ startedAt, reported: true });
    });
  });

  it("gives what is new since an entry, or the newest alone", async () => {
    await record(upTo(1, 3));
    await record(upTo(4, 6));
    expect((await read({ after: 2 })).entries.map(({ seq }) => seq)).toEqual([3, 4, 5, 6]);
    expect((await read({ after: 6 })).entries).toEqual([]);
    expect((await read({ latest: true })).entries.map(({ seq }) => seq)).toEqual([6]);
  });

  it("does not show another board's task", async () => {
    await record([command(1)]);
    expect(await journal.readJournal(db, String(new Types.ObjectId()), taskId, {})).toBeNull();
  });

  it("is kept thirty days from the run's start, and read by its index", async () => {
    const indexes = await RunJournal.collection.indexes();
    expect(indexes).toContainEqual(expect.objectContaining({ key: { startedAt: 1 }, expireAfterSeconds: 2_592_000 }));

    const plan = await RunJournal.collection.find({ task: new Types.ObjectId(taskId), startedAt, last: { $gt: 0 } }).sort({ first: 1 }).explain();
    expect(JSON.stringify(plan.queryPlanner.winningPlan)).toContain("task_1_startedAt_1_first_1");
    expect(JSON.stringify(plan.queryPlanner.winningPlan)).not.toContain('"SORT"');
  });
});
