import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import type { ScopedDb } from "@/lib/db-scope";

// Real writes, because what is being asked is which document a write matches and how often:
// MONGODB_INTEGRATION_URI=mongodb://127.0.0.1:27017/db_integration npx vitest run src/lib/run-stop.integration.test.ts
const uri = process.env.MONGODB_INTEGRATION_URI;

const published = vi.fn();
vi.mock("@/lib/worker-events", () => ({ publishRunStop: published, publishToWorker: vi.fn() }));
const webhooks = vi.fn();
vi.mock("@/lib/webhooks", () => ({ dispatchWebhooks: webhooks }));
const chat = vi.fn();
vi.mock("@/lib/notifications", () => ({ dispatchNotifications: chat }));

describe.skipIf(!uri)("stopping one run, against a real mongod", () => {
  let db: ScopedDb;
  let stop: typeof import("./run-stop");
  let tasks: typeof import("./task-service");
  let leaseMs: number;

  const LONG_AGO = new Date("2026-01-01T00:00:00.000Z");
  const COLUMNS = [
    { id: "ready", label: "Ready", role: "approved", order: 1 },
    { id: "doing", label: "Doing", role: "active", order: 2 },
    { id: "checking", label: "Checking", role: "review", order: 3 },
    { id: "shipped", label: "Shipped", role: "done", order: 4 },
  ] as const;

  let projectId: string;
  let ann: string;
  let bob: string;
  let workerId: string;
  let seq = 0;

  const startedAt = new Date();
  const person = (userId: string, managesWorkers = false): Parameters<typeof stop.runStopView>[2] => ({ userId, managesWorkers });

  async function user(username: string, fullName = username) {
    const made = await db.User.create({ username: `${username}-${++seq}`, fullName, email: `${username}-${seq}@example.com`, password: "x", role: "member" });
    return String(made._id);
  }

  async function runningTask(over: Record<string, unknown> = {}, execution: Record<string, unknown> = {}) {
    const made = await db.Task.create({
      project: projectId,
      taskNumber: ++seq,
      title: "A task a machine runs",
      status: "doing",
      createdBy: bob,
      assignee: ann,
      assignedBy: ann,
      execution: { assignedByRun: false, workerId, runId: "run-1", attempts: 1, statusBefore: "ready", startedAt, phase: "agent", ...execution },
      ...over,
    });
    return String(made._id);
  }

  const OVERDUE =
    "The run was stopped by Ann Example. It was past its two-hour limit, so it was ended without waiting for its machine. " +
    "Work it had not pushed may be on that machine only.";

  async function machineUser() {
    const { workerUsername } = await import("./worker-user");
    await db.User.create({ username: workerUsername(workerId), fullName: "Ann's Mac", email: "", password: "x", role: "member", kind: "machine" });
  }

  const ask = (taskId: string, who = person(ann), at = startedAt) => stop.askToStop(db, projectId, taskId, at.toISOString(), who);
  const read = async (taskId: string) => (await db.Task.findOne({ _id: taskId, project: projectId }).lean())!;
  const history = async (taskId: string) => db.ActivityLog.find({ task: taskId }).sort({ _id: 1 }).lean();

  beforeAll(async () => {
    const target = new URL(uri!);
    target.pathname = "/run_stop_integration";
    process.env.MONGODB_URI = target.toString();
    const { connectDB } = await import("./db");
    await connectDB();
    await mongoose.connection.dropDatabase();
    const { scopedToDefaultOrganisation } = await import("./db-scope");
    db = scopedToDefaultOrganisation();
    stop = await import("./run-stop");
    tasks = await import("./task-service");
    leaseMs = (await import("./execution-lease")).EXECUTION_LEASE_MS;
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    bob = await user("bob");
    ann = await user("ann", "Ann Example");
    const project = await db.Project.create({ key: `S${++seq}`, name: "Stops", columns: [...COLUMNS], createdBy: bob });
    projectId = String(project._id);
    const worker = await db.Worker.create({
      name: `mac-${seq}`,
      host: "mac",
      protocolVersion: 1,
      owner: bob,
      credentialHash: `hash-${seq}`,
      enabled: true,
      capabilities: ["gate-commands", "stop-run"],
      lastSeenAt: new Date(),
    });
    workerId = String(worker._id);
  });

  it("marks the run by its id, tells its machine, and writes one line of history however often it is asked", async () => {
    const taskId = await runningTask();

    expect(await ask(taskId)).toEqual({ ok: true });
    expect(await ask(taskId)).toEqual({ ok: true });

    const { execution } = await read(taskId);
    expect(execution.stop).toMatchObject({ runId: "run-1" });
    expect(String(execution.stop!.by)).toBe(ann);
    expect(published).toHaveBeenCalledTimes(1);
    expect(published).toHaveBeenCalledWith(workerId, { runId: "run-1", projectId, taskId, by: "Ann Example" });
    expect((await history(taskId)).map((row) => row.action)).toEqual(["stop_asked"]);
    expect(await stop.stopsFor(db, workerId)).toEqual([{ runId: "run-1", projectId, taskId, by: "Ann Example" }]);
  });

  it("marks nothing when the run on the page has ended and the next one holds the task", async () => {
    const taskId = await runningTask({}, { runId: "run-2", startedAt: new Date(startedAt.getTime() + 60_000) });

    expect(await ask(taskId)).toMatchObject({ ok: false, status: 409, error: stop.ANOTHER_RUN });
    expect((await read(taskId)).execution.stop).toBeUndefined();
  });

  it("marks nothing when the next run takes the task between the check and the write", async () => {
    const taskId = await runningTask();
    const updateOne = db.Task.updateOne.bind(db.Task);
    vi.spyOn(db.Task, "updateOne").mockImplementationOnce((async (...args: Parameters<typeof updateOne>) => {
      await updateOne({ _id: taskId, project: projectId }, { $set: { "execution.runId": "run-2" } });
      return updateOne(...args);
    }) as never);

    expect(await ask(taskId)).toMatchObject({ ok: false, status: 409, error: stop.ANOTHER_RUN });
    expect((await read(taskId)).execution.stop).toBeUndefined();
    expect(await history(taskId)).toEqual([]);
  });

  it("marks nothing for an assignee who lost the task between the check and the write", async () => {
    const taskId = await runningTask();
    const updateOne = db.Task.updateOne.bind(db.Task);
    vi.spyOn(db.Task, "updateOne").mockImplementationOnce((async (...args: Parameters<typeof updateOne>) => {
      await updateOne({ _id: taskId, project: projectId }, { $set: { assignee: bob } });
      return updateOne(...args);
    }) as never);

    expect(await ask(taskId)).toMatchObject({ ok: false, status: 403 });
    expect((await read(taskId)).execution.stop).toBeUndefined();
  });

  it("lets the assignee, the machine's owner and who manages workers ask, and nobody else", async () => {
    const carol = await user("carol");
    expect(await ask(await runningTask(), person(ann))).toEqual({ ok: true });
    expect(await ask(await runningTask(), person(bob))).toEqual({ ok: true });
    expect(await ask(await runningTask(), person(carol, true))).toEqual({ ok: true });
    expect(await ask(await runningTask(), person(carol))).toMatchObject({ ok: false, status: 403, error: stop.NOT_YOURS_TO_STOP });
  });

  it("finds no run of another board for somebody who manages this one's workers", async () => {
    const taskId = await runningTask();
    const other = await db.Project.create({ key: `O${++seq}`, name: "Other", columns: [...COLUMNS], createdBy: bob });
    const manager = person(await user("dave"), true);

    expect(await stop.askToStop(db, String(other._id), taskId, startedAt.toISOString(), manager)).toMatchObject({ ok: false, status: 404 });
    expect((await read(taskId)).execution.stop).toBeUndefined();
  });

  it("says that the machine was removed, rather than that its worker is too old", async () => {
    await db.Worker.deleteOne({ _id: workerId });
    const taskId = await runningTask();

    expect(await ask(taskId)).toMatchObject({ ok: false, status: 409, error: stop.MACHINE_REMOVED });
    expect(await stop.runStopView(db, await read(taskId), person(ann))).toMatchObject({ allowed: true, unavailable: stop.MACHINE_REMOVED });
  });

  it("neither tells another machine of the stop nor lets it settle the run", async () => {
    const taskId = await runningTask();
    await ask(taskId);
    const other = String(new mongoose.Types.ObjectId());

    expect(await stop.stopsFor(db, other)).toEqual([]);
    expect(await tasks.settleStoppedRun(db, projectId, taskId, { workerId: other, runId: "run-1" })).toBeNull();
    expect(await tasks.releaseTask(db, projectId, taskId, { workerId: other, actorId: bob })).toBeNull();
    expect((await read(taskId)).status).toBe("doing");
  });

  it("refuses for a machine whose worker cannot, and for a task nothing runs", async () => {
    await db.Worker.updateOne({ _id: workerId }, { $set: { capabilities: ["gate-commands"] } });
    expect(await ask(await runningTask())).toMatchObject({ ok: false, status: 409, error: stop.WORKER_TOO_OLD });

    const idle = await db.Task.create({ project: projectId, taskNumber: ++seq, title: "Idle", status: "ready", createdBy: bob, assignee: ann });
    expect(await ask(String(idle._id))).toMatchObject({ ok: false, status: 409, error: stop.NO_RUN });
  });

  it("settles into the review column found by its role, with the attempt back exactly once", async () => {
    const taskId = await runningTask({}, { attempts: 2 });
    await ask(taskId);

    const settled = await tasks.settleStoppedRun(db, projectId, taskId, { workerId, runId: "run-1" });
    const again = await tasks.settleStoppedRun(db, projectId, taskId, { workerId, runId: "run-1" });

    expect(settled?.status).toBe("checking");
    expect(again).toBeNull();
    const after = await read(taskId);
    expect(after.status).toBe("checking");
    expect(after.execution.attempts).toBe(1);
    expect(after.execution.runId).toBeUndefined();
    expect(after.execution.stop).toBeUndefined();
    expect(after.execution.phase).toBeUndefined();
  });

  it("says who stopped it in the history, the webhook and the chat", async () => {
    const taskId = await runningTask();
    await ask(taskId);
    await tasks.settleStoppedRun(db, projectId, taskId, { workerId, runId: "run-1" });

    const rows = await history(taskId);
    expect(rows.map((row) => [row.action, String(row.user)])).toEqual([["stop_asked", ann], ["status_changed", ann]]);
    expect(rows[1]).toMatchObject({ oldValue: "doing", newValue: "checking" });
    for (const sent of [webhooks, chat]) {
      expect(sent).toHaveBeenCalledWith(db, projectId, "status_changed", expect.objectContaining({ data: { oldStatus: "doing", newStatus: "checking", runStoppedBy: "Ann Example" } }));
    }
  });

  it("never settles a run nobody stopped, nor the one after the stopped one", async () => {
    const untouched = await runningTask();
    expect(await tasks.settleStoppedRun(db, projectId, untouched, { workerId })).toBeNull();

    const next = await runningTask({}, { runId: "run-2", stop: { runId: "run-1", by: ann, at: new Date() } });
    expect(await tasks.settleStoppedRun(db, projectId, next, { workerId })).toBeNull();
    expect(await tasks.settleStoppedRun(db, projectId, next, { workerId, runId: "run-1" })).toBeNull();
    expect((await read(next)).status).toBe("doing");
  });

  it.each([true, false])("turns any hand-back of a marked run into the stop (refund: %s)", async (refund) => {
    const taskId = await runningTask();
    await ask(taskId);

    const released = await tasks.releaseTask(db, projectId, taskId, { workerId, actorId: bob, refund });

    expect(released?.status).toBe("checking");
    expect((await read(taskId)).execution.attempts).toBe(0);
  });

  describe("a mark the release before this one left on the task when it ended the run", () => {
    const nextRun = (execution: Record<string, unknown> = {}) =>
      runningTask({}, { runId: "run-2", stop: { runId: "run-1", by: bob, at: LONG_AGO }, ...execution });
    const byTheOldDeploy = async (taskId: string, set: Record<string, unknown>) => {
      await db.Task.updateOne(
        { _id: taskId, project: projectId },
        { $set: set, $unset: { "execution.runId": "", "execution.phase": "", "execution.phaseAt": "", "execution.phaseSeq": "" } }
      );
      await db.Task.updateOne(
        { _id: taskId, project: projectId },
        { $set: { status: "doing", "execution.runId": "run-2", "execution.startedAt": startedAt, "execution.attempts": 1 } }
      );
    };

    it.each([
      ["a release", { status: "ready", "execution.attempts": 0 }],
      ["the sweep", { status: "ready" }],
      ["a forced drag", { status: "checking" }],
    ])("is not the next run's after %s: that one reads as running, and can be stopped", async (_how, set) => {
      const taskId = await runningTask();
      await ask(taskId, person(bob));
      await byTheOldDeploy(taskId, set);
      published.mockClear();

      expect((await read(taskId)).execution).toMatchObject({ runId: "run-2", stop: { runId: "run-1" } });
      expect(await stop.runStopView(db, await read(taskId), person(ann))).not.toHaveProperty("askedBy");
      expect(tasks.toApiExecution((await read(taskId)).execution)).not.toHaveProperty("stopAskedAt");
      expect(await stop.stopsFor(db, workerId)).toEqual([]);

      expect(await ask(taskId)).toEqual({ ok: true });
      expect(published).toHaveBeenCalledWith(workerId, { runId: "run-2", projectId, taskId, by: "Ann Example" });
      expect((await read(taskId)).execution.stop).toMatchObject({ runId: "run-2" });
      expect((await tasks.settleStoppedRun(db, projectId, taskId, { workerId, runId: "run-2" }))?.status).toBe("checking");
    });

    it.each([
      [true, 0],
      [false, 1],
    ])("does not turn the next run's release into a stop (refund: %s)", async (refund, attempts) => {
      const taskId = await nextRun();

      expect((await tasks.releaseTask(db, projectId, taskId, { workerId, actorId: bob, refund }))?.status).toBe("ready");

      const after = await read(taskId);
      expect(after.execution.attempts).toBe(attempts);
      expect(after.execution.stop).toBeUndefined();
    });

    it("does not keep the next run from the sweep", async () => {
      const taskId = await nextRun({ startedAt: LONG_AGO });

      expect(await tasks.releaseExpiredTasks(db, projectId)).toBe(1);

      const after = await read(taskId);
      expect(after.status).toBe("ready");
      expect(after.execution.attempts).toBe(1);
      expect(await db.Comment.countDocuments({ task: taskId })).toBe(0);
    });

    it("does not read as this person's stop when theirs was not written", async () => {
      const taskId = await nextRun();
      const updateOne = db.Task.updateOne.bind(db.Task);
      vi.spyOn(db.Task, "updateOne").mockImplementationOnce((async (...args: Parameters<typeof updateOne>) => {
        await updateOne({ _id: taskId, project: projectId }, { $set: { assignee: bob } });
        return updateOne(...args);
      }) as never);

      expect(await ask(taskId)).toEqual({ ok: false, status: 403, error: stop.NOT_YOURS_TO_STOP });
    });
  });

  it.each([
    ["missing", { $unset: { "execution.runId": "" } }],
    ["null", { $set: { "execution.runId": null } }],
  ])("releases a run with no mark, and nothing without a run (run id %s)", async (_what, withoutRun) => {
    const held = await runningTask();
    expect((await tasks.releaseTask(db, projectId, held, { workerId, refund: false }))?.status).toBe("ready");

    const idle = await runningTask({}, { startedAt: LONG_AGO });
    await db.Task.updateOne({ _id: idle, project: projectId }, withoutRun);
    const { NOT_STOPPED } = await import("./task-service");
    expect(await db.Task.countDocuments({ _id: idle, ...NOT_STOPPED })).toBe(1);
    expect(await tasks.releaseTask(db, projectId, idle, { workerId })).toBeNull();
    expect(await tasks.releaseExpiredTasks(db, projectId)).toBe(0);
    expect((await read(idle)).status).toBe("doing");
  });

  it("ends by an expired stop only the run that stop is for, though the next one was stopped too", async () => {
    const taskId = await runningTask({}, { runId: "run-2", stop: { runId: "run-2", by: bob, at: new Date() } });

    expect(await tasks.endOverdueStop(db, projectId, taskId, "run-1")).toBe(false);

    expect((await read(taskId)).execution).toMatchObject({ runId: "run-2", stop: { runId: "run-2" } });
  });

  const claim = (runId: string) => tasks.claimNextTask(db, projectId, workerId, runId, ann, bob);
  const agent = new mongoose.Types.ObjectId();

  it("is not claimed again by itself, where the next task is", async () => {
    const taskId = await runningTask({ agent });
    await ask(taskId);
    await tasks.settleStoppedRun(db, projectId, taskId, { workerId, runId: "run-1" });
    const next = await runningTask({ agent, status: "ready" }, { runId: undefined, attempts: 0 });

    expect(String((await claim("run-8"))?._id)).toBe(next);
    expect(await claim("run-9")).toBeNull();
    expect((await read(taskId)).status).toBe("checking");
  });

  describe("a task whose question was answered, which one machine can go on from (BP-1268)", () => {
    const MINUTE = 60_000;
    async function answered({ minutesAgo = 1, workKept = true } = {}) {
      const { askQuestion, answerQuestion } = await import("./task-questions");
      const taskId = await runningTask({ agent }, { lastRunId: "run-1" });
      const question = { kind: "question" as const, text: "Which database?", reason: "", options: [], recommended: "", step: "implement", stepName: "Implement", stepIndex: 0, workKept };
      await askQuestion(db, { taskId, runId: "run-1", workerId, actorId: bob }, question);
      const questionId = String((await db.Task.findOne({ _id: taskId, project: projectId }).select("+question").lean())!.question!._id);
      expect((await answerQuestion(db, { projectId, taskId, questionId, actorId: ann }, { option: "", text: "Postgres" })).ok).toBe(true);
      await db.Task.updateOne({ _id: taskId, project: projectId }, { $set: { "question.answer.at": new Date(Date.now() - minutesAgo * MINUTE) } });
      return taskId;
    }
    const OTHER = String(new mongoose.Types.ObjectId());
    const claimBy = async (machine: string, alive: string[]) =>
      String((await tasks.claimNextTask(db, projectId, machine, "run-9", ann, bob, [], alive))?._id);

    it("is left to that machine while it is alive, and the other one gets the next task", async () => {
      const taskId = await answered();
      const next = await runningTask({ agent, status: "ready" }, { runId: undefined, attempts: 0 });

      expect(await claimBy(OTHER, [workerId])).toBe(next);
      expect(await claimBy(OTHER, [workerId])).toBe("undefined");
      expect(await claimBy(workerId, [OTHER])).toBe(taskId);
    });

    it.each([
      ["that machine is away", {}, []],
      ["ten minutes have passed", { minutesAgo: 11 }, ["holder"]],
      ["that machine kept nothing", { workKept: false }, ["holder"]],
    ])("goes to another machine when %s", async (_when, over, alive) => {
      const taskId = await answered(over);
      expect(await claimBy(OTHER, alive.map(() => workerId))).toBe(taskId);
    });
  });

  it("keeps a finished run's own ending, and drops the mark with it", async () => {
    const taskId = await runningTask();
    await ask(taskId);

    const moved = await tasks.changeStatus(db, projectId, taskId, "shipped", bob, { workerId } as never);

    expect(moved.ok).toBe(true);
    const after = await read(taskId);
    expect(after.status).toBe("shipped");
    expect(after.execution.stop).toBeUndefined();
    expect(after.execution.attempts).toBe(1);
  });

  it("is moved to review by a stop whatever Done asks for, and a stopped run that had merged waits there when Done refuses it", async () => {
    await db.Project.updateOne({ _id: projectId }, { $set: { columnRules: [{ column: "shipped", rule: "checklist", categories: ["feature"] }] } });
    const task = { category: "feature", checklist: [{ text: "It works", done: false }] };

    const stopped = await runningTask(task);
    await ask(stopped);
    await tasks.settleStoppedRun(db, projectId, stopped, { workerId, runId: "run-1" });
    expect(await read(stopped)).toMatchObject({ status: "checking", execution: { attempts: 0 } });
    expect((await history(stopped)).map((row) => row.action)).toEqual(["stop_asked", "status_changed"]);

    const merged = await runningTask(task);
    await ask(merged);
    expect((await tasks.changeStatus(db, projectId, merged, "shipped", bob, { workerId })).ok).toBe(true);
    const { status, execution } = await read(merged);
    expect({ status, runId: execution.runId, stop: execution.stop }).toEqual({ status: "checking", runId: undefined, stop: undefined });
    expect((await history(merged)).map((row) => row.action)).toEqual(["stop_asked", "rule_refused", "status_changed"]);
    expect(await stop.stopsFor(db, workerId)).toEqual([]);
  });

  it("sends a stopped run whose machine never answered to review once its lease is over, attempt back", async () => {
    await machineUser();
    const taskId = await runningTask({}, { startedAt: LONG_AGO, stop: { runId: "run-1", by: ann, at: new Date() } });

    expect(await tasks.releaseExpiredTasks(db, projectId)).toBe(1);
    expect(await tasks.releaseExpiredTasks(db, projectId)).toBe(0);

    const after = await read(taskId);
    expect(after.status).toBe("checking");
    expect(after.execution.attempts).toBe(0);
    const said = await db.Comment.find({ task: taskId }).lean();
    expect(said.map((comment) => comment.body)).toEqual([OVERDUE]);
  });

  it("leaves a run to its stop when the stop lands between the sweep's read and its write", async () => {
    const taskId = await runningTask({}, { startedAt: LONG_AGO });
    const { Task } = await import("@/models/task");
    const write = Task.findOneAndUpdate.bind(Task) as (...args: unknown[]) => unknown;
    vi.spyOn(Task, "findOneAndUpdate").mockImplementationOnce((async (...args: unknown[]) => {
      await db.Task.updateOne({ _id: taskId, project: projectId }, { $set: { "execution.stop": { runId: "run-1", by: ann, at: new Date() } } });
      return write(...args);
    }) as never);

    expect(await tasks.releaseExpiredTasks(db, projectId)).toBe(0);
    expect((await read(taskId)).status).toBe("doing");

    expect(await tasks.releaseExpiredTasks(db, projectId)).toBe(1);
    const after = await read(taskId);
    expect(after.status).toBe("checking");
    expect(after.execution.attempts).toBe(0);
  });

  it("ends it at once when the lease was over before anybody asked, claiming nothing about the machine", async () => {
    await machineUser();
    const old = new Date(Date.now() - leaseMs - 60_000);
    const taskId = await runningTask({}, { startedAt: old });

    expect(await ask(taskId, person(ann), old)).toEqual({ ok: true });

    expect((await read(taskId)).status).toBe("checking");
    const said = await db.Comment.find({ task: taskId }).lean();
    expect(said.map((comment) => comment.body)).toEqual([OVERDUE]);
  });

  it("has the person move the task, and the system write what it says of the machine", async () => {
    await machineUser();
    const { actingThrough } = await import("./activity-source");
    const old = new Date(Date.now() - leaseMs - 60_000);
    const taskId = await runningTask({}, { startedAt: old });

    await actingThrough({ source: "web-ui" }, () => ask(taskId, person(ann), old));

    expect((await history(taskId)).map((row) => [row.action, row.source])).toEqual([
      ["stop_asked", "web-ui"],
      ["status_changed", "web-ui"],
      ["comment_added", "system"],
    ]);
    expect((await db.Comment.find({ task: taskId }).lean()).map((comment) => comment.source)).toEqual(["system"]);
  });

  it("ends the run it was asked about, however many expired ones the board has", async () => {
    const old = new Date(Date.now() - leaseMs - 60_000);
    const others: string[] = [];
    for (let i = 0; i < 50; i++) others.push(await runningTask({}, { startedAt: LONG_AGO }));
    const taskId = await runningTask({}, { startedAt: old });

    expect(await ask(taskId, person(ann), old)).toEqual({ ok: true });

    expect((await read(taskId)).status).toBe("checking");
    expect((await read(others[0])).status).toBe("doing");
  });

  it("ends a run already stopped when somebody asks again after its lease", async () => {
    const old = new Date(Date.now() - leaseMs - 60_000);
    const taskId = await runningTask({}, { startedAt: old, stop: { runId: "run-1", by: ann, at: new Date() } });

    expect(await ask(taskId, person(bob), old)).toEqual({ ok: true });

    const after = await read(taskId);
    expect(after.status).toBe("checking");
    expect((await history(taskId)).map((row) => String(row.user))).toEqual([ann]);
  });

  it("ends a run past its lease on a worker too old to be asked", async () => {
    await db.Worker.updateOne({ _id: workerId }, { $set: { capabilities: [] } });
    const old = new Date(Date.now() - leaseMs - 60_000);
    const taskId = await runningTask({}, { startedAt: old });

    expect(await ask(taskId, person(ann), old)).toEqual({ ok: true });
    expect((await read(taskId)).status).toBe("checking");
  });

  describe("what the task's page is told", () => {
    const view = async (taskId: string, who = person(ann)) => stop.runStopView(db, await read(taskId), who);

    it("offers it to those who may, and says who already asked", async () => {
      const taskId = await runningTask();
      const carol = await user("carol");

      expect(await view(taskId)).toEqual({ allowed: true, machineSilent: false, leaseOver: false });
      expect(await view(taskId, person(bob))).toMatchObject({ allowed: true });
      expect(await view(taskId, person(carol, true))).toMatchObject({ allowed: true });
      expect(await view(taskId, person(carol))).toMatchObject({ allowed: false });
      expect(await view(taskId, { ...person(ann, true), viaMachineCredential: true })).toMatchObject({ allowed: false });
      await ask(taskId);
      expect(await view(taskId)).toMatchObject({ askedBy: "Ann Example" });
    });

    it("says why on an older worker, and that the machine is silent", async () => {
      await db.Worker.updateOne({ _id: workerId }, { $set: { capabilities: [], lastSeenAt: LONG_AGO } });

      expect(await view(await runningTask())).toEqual({ allowed: true, unavailable: stop.WORKER_TOO_OLD, machineSilent: true, leaseOver: false });
    });

    it("says nothing about a task no run holds", async () => {
      expect(await view(await runningTask({}, { runId: undefined }))).toBeUndefined();
    });
  });

  it("leaves no mark and nothing to settle when the run a person stopped had already asked its question", async () => {
    const { askQuestion } = await import("./task-questions");
    const taskId = await runningTask({}, { lastRunId: "run-1" });
    await ask(taskId);

    const asked = { kind: "question" as const, text: "Which database?", reason: "", options: [], recommended: "", step: "implement", stepName: "Implement", stepIndex: 0, workKept: false };
    expect(await askQuestion(db, { taskId, runId: "run-1", workerId, actorId: bob }, asked)).toEqual({ ok: true });

    const after = await read(taskId);
    expect(after.status).toBe("checking");
    expect(after.execution.stop).toBeUndefined();
    expect(await tasks.settleStoppedRun(db, projectId, taskId, { workerId, runId: "run-1" })).toBeNull();
    expect((await read(taskId)).execution.attempts).toBe(after.execution.attempts);
  });

  it("still hands the next run the answer that the stopped one was given", async () => {
    const { lastQuestionOf, stopsSinceDelivery } = await import("./last-question");
    const question = {
      _id: new mongoose.Types.ObjectId(),
      kind: "question",
      text: "Which database?",
      reason: "",
      options: [],
      recommended: "",
      askedBy: { kind: "worker", workerId, runId: "run-0", step: "implement", stepName: "Implement", stepIndex: 0 },
      state: "answered",
      askedIn: "checking",
      returnTo: "ready",
      askedAt: new Date(Date.now() - 60_000),
      answer: { option: "", text: "Postgres", by: ann, at: new Date(Date.now() - 50_000) },
    };
    await db.Grant.create({ subject: new mongoose.Types.ObjectId(ann), relation: "member", object: new mongoose.Types.ObjectId(projectId) });
    const taskId = await runningTask({ question });
    const record = { project: projectId, task: taskId, taskKey: "S-1", worker: workerId, agentName: "Builder", startedAt, costUsd: 0 };
    await db.AgentRun.create({ ...record, runId: "run-0", outcome: "blocked", detail: "Which database?", finishedAt: new Date(Date.now() - 60_000) });
    await ask(taskId);
    await tasks.releaseTask(db, projectId, taskId, { workerId, runId: "run-1" } as never);
    await db.AgentRun.create({ ...record, runId: "run-1", outcome: "stopped", detail: "stopped by Ann Example", finishedAt: new Date() });

    const told = await lastQuestionOf(db, { projectId, taskId }, await stopsSinceDelivery(db, projectId, taskId));

    expect(told?.text).toContain("Which database?");
    expect(told?.comments.map(({ body }) => body).join()).toContain("Postgres");
  });

  it("clears an earlier run's mark and an agent session's hold when the task is claimed again", async () => {
    const hold = { user: ann, client: "Codex", sessionHash: "s", credentialHash: "c", takenAt: LONG_AGO, renewedAt: LONG_AGO, from: { status: "ready", assignee: ann } };
    const taskId = await runningTask({ agent, status: "ready", hold }, { attempts: 0, stop: { runId: "run-0", by: ann, at: new Date() } });

    expect(String((await claim("run-9"))?._id)).toBe(taskId);

    const { execution } = await read(taskId);
    expect(execution.runId).toBe("run-9");
    expect(execution.stop).toBeUndefined();
    expect((await db.Task.findOne({ _id: taskId }).select("+hold").lean())?.hold).toBeUndefined();
  });
});
