import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
// mongoose's own query matcher, so the filters below are judged by MongoDB semantics rather than
// by a hand-rolled reading of them
import sift from "sift";
import { Types } from "mongoose";
import { noAccessToAssign } from "@/lib/assignee-refusal";
import {
  COMMENT_BODY_MAX_LENGTH,
  CRITERION_TEXT_MAX_LENGTH,
  MAX_CHECKLIST_ITEMS,
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
} from "@/lib/identifiers";
import { BoardCannotClaim } from "@/lib/claim-refusal";

// MongoDB's $cond treats only false, null, 0 and missing as false. An **empty string is true** —
// the opposite of JavaScript. `execution.workerId` defaults to "", so an expression that leaned on
// truthiness cleared the assignee of every task that had ever carried an execution subdocument,
// on every ordinary status change. It shipped, because asserting the *shape* of an expression
// cannot notice what the shape means. This runs it instead.
function mongoTruthy(value: unknown): boolean {
  return !(value === false || value === null || value === undefined || value === 0);
}

function evaluateExpr(expr: unknown, doc: Record<string, unknown>): unknown {
  if (typeof expr === "string" && expr.startsWith("$")) {
    return expr
      .slice(1)
      .split(".")
      .reduce<unknown>((at, key) => (at as Record<string, unknown>)?.[key], doc);
  }
  if (!expr || typeof expr !== "object" || Array.isArray(expr)) return expr;

  const [op, args] = Object.entries(expr as Record<string, unknown>)[0];
  // A document literal, not an operator — what `$mergeObjects` is handed. Aggregation reads any
  // object whose keys are not operators as a document whose values are themselves expressions.
  if (!op.startsWith("$")) {
    return Object.fromEntries(
      Object.entries(expr as Record<string, unknown>).map(([key, value]) => [
        key,
        evaluateExpr(value, doc),
      ])
    );
  }
  const list = (Array.isArray(args) ? args : [args]).map((a) => evaluateExpr(a, doc));

  if (op === "$cond") return mongoTruthy(list[0]) ? list[1] : list[2];
  if (op === "$ifNull") return list[0] === undefined || list[0] === null ? list[1] : list[0];
  if (op === "$ne") return list[0] !== list[1];
  if (op === "$eq") return list[0] === list[1];
  if (op === "$and") return list.every(mongoTruthy);
  if (op === "$in") return (list[1] as unknown[]).includes(list[0]);
  if (op === "$add") return list.reduce<number>((sum, value) => sum + (value as number), 0);
  if (op === "$lt") return (list[0] as number) < (list[1] as number);
  if (op === "$mergeObjects")
    return Object.assign({}, ...list.map((entry) => entry ?? {})) as Record<string, unknown>;
  throw new Error(`the evaluator does not know ${op}`);
}


// Every path that hands a task back to the board became a pipeline update when the assignment
// started travelling with the run, so the shape these read is [{ $set }, { $unset }] rather than
// { $set, $unset }. Both are accepted so the tests say what they mean rather than what Mongo wants.
function setStage(update: unknown): Record<string, unknown> {
  if (Array.isArray(update)) {
    const stage = update.find((s) => s && typeof s === "object" && "$set" in s) as
      | { $set: Record<string, unknown> }
      | undefined;
    return stage?.$set ?? {};
  }
  return ((update as { $set?: Record<string, unknown> }).$set ?? {}) as Record<string, unknown>;
}

function unsetKeys(update: unknown): string[] {
  if (Array.isArray(update)) {
    const stage = update.find((s) => s && typeof s === "object" && "$unset" in s) as
      | { $unset: string[] | Record<string, string> }
      | undefined;
    const value = stage?.$unset;
    return Array.isArray(value) ? value : Object.keys(value ?? {});
  }
  return Object.keys((update as { $unset?: Record<string, string> }).$unset ?? {});
}


const findOneAndUpdate = vi.fn();
const taskCreate = vi.fn();
const projectFindOneAndUpdate = vi.fn();
const updateMany = vi.fn();
const updateOne = vi.fn();
const findOne = vi.fn();
const find = vi.fn();
const findByIdAndUpdate = vi.fn();
const projectFindOne = vi.fn();
const userFindOne = vi.fn();
// The notification mails name the person who moved the task, so every announcing path resolves
// the actor's username now
const userFindById = vi.fn(() => ({ lean: async () => ({ username: "actor", fullName: "Ada Actor" }) }));
const commentCreate = vi.fn(async () => ({ _id: "c1" }));
const createNotificationsMock = vi.fn();
const notifyBoardFeedMock = vi.fn();
const collectRecipientsMock = vi.fn((_task?: unknown): string[] => []);
const resolveMentionsMock = vi.fn(
  async (_db?: unknown, _body?: string): Promise<{ id: string; username: string; fullName: string }[]> => []
);
const workerFindOne = vi.fn();
const taskFindById = vi.fn();
// Whether this occurrence has already minted its successor. Null is "not yet", which is what
// every closing task that is not being asked about recurrence twice answers.
const taskExists = vi.fn(async (_filter?: unknown): Promise<unknown> => null);

const raiseBoardVersion = vi.hoisted(() => vi.fn());
vi.mock("@/lib/board-version", () => ({ raiseBoardVersion }));
vi.mock("./db", () => ({ connectDB: vi.fn() }));
const drainTriage = vi.fn(async (_db?: unknown, _options?: unknown) => {});
vi.mock("@/ee/ai/triage", () => ({ drainTriage }));
vi.mock("@/models/worker", () => ({ Worker: { findOne: workerFindOne } }));
// The real schema, because `order` and `description` are guarded by asking the schema's own
// caster rather than restating it. A mock without one cannot answer, the guard cannot tell "I
// could not ask" from "the value is wrong", and every assertion below would be measuring a stub.
vi.mock("@/models/task", async () => ({
  Task: {
    schema: (await vi.importActual<typeof import("@/models/task")>("@/models/task")).Task.schema,
    updateMany, updateOne, find, create: taskCreate, exists: taskExists,
    findOne: (filter: Record<string, unknown>, ...rest: unknown[]) =>
      ("project" in filter ? findOne : taskFindById)(filter, ...rest),
    findOneAndUpdate: (filter: Record<string, unknown>, ...rest: unknown[]) =>
      ("project" in filter ? findOneAndUpdate : findByIdAndUpdate)(filter, ...rest),
  },
}));
vi.mock("@/models/project", () => ({ Project: { findOne: projectFindOne, findOneAndUpdate: projectFindOneAndUpdate } }));
const userExists = vi.fn(async (_filter?: unknown) => ({ _id: "active" }) as unknown);
vi.mock("@/models/user", () => ({
  User: {
    findOne: (filter: Record<string, unknown>, ...rest: unknown[]) =>
      ("username" in filter ? userFindOne : userFindById)(filter, ...rest),
    exists: userExists,
  },
}));
/**
 * Mocked as its own module, not through the User mock (BP-419). `User.findOne` here is a blanket
 * stub that answers every lookup the same way, and the PM's is one of several — so a test setting
 * it to "the person this task is moving to" would have made that person the PM, and the filter
 * would have widened to admit exactly the account those tests exist to keep out. Passing for the
 * wrong reason, in the security tests.
 */
const pmUserIdMock = vi.fn<() => Promise<string | null>>();
vi.mock("@/lib/pm/pm-user", () => ({
  pmUserId: () => pmUserIdMock(),
  PM_USERNAME: "pm",
  getPmUser: vi.fn(),
}));
const agentFindOne = vi.fn();
vi.mock("@/models/agent", () => ({ Agent: { findOne: agentFindOne } }));

/**
 * Answers with only the fields the caller's PROJECTION named, the way MongoDB does.
 *
 * A mock that ignores its arguments hands back a whole fixture whatever was asked for, which makes
 * the projection string untestable — and it is a real dependency here: drop `composition` from
 * `agentUsableOnProject`'s and `isRunnable` is false for every agent on the instance, so updateTask
 * refuses EVERY agent on EVERY task with `"undefined" has no steps in it yet`. The feature this
 * branch exists to add, off, with the suite green.
 */
function agentInTheCatalog(doc: Record<string, unknown> | null) {
  agentFindOne.mockImplementation((_filter: unknown, projection?: unknown) => {
    if (!doc) return { lean: () => Promise.resolve(null) };
    const named = String(projection ?? "").split(/\s+/).filter(Boolean);
    const visible = named.length
      ? Object.fromEntries(Object.entries(doc).filter(([key]) => key === "_id" || named.includes(key)))
      : doc;
    return { lean: () => Promise.resolve(visible) };
  });
}
const commentAuthor = vi.hoisted(() => ({ populated: { _id: "c1" } as Record<string, unknown> }));
vi.mock("@/models/comment", () => ({
  Comment: {
    create: commentCreate,
    findOne: () => ({ populate: async () => commentAuthor.populated }),
  },
}));
const sprintExists = vi.fn();
vi.mock("@/models/sprint", () => ({ Sprint: { exists: sprintExists } }));
vi.mock("@/lib/activity", () => ({ logActivity: vi.fn(), logActivities: vi.fn() }));
vi.mock("@/lib/webhooks", () => ({ dispatchWebhooks: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ dispatchNotifications: vi.fn() }));
vi.mock("@/lib/in-app-notifications", () => ({
  createNotifications: createNotificationsMock,
  collectRecipients: (task: { watchers?: string[] }) => collectRecipientsMock(task),
  resolveMentions: (db: unknown, body: string) => resolveMentionsMock(db, body),
  assigneeIdOf: () => undefined,
}));
vi.mock("@/lib/board-feed", () => ({ notifyBoardFeed: (db: unknown, p: unknown) => notifyBoardFeedMock(db, p) }));
vi.mock("@/lib/pm/triggers", () => ({ onTaskStatusChanged: vi.fn().mockResolvedValue(undefined) }));

/**
 * The rule itself is grants.ts's, and grants.test.ts runs it against real filters. What this file
 * has to show is that task-service ASKS and obeys the answer, so the answer is what is controlled
 * here — the tests below that care set it explicitly, and everything else assigns freely, the way
 * it did before BP-400.
 */
const onBoardMock = vi.fn(async (ids: string[]) => new Set(ids));
const canBeAssignedMock = vi.fn(async (_db?: unknown, _userId?: string, _projectId?: string) => true);
const readersMock = vi.fn(async (_ids: string[]): Promise<string[]> => []);
const permissionsInMock = vi.fn(async (_user: unknown, _projectId: string): Promise<string[]> => []);
vi.mock("@/lib/grants", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/grants")>()),
  canBeAssigned: (db: unknown, userId: string, projectId: string) => canBeAssignedMock(db, userId, projectId),
  recipientsWithAccess: (_db: unknown, ids: string[]) => readersMock(ids),
  onBoard: (_db: unknown, _projectId: string, ids: string[]) => onBoardMock(ids),
  permissionsIn: (_db: unknown, user: unknown, projectId: string) => permissionsInMock(user, projectId),
}));

beforeEach(() => {
  // Cleared as well as re-answered: the assertions below that count calls are otherwise reading
  // every earlier test's calls too, and pass or fail on the order the file happens to run in.
  canBeAssignedMock.mockClear();
  onBoardMock.mockReset();
  onBoardMock.mockImplementation(async (ids: string[]) => new Set(ids));
  canBeAssignedMock.mockResolvedValue(true);
  readersMock.mockReset();
  readersMock.mockResolvedValue([]);
  // claimNextTask looks the PM account up on every call (BP-419). The default is an instance that
  // has never run one, so a test saying nothing about the PM gets the pre-BP-419 filter and the
  // PM's presence is something a test has to ask for.
  pmUserIdMock.mockReset();
  pmUserIdMock.mockResolvedValue(null);
});

const {
  CLEAR_WORKER_ASSIGNEE,
  claimNextTask,
  taskPopulateFields,
  releaseTask,
  releaseExpiredTasks,
  recordTaskPhase,
  toApiExecution,
  phaseFrom,
  changeStatus,
  updateTask,
  createTask,
  addComment,
  announceStatusChange,
  MAX_EXECUTION_ATTEMPTS,
  MAX_PHASE_LENGTH,
  EXECUTION_LEASE_MS,
  personalAgentAlienTo,
  heldRunRefusal,
  CRITERION_ROWS_PER_WRITE,
} = await import("./task-service");
const { onTaskStatusChanged } = await import("@/lib/pm/triggers");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const { DEFAULT_ORGANISATION_ID } = await import("@/lib/organisation-field");
const db = scopedToDefaultOrganisation();

const { logActivity, logActivities } = await import("@/lib/activity");
const { actingThrough, currentProvenance } = await import("@/lib/activity-source");
const { dispatchWebhooks } = await import("@/lib/webhooks");
const { dispatchNotifications } = await import("@/lib/notifications");

function matches(filter: unknown, doc: unknown): boolean {
  return sift(filter as Record<string, unknown>)(doc);
}

const PHASE_KEYS = ["execution.phase", "execution.phaseAt", "execution.phaseSeq"];
// Every exit also clears the run identity, so a released worker replaying its own old runId
// reaches nothing. The claim is the exception: it sets runId in the same update.
const RUN_KEYS = [...PHASE_KEYS, "execution.runId", "execution.stop"];

// A non-default board on purpose: with the seeded columns the approved id is
// literally "todo" and the active id "in_progress", so a hardcoding
// implementation would pass every assertion below
const customBoard = {
  columns: [
    { id: "ready", label: "Ready", role: "approved", order: 1 },
    { id: "doing", label: "Doing", role: "active", order: 2 },
  ],
};

// What a claim needs on top of that: the run has to route its outcome, so a board missing the
// review or done role is refused before anything is taken (BP-512). Kept apart from customBoard,
// whose missing review column is what the release tests' "no escalation column" fallback rests on.
// The finished column is called "shipped", so an implementation comparing against the literal
// "done" fails every blocker test rather than one.
const claimableBoard = {
  columns: [
    ...customBoard.columns,
    { id: "checking", label: "Checking", role: "review", order: 3 },
    { id: "shipped", label: "Shipped", role: "done", order: 4 },
  ],
};

// The claim is an update pipeline, so $set and $unset arrive as stages rather than operators
const claimStages = (call: unknown[]) => call[1] as Record<string, never>[];
const claimSet = (call: unknown[]) => claimStages(call)[0].$set as unknown as Record<string, unknown>;

// Shared by every fixture below standing in for a machine's owner. A parseable ObjectId, because
// the claim filter casts it before writing — Mongoose does not cast an update pipeline, so this is
// the only thing standing between a ref field and a raw string reaching it.
const OWNER = "6a70afff45d39cd9bc8bb5fe";

// A document satisfying every clause of the claim filter, so a sift verdict on one built from it
// is about the clause the test varies and nothing else
const task = (over: Record<string, unknown> = {}) => ({
  organisation: DEFAULT_ORGANISATION_ID,
  project: "p1",
  status: "ready",
  assignee: OWNER,
  assignedBy: OWNER,
  agent: "a1",
  execution: { attempts: 0 },
  blockedBy: [],
  ...over,
});

describe("claimNextTask", () => {
  beforeEach(() => {
    findOneAndUpdate.mockReset();
    projectFindOne.mockReset();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(claimableBoard) });
    find.mockReset();
    find.mockReturnValue({ lean: () => Promise.resolve([]) });
  });

  // BP-1045. A claim moved a task into its active column and wrote nothing: the status history
  // read every task a worker ran as having a hole exactly where it started
  describe("leaving a row in the task's history", () => {
    const claimed = (status: string, statusBefore: string) => ({
      _id: "t1",
      status,
      execution: { statusBefore, runId: "run-1", workerId: "worker-a" },
    });

    beforeEach(() => {
      vi.mocked(logActivity).mockClear();
    });

    it("names the column the update says it came from, as the machine", async () => {
      findOneAndUpdate.mockResolvedValue(claimed("doing", "ready"));

      await claimNextTask(db, "p1", "worker-a", "run-1", OWNER, "machine-user");

      expect(logActivity).toHaveBeenCalledTimes(1);
      expect(logActivity).toHaveBeenCalledWith(db, "p1", "t1", "machine-user", "status_changed", "status", "ready", "doing");
    });

    // A board may have two approved columns; the only thing that knows which one the task left is
    // the status it had when the update read it, so the update has to carry it out
    it("has the update record the status it is leaving, read before the stage's own write", async () => {
      findOneAndUpdate.mockResolvedValue(null);

      await claimNextTask(db, "p1", "worker-a", "run-1", OWNER, "machine-user");

      const stage = setStage(findOneAndUpdate.mock.calls[0][1]);
      expect(stage["execution.statusBefore"]).toBe("$status");
      expect(stage.status).toBe("doing");
    });

    // The machine's own user is who the row is written as, never who the claim matches on: a task
    // assigned to a `worker-<id>` account was once claimable with no assignedBy check at all
    it("never lets the author reach the filter that decides what is claimed", async () => {
      findOneAndUpdate.mockResolvedValue(null);

      await claimNextTask(db, "p1", "worker-a", "run-1", OWNER, "machine-user");

      expect(JSON.stringify(findOneAndUpdate.mock.calls[0][0])).not.toContain("machine-user");
    });

    it("writes nothing when the queue was empty", async () => {
      findOneAndUpdate.mockResolvedValue(null);

      expect(await claimNextTask(db, "p1", "worker-a", "run-1", OWNER, "machine-user")).toBeNull();

      expect(logActivity).not.toHaveBeenCalled();
    });

    it("writes the row with nobody as the author when the machine has no identity yet", async () => {
      findOneAndUpdate.mockResolvedValue(claimed("doing", "ready"));

      await claimNextTask(db, "p1", "worker-a", "run-1", OWNER);

      expect(vi.mocked(logActivity).mock.calls[0][3]).toBeNull();
    });
  });

  describe("an archived task", () => {
    async function claimFilter(): Promise<Record<string, unknown>> {
      findOneAndUpdate.mockResolvedValue(null);
      await claimNextTask(db, "p1", "worker-a", "run-1", OWNER);
      return findOneAndUpdate.mock.calls[0][0];
    }

    it("is not claimable, though everything else about it qualifies", async () => {
      const filter = await claimFilter();

      expect(matches(filter, task({ archivedAt: new Date() }))).toBe(false);
    });

    it("leaves a task nobody archived claimable, whether the field is null or was never written", async () => {
      const filter = await claimFilter();

      expect(matches(filter, task({ archivedAt: null }))).toBe(true);
      expect(matches(filter, task())).toBe(true);
    });

    it("does not hold a dependent back, and is not waited for as a blocker", async () => {
      find.mockReset();
      find.mockReturnValueOnce({ lean: () => Promise.resolve([{ blockedBy: ["6a70afff45d39cd9bc8bb600"] }]) });
      find.mockReturnValueOnce({ lean: () => Promise.resolve([]) });
      findOneAndUpdate.mockResolvedValue(null);

      await claimNextTask(db, "p1", "worker-a", "run-1", OWNER);

      const [waiting, blockers] = find.mock.calls.map((call) => call[0]);
      expect(matches(waiting, { project: "p1", status: "ready", blockedBy: ["x"], organisation: DEFAULT_ORGANISATION_ID, archivedAt: new Date() })).toBe(false);
      expect(matches(blockers, { project: "p1", _id: "6a70afff45d39cd9bc8bb600", status: "doing", organisation: DEFAULT_ORGANISATION_ID, archivedAt: new Date() })).toBe(false);
    });
  });

  // A task nobody can start yet is not work, and the worker was taking it anyway: blockedBy was
  // never consulted. Judged through sift rather than by reading the filter, because what matters
  // is what MongoDB does with $nin over an array field, not that the source says "$nin".
  describe("blockers", () => {
    const shipping = claimableBoard;

    // Real ObjectId hex, not readable labels: blockedBy holds refs, and the claim now refuses ids
    // it cannot cast — labels would make every fixture here vanish before the query saw it
    const OPEN = "6a70afff45d39cd9bc8bb600";
    const FINISHED = "6a70afff45d39cd9bc8bb601";
    const ALSO_FINISHED = "6a70afff45d39cd9bc8bb602";

    // Two reads: which approved tasks name a blocker, then which of those blockers are unfinished.
    // Two waiting tasks naming the same blockers, so the second read is asked about each one once
    function boardWhere(named: string[], stillOpen: string[]) {
      find.mockReset();
      find.mockReturnValueOnce({
        lean: () =>
          Promise.resolve(named.length ? [{ blockedBy: named }, { blockedBy: named }] : []),
      });
      find.mockReturnValueOnce({
        lean: () => Promise.resolve(stillOpen.map((_id) => ({ _id }))),
      });
    }

    async function claimFilter(): Promise<Record<string, unknown>> {
      findOneAndUpdate.mockResolvedValue(null);
      await claimNextTask(db, "p1", "worker-a", "run-1", OWNER);
      return findOneAndUpdate.mock.calls[0][0];
    }

    beforeEach(() => {
      projectFindOne.mockReturnValue({ lean: () => Promise.resolve(shipping) });
    });

    it("passes over a task whose blocker is still unfinished", async () => {
      boardWhere([OPEN], [OPEN]);

      expect(matches(await claimFilter(), task({ blockedBy: [OPEN] }))).toBe(false);
    });

    it("holds a task back while any one of its blockers is open", async () => {
      boardWhere([OPEN, FINISHED], [OPEN]);

      const filter = await claimFilter();
      expect(matches(filter, task({ blockedBy: [FINISHED, OPEN] }))).toBe(false);
      expect(matches(filter, task({ blockedBy: [FINISHED] }))).toBe(true);
    });

    it("becomes claimable once every blocker has reached a done-role column", async () => {
      boardWhere([OPEN], []);

      expect(matches(await claimFilter(), task({ blockedBy: [OPEN] }))).toBe(true);
    });

    // The field has a default, but a task written before it existed has no such key at all, and
    // the guard must not quietly stop the worker on the oldest tasks on the board
    it("claims a task that predates the blockedBy field", async () => {
      boardWhere([OPEN], [OPEN]);
      const legacy = task();
      delete (legacy as Record<string, unknown>).blockedBy;

      expect(matches(await claimFilter(), legacy)).toBe(true);
    });

    // Bounded by the work waiting to start rather than by the size of the board: asking for every
    // unfinished task in the project grows the claim filter with the backlog forever
    it("asks only about the blockers the approved column actually names", async () => {
      boardWhere([OPEN], [OPEN]);

      await claimFilter();

      // Judged by what the filter selects, not by what it says. A wrong first read returns nothing,
      // `named` is empty, and the gate switches itself off silently — every other test here stubs
      // that read with names and would sail past it
      const asked = find.mock.calls[0][0];
      expect(matches(asked, task({ blockedBy: [OPEN] }))).toBe(true);
      expect(matches(asked, task({ blockedBy: [] }))).toBe(false);
      expect(matches(asked, task({ status: "doing", blockedBy: [OPEN] }))).toBe(false);
      const legacy = task();
      delete (legacy as Record<string, unknown>).blockedBy;
      expect(matches(asked, legacy)).toBe(false);
      // one entry, though two waiting tasks named it, and scoped to the project so a blocker from
      // another board is never judged against this board's idea of finished
      expect(find.mock.calls[1][0]).toEqual({
        project: "p1",
        _id: { $in: [OPEN] },
        status: { $nin: ["shipped"] },
        archivedAt: null,
        organisation: DEFAULT_ORGANISATION_ID,
      });
    });

    // A stored ref that cannot be cast would reject the claim and stop this project's worker until
    // somebody repaired the data. It reads as "not open" instead, the same as a deleted blocker
    it("keeps claiming when a stored blocker id cannot be cast", async () => {
      boardWhere(["not-an-object-id"], []);

      const filter = await claimFilter();

      expect(find).toHaveBeenCalledTimes(1);
      expect(matches(filter, task({ blockedBy: ["not-an-object-id"] }))).toBe(true);
    });

    it("does not ask a second time when nothing in the approved column names a blocker", async () => {
      boardWhere([], []);

      await claimFilter();

      expect(find).toHaveBeenCalledTimes(1);
    });

    // A board with no done column cannot express "finished", so it cannot express "blocked"
    // either. It used to have the gate skipped — every blocker read as open would have frozen
    // every dependent for good — and is now refused before the gate is consulted at all (BP-512):
    // a run on such a board had nowhere to deliver, and the worker handed the task back and
    // claimed it again on the next pass, for ever.
    it("never consults the gate on a board with no done column, which is refused outright", async () => {
      projectFindOne.mockReturnValue({
        lean: () =>
          Promise.resolve({ columns: claimableBoard.columns.filter((c) => c.role !== "done") }),
      });
      find.mockReset();

      await expect(claimNextTask(db, "p1", "worker-a", "run-1", OWNER)).rejects.toThrow(/Done/);

      expect(find).not.toHaveBeenCalled();
      expect(findOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  it("derives the source column from the approved role, not a fixed id", async () => {
    findOneAndUpdate.mockResolvedValue({ _id: "t1", taskNumber: 1 });

    await claimNextTask(db, "p1", "worker-a", "run-1", OWNER);

    const filter = findOneAndUpdate.mock.calls[0][0];
    expect(filter.status).toEqual({ $in: ["ready"] });
    expect(filter.project).toBe("p1");
  });

  /**
   * BP-381. A change somebody was still being asked about belongs to the run that produced it, and
   * that run is over the moment this claim lands: the worktree it named is rebuilt by
   * `worktree add -B` a few seconds from now, so the commit the record points at stops existing.
   *
   * Evaluated rather than read: the whole `decision` field is replaced through a `$cond`, because
   * an aggregation `$set` on a dotted path whose parent is not a document REPLACES the parent —
   * so `decision.state` alone would grow a one-field decision on every task with `decision: null`,
   * which is nearly all of them.
   */
  describe("a question still waiting on somebody (BP-1267)", () => {
    async function claimedQuestion(before: Record<string, unknown>): Promise<unknown> {
      findOneAndUpdate.mockResolvedValue({ _id: "t1", taskNumber: 1 });
      await claimNextTask(db, "p1", "worker-a", "run-1", OWNER);
      return evaluateExpr(claimSet(findOneAndUpdate.mock.calls[0]).question, before);
    }

    it("is closed by the claim, whole", async () => {
      expect(await claimedQuestion({ question: { text: "Which?", state: "open" } })).toEqual({ text: "Which?", state: "closed" });
    });

    it("is left alone once answered, and not made up where there is none", async () => {
      expect(await claimedQuestion({ question: { text: "Which?", state: "answered" } })).toEqual({ text: "Which?", state: "answered" });
      expect(await claimedQuestion({})).toBeUndefined();
    });
  });

  describe("a change still waiting on somebody", () => {
    async function claimedDecision(before: unknown): Promise<unknown> {
      findOneAndUpdate.mockResolvedValue({ _id: "t1", taskNumber: 1 });
      await claimNextTask(db, "p1", "worker-a", "run-1", OWNER);
      const expr = claimSet(findOneAndUpdate.mock.calls[0]).decision;
      return evaluateExpr(expr, { decision: before } as Record<string, unknown>);
    }

    it.each(["pending", "accepted", "declined", "refused", "failed"])(
      "is superseded when it was %s",
      async (state) => {
        expect(await claimedDecision({ commit: "abc", state })).toEqual({
          commit: "abc",
          state: "superseded",
        });
      }
    );

    it("is left alone once it has settled", async () => {
      expect(await claimedDecision({ commit: "abc", state: "delivered" })).toEqual({
        commit: "abc",
        state: "delivered",
      });
    });

    // Which is nearly every task on the board: `decision` defaults to null, and a claim must not
    // turn that into a decision made of one field
    it("leaves a task that never had one exactly as it was", async () => {
      expect(await claimedDecision(null)).toBeNull();
      expect(await claimedDecision(undefined)).toBeUndefined();
    });
  });

  it("derives the claimed status from the active role, not a fixed id", async () => {
    findOneAndUpdate.mockResolvedValue({ _id: "t1", taskNumber: 1 });

    await claimNextTask(db, "p1", "worker-a", "run-1", OWNER);

    expect(claimSet(findOneAndUpdate.mock.calls[0]).status).toBe("doing");
  });

  // Refused, not null: null is what an empty queue answers, and for as long as a board with no
  // column to claim into answered the same, the worker's poll read as idle rather than broken
  // (BP-512). Asserted through the class AND the words, because the route hands the words to the
  // worker and a message naming the wrong role would pass the class alone.
  it("refuses, naming the role, when the board has no active column to claim into", async () => {
    projectFindOne.mockReturnValue({
      lean: () => Promise.resolve({ columns: [{ id: "ready", role: "approved", order: 1 }] }),
    });

    const claim = claimNextTask(db, "p1", "worker-a", "run-1", OWNER);
    await expect(claim).rejects.toBeInstanceOf(BoardCannotClaim);
    await expect(claim).rejects.toThrow(/no column meaning In progress/);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("refuses, naming the role, when the board has no approved column to claim from", async () => {
    projectFindOne.mockReturnValue({
      lean: () => Promise.resolve({ columns: [{ id: "doing", role: "active", order: 1 }] }),
    });

    const claim = claimNextTask(db, "p1", "worker-a", "run-1", OWNER);
    await expect(claim).rejects.toBeInstanceOf(BoardCannotClaim);
    await expect(claim).rejects.toThrow(/no column meaning Ready to pick up/);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  // The two roles the claim itself never writes but the run needs to end. A task claimed onto a
  // board without them was handed back at run start with the attempt refunded, and claimed again
  // on the next pass without a poll interval — a comment on the task every iteration, for ever.
  it("refuses a board with no review column, where a run could not put its result", async () => {
    projectFindOne.mockReturnValue({
      lean: () =>
        Promise.resolve({
          columns: claimableBoard.columns.filter((c) => c.role !== "review"),
        }),
    });

    const claim = claimNextTask(db, "p1", "worker-a", "run-1", OWNER);
    await expect(claim).rejects.toBeInstanceOf(BoardCannotClaim);
    await expect(claim).rejects.toThrow(/no column meaning Awaiting review/);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("refuses a board with no done column, where a run could not deliver", async () => {
    projectFindOne.mockReturnValue({
      lean: () =>
        Promise.resolve({ columns: claimableBoard.columns.filter((c) => c.role !== "done") }),
    });

    const claim = claimNextTask(db, "p1", "worker-a", "run-1", OWNER);
    await expect(claim).rejects.toBeInstanceOf(BoardCannotClaim);
    await expect(claim).rejects.toThrow(/no column meaning Done/);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
  });

  it("orders by board position, never lexicographically by priority", async () => {
    findOneAndUpdate.mockResolvedValue({ _id: "t1", taskNumber: 1 });

    await claimNextTask(db, "p1", "worker-a", "run-1", OWNER);

    const options = findOneAndUpdate.mock.calls[0][2];
    expect(options.sort).toEqual({ order: 1, createdAt: 1 });
    expect(options.sort.priority).toBeUndefined();
  });

  it("claims tasks that predate the execution subdocument", async () => {
    findOneAndUpdate.mockResolvedValue({ _id: "t1", taskNumber: 1 });

    await claimNextTask(db, "p1", "worker-a", "run-1", OWNER);

    const filter = findOneAndUpdate.mock.calls[0][0];
    expect(filter.$or).toEqual([
      { "execution.attempts": { $exists: false } },
      { "execution.attempts": { $lt: MAX_EXECUTION_ATTEMPTS } },
    ]);
  });

  it("stamps worker identity and increments attempts", async () => {
    findOneAndUpdate.mockResolvedValue({ _id: "t1", taskNumber: 1 });

    await claimNextTask(db, "p1", "worker-a", "run-1", OWNER);

    const set = claimSet(findOneAndUpdate.mock.calls[0]);
    // Wrapped, because this is a pipeline `$set` and a bare string starting with `$` would be read
    // as a field path. What that means in a real database is claim-ownership.spec.ts's subject —
    // this only pins that the wrapper is still here (BP-329).
    expect(set["execution.workerId"]).toEqual({ $literal: "worker-a" });
    expect(set["execution.runId"]).toEqual({ $literal: "run-1" });
    // Incremented inside the pipeline, where the missing field has to be read as zero first: $inc
    // creates it, but a pipeline $set computing on it does not
    expect(set["execution.attempts"]).toEqual({
      $add: [{ $ifNull: ["$execution.attempts", 0] }, 1],
    });
  });

  // BP-758: the run's outcome record arrives after its final status has unset runId, and is matched
  // to this machine's run by this copy, which nothing but the next claim overwrites
  it("keeps the run's id where the end of the run does not clear it", async () => {
    findOneAndUpdate.mockResolvedValue({ _id: "t1", taskNumber: 1 });

    await claimNextTask(db, "p1", "worker-a", "run-1", OWNER);

    expect(claimSet(findOneAndUpdate.mock.calls[0])["execution.lastRunId"]).toEqual({
      $literal: "run-1",
    });
  });

  // Each run counts its phases from one, so a phaseSeq left behind by an earlier run would make
  // the ordering guard swallow the first events of this one
  it("drops any phase an earlier run left on the task", async () => {
    findOneAndUpdate.mockResolvedValue({ _id: "t1", taskNumber: 1 });

    await claimNextTask(db, "p1", "worker-a", "run-1", OWNER);

    expect(claimStages(findOneAndUpdate.mock.calls[0])[1].$unset).toEqual([...PHASE_KEYS, "execution.stop", "hold"]);
  });

  it("returns null when nothing is claimable", async () => {
    findOneAndUpdate.mockResolvedValue(null);
    expect(await claimNextTask(db, "p1", "worker-a", "run-1", OWNER)).toBeNull();
  });
});

describe("releaseTask", () => {
  beforeEach(() => {
    findOneAndUpdate.mockReset();
    projectFindOne.mockReset();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
  });

  // BP-1045. A release moved a task out of its active column and wrote nothing, so a claim that
  // was handed back left a chain that held together and read as no break at all
  describe("leaving a row in the task's history", () => {
    const released = (status: string) => ({ _id: "t1", status, execution: { statusBefore: "doing" } });

    beforeEach(() => {
      vi.mocked(logActivity).mockClear();
    });

    it("names the columns on a release that gives the attempt back", async () => {
      findOneAndUpdate.mockResolvedValue(released("ready"));

      await releaseTask(db, "p1", "t1", { actorId: "person" });

      expect(logActivity).toHaveBeenCalledTimes(1);
      expect(logActivity).toHaveBeenCalledWith(db, "p1", "t1", "person", "status_changed", "status", "doing", "ready");
    });

    it("writes the row from a release that spends the attempt, as whoever released", async () => {
      findOneAndUpdate.mockResolvedValue(released("review"));

      await releaseTask(db, "p1", "t1", { refund: false, actorId: "machine-user" });

      expect(logActivity).toHaveBeenCalledTimes(1);
      expect(logActivity).toHaveBeenCalledWith(db, "p1", "t1", "machine-user", "status_changed", "status", "doing", "review");
    });

    it("has both updates record the status they are leaving", async () => {
      findOneAndUpdate.mockResolvedValue(null);

      await releaseTask(db, "p1", "t1");
      await releaseTask(db, "p1", "t1", { refund: false });

      for (const [, update] of findOneAndUpdate.mock.calls) {
        expect(setStage(update)["execution.statusBefore"]).toBe("$status");
      }
    });

    // Once per transition: the update matches only the caller that finds the task still held
    it("writes nothing when the task was not held, so a second release records nothing", async () => {
      findOneAndUpdate.mockResolvedValue(null);

      expect(await releaseTask(db, "p1", "t1", { actorId: "person" })).toBeNull();

      expect(logActivity).not.toHaveBeenCalled();
    });
  });

  it("returns the task to the approved column and gives back the attempt", async () => {
    findOneAndUpdate.mockResolvedValue({ _id: "t1", taskNumber: 1 });

    await releaseTask(db, "p1", "t1");

    const [filter, update] = findOneAndUpdate.mock.calls[0];
    expect(filter._id).toBe("t1");
    expect(filter.project).toBe("p1");
    expect(setStage(update).status).toBe("ready");
    expect(setStage(update)["execution.attempts"]).toEqual({ $add: ["$execution.attempts", -1] });
  });

  it("never drives attempts below zero", async () => {
    findOneAndUpdate.mockResolvedValue(null);

    await releaseTask(db, "p1", "t1");

    expect(findOneAndUpdate.mock.calls[0][0]["execution.attempts"]).toEqual({ $gt: 0 });
  });

  // Without this a repeated release refunds an attempt the task really spent,
  // which $gt:0 alone does not prevent
  it("only refunds a task the worker is still holding", async () => {
    findOneAndUpdate.mockResolvedValue(null);

    await releaseTask(db, "p1", "t1");

    expect(findOneAndUpdate.mock.calls[0][0].status).toEqual({ $in: ["doing"] });
  });

  it("returns null without touching the task when the board has no active column", async () => {
    projectFindOne.mockReturnValue({
      lean: () => Promise.resolve({ columns: [{ id: "ready", role: "approved", order: 1 }] }),
    });

    expect(await releaseTask(db, "p1", "t1")).toBeNull();
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("returns null without touching the task when the board has no approved column", async () => {
    projectFindOne.mockReturnValue({
      lean: () => Promise.resolve({ columns: [{ id: "doing", role: "active", order: 1 }] }),
    });

    expect(await releaseTask(db, "p1", "t1")).toBeNull();
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("returns null when the release matched nothing", async () => {
    findOneAndUpdate.mockResolvedValue(null);
    expect(await releaseTask(db, "p1", "t1")).toBeNull();
  });
});

describe("claim and release ask for the updated document, not the operation's metadata", () => {
  beforeEach(() => {
    findOneAndUpdate.mockReset();
    findOneAndUpdate.mockResolvedValue(null);
    projectFindOne.mockReset();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(claimableBoard) });
    find.mockReset();
    find.mockReturnValue({ lean: () => Promise.resolve([]) });
  });

  const writes: [string, () => Promise<unknown>][] = [
    ["claimNextTask", () => claimNextTask(db, "p1", "worker-a", "run-1", OWNER)],
    ["releaseTask with a refund", () => releaseTask(db, "p1", "t1")],
    ["releaseTask without a refund", () => releaseTask(db, "p1", "t1", { refund: false })],
  ];

  for (const [name, write] of writes) {
    it(name, async () => {
      if (name.startsWith("release")) findOneAndUpdate.mockResolvedValue({ _id: "t1", status: "ready" });
      await write();

      expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
      const options = findOneAndUpdate.mock.calls[0][2];
      expect(options.returnDocument).toBe("after");
      for (const wrapsTheResult of ["includeResultMetadata", "rawResult", "new", "returnOriginal"]) {
        expect(options).not.toHaveProperty(wrapsTheResult);
      }
    });
  }
});

describe("releaseTask charging the attempt", () => {
  const boardWithReview = {
    columns: [
      { id: "ready", label: "Ready", role: "approved", order: 1 },
      { id: "doing", label: "Doing", role: "active", order: 2 },
      { id: "checking", label: "Checking", role: "review", order: 3 },
      { id: "escalated", label: "Escalated", role: "review", order: 4, triggersPmReview: true },
    ],
  };

  beforeEach(() => {
    findOneAndUpdate.mockReset();
    projectFindOne.mockReset();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(boardWithReview) });
    findOneAndUpdate.mockResolvedValue({ _id: "t1", taskNumber: 1 });
  });

  it("keeps the attempt the run spent, so a repeating failure cannot retry forever", async () => {
    await releaseTask(db, "p1", "t1", { refund: false });

    const update = findOneAndUpdate.mock.calls[0][1];
    expect(JSON.stringify(update)).not.toContain("$inc");
  });

  it("sends a task back to the approved column while attempts remain", async () => {
    await releaseTask(db, "p1", "t1", { refund: false });

    const [, update] = findOneAndUpdate.mock.calls[0];
    expect(update[0].$set.status.$cond[1]).toBe("escalated");
    expect(update[0].$set.status.$cond[2]).toBe("ready");
    expect(update[0].$set.status.$cond[0]).toEqual({
      $gte: ["$execution.attempts", MAX_EXECUTION_ATTEMPTS],
    });
  });

  it("routes an exhausted task to the column the humans watch, not back to the queue", async () => {
    await releaseTask(db, "p1", "t1", { refund: false });

    expect(findOneAndUpdate.mock.calls[0][1][0].$set.status.$cond[1]).toBe("escalated");
  });

  it("holds an exhausted task in the queue when the board has no review column", async () => {
    projectFindOne.mockReturnValue({
      lean: () =>
        Promise.resolve({
          columns: [
            { id: "ready", role: "approved", order: 1 },
            { id: "doing", role: "active", order: 2 },
          ],
        }),
    });

    await releaseTask(db, "p1", "t1", { refund: false });

    const cond = findOneAndUpdate.mock.calls[0][1][0].$set.status.$cond;
    expect(cond[1]).toBe("ready");
    expect(cond[2]).toBe("ready");
  });

  // Mongoose rejects an array update outright unless this option says it is a pipeline, and a
  // mocked findOneAndUpdate never runs that check — so assert the option, not just the stages
  it("marks the update as a pipeline, which mongoose demands for an array update", async () => {
    await releaseTask(db, "p1", "t1", { refund: false });

    expect(findOneAndUpdate.mock.calls[0][2]).toMatchObject({ updatePipeline: true });
  });

  it("still only releases a task the worker is holding", async () => {
    await releaseTask(db, "p1", "t1", { refund: false });

    const filter = findOneAndUpdate.mock.calls[0][0];
    expect(filter.status).toEqual({ $in: ["doing"] });
    expect(filter["execution.attempts"]).toBeUndefined();
  });
});

describe("releaseExpiredTasks", () => {
  const board = {
    key: "TP",
    name: "Test Project",
    columns: [
      { id: "ready", role: "approved", order: 1 },
      { id: "doing", role: "active", order: 2 },
      { id: "escalated", label: "Escalated", role: "review", order: 3, triggersPmReview: true },
    ],
  };
  const now = new Date("2026-07-31T12:00:00.000Z");

  // One task per update since BP-1045: a row has to name the column the task left, and an update
  // many hands no document back. `before` is what the update returns, the task as it stood.
  const expiredTask = (overrides: Record<string, unknown> = {}) => ({
    _id: "t1",
    taskNumber: 9,
    title: "Split the worker lease",
    status: "doing",
    watchers: [],
    execution: { workerId: "w1", attempts: 1 },
    ...overrides,
  });

  function expired(...tasks: Array<Record<string, unknown>>) {
    find.mockReturnValue({ lean: () => Promise.resolve(tasks.map((t) => ({ _id: t._id }))) });
    findOneAndUpdate.mockReset();
    for (const task of tasks) findOneAndUpdate.mockResolvedValueOnce(task);
  }

  beforeEach(() => {
    findOneAndUpdate.mockReset();
    projectFindOne.mockReset();
    find.mockReset();
    createNotificationsMock.mockClear();
    vi.mocked(logActivity).mockClear();
    collectRecipientsMock.mockReturnValue([]);
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board) });
    userFindOne.mockReturnValue({ lean: async () => ({ _id: "worker-user-1" }) });
    find.mockReturnValue({ lean: () => Promise.resolve([]) });
  });

  // Swept during another machine's claim, which is not that machine's doing (BP-824)
  it("records the expiry as the system's, not the machine whose claim swept it", async () => {
    expired(expiredTask());
    const sources: string[] = [];
    vi.mocked(logActivity).mockImplementation(async () => void sources.push(currentProvenance().source));

    await actingThrough({ source: "worker", detail: "other-mac" }, () => releaseExpiredTasks(db, "p1", now));

    expect(sources).toEqual(["system"]);
  });

  it("only touches tasks whose lease has actually run out", async () => {
    expired(expiredTask());

    await releaseExpiredTasks(db, "p1", now);

    for (const filter of [find.mock.calls[0][0], findOneAndUpdate.mock.calls[0][0]]) {
      expect(filter.status).toEqual({ $in: ["doing"] });
      expect(filter["execution.startedAt"]).toEqual({ $lt: new Date(now.getTime() - EXECUTION_LEASE_MS) });
      expect(filter.project).toBe("p1");
    }
  });

  // startedAt is not cleared when a run ends, so a task a person put back in an active column by hand still
  // carries an old one. Only a run still holding the task has a lease to expire (BP-1047)
  it("only touches a task a run is still holding, in both the read and the write", async () => {
    expired(expiredTask());

    await releaseExpiredTasks(db, "p1", now);

    for (const filter of [find.mock.calls[0][0], findOneAndUpdate.mock.calls[0][0]]) {
      expect(filter["execution.runId"]).toEqual({ $nin: ["", null] });
    }
  });

  // The read decides who to try; the update decides who is moved. A task claimed or released in
  // between matches nothing, which is what stops a second poll writing the same row (BP-1045)
  it("repeats the lease and the task's id in the update, so a task moved since the read is left alone", async () => {
    expired(expiredTask());

    await releaseExpiredTasks(db, "p1", now);

    expect(findOneAndUpdate.mock.calls[0][0]).toMatchObject({
      _id: "t1",
      status: { $in: ["doing"] },
      archivedAt: null,
    });
  });

  it("leaves an archived task alone, in both the read and the write", async () => {
    expired(expiredTask());

    await releaseExpiredTasks(db, "p1", now);

    expect(find.mock.calls[0][0]).toMatchObject({ archivedAt: null });
    expect(findOneAndUpdate.mock.calls[0][0]).toMatchObject({ archivedAt: null });
  });

  it("returns a task with attempts left to the queue", async () => {
    expired(expiredTask({ execution: { workerId: "w1", attempts: 1 } }));

    await releaseExpiredTasks(db, "p1", now);

    expect(logActivity).toHaveBeenCalledWith(db, "p1", "t1", "worker-user-1", "status_changed", "status", "doing", "ready");
  });

  it("sends an exhausted task to the column humans watch, not back into the loop", async () => {
    expired(expiredTask({ execution: { workerId: "w1", attempts: MAX_EXECUTION_ATTEMPTS } }));

    await releaseExpiredTasks(db, "p1", now);

    expect(logActivity).toHaveBeenCalledWith(db, "p1", "t1", "worker-user-1", "status_changed", "status", "doing", "escalated");
  });

  // The update itself picks the column, from the attempts it reads, so the row and the move cannot
  // disagree about which branch a task took
  it("lets the update choose the column from the attempts on the task", async () => {
    expired(expiredTask());

    await releaseExpiredTasks(db, "p1", now);

    expect(JSON.stringify(setStage(findOneAndUpdate.mock.calls[0][1]).status)).toBe(
      JSON.stringify({ $cond: [{ $gte: ["$execution.attempts", MAX_EXECUTION_ATTEMPTS] }, "escalated", "ready"] })
    );
  });

  // Refunding would let a task that repeatedly outlives its worker cycle forever
  it("never gives the attempt back", async () => {
    expired(expiredTask());

    await releaseExpiredTasks(db, "p1", now);

    expect(JSON.stringify(findOneAndUpdate.mock.calls[0][1])).not.toContain("$inc");
  });

  // `after` would hand back a task whose status is already the destination and whose assignee the
  // move has cleared: the row would read approved → approved and the announcement would find nobody
  it("asks for the task as it was, not as the move left it", async () => {
    expired(expiredTask());

    await releaseExpiredTasks(db, "p1", now);

    expect(findOneAndUpdate.mock.calls[0][2]).toMatchObject({ returnDocument: "before", updatePipeline: true });
  });

  // After an outage hundreds can expire together; one poll moves a batch and the next takes the rest
  it("reads a bounded batch of candidates", async () => {
    expired(expiredTask());

    await releaseExpiredTasks(db, "p1", now);

    expect(find.mock.calls[0][2]).toEqual({ limit: 50 });
  });

  it("counts what it moved, and not what another poll got to first", async () => {
    expired(expiredTask({ _id: "t1" }), expiredTask({ _id: "t2" }));
    find.mockReturnValue({ lean: () => Promise.resolve([{ _id: "t1" }, { _id: "t2" }, { _id: "t3" }]) });
    findOneAndUpdate.mockResolvedValueOnce(null);

    expect(await releaseExpiredTasks(db, "p1", now)).toBe(2);
  });

  it("holds an exhausted task in the queue when the board has no review column", async () => {
    projectFindOne.mockReturnValue({
      lean: () =>
        Promise.resolve({
          columns: [
            { id: "ready", role: "approved", order: 1 },
            { id: "doing", role: "active", order: 2 },
          ],
        }),
    });
    expired(expiredTask({ execution: { workerId: "w1", attempts: MAX_EXECUTION_ATTEMPTS } }));

    await releaseExpiredTasks(db, "p1", now);

    expect(logActivity).toHaveBeenCalledWith(db, "p1", "t1", "worker-user-1", "status_changed", "status", "doing", "ready");
    // The row's column is computed here and the move's in the update: both have to say "ready"
    expect(JSON.stringify(setStage(findOneAndUpdate.mock.calls[0][1]).status)).toBe(
      JSON.stringify({ $cond: [{ $gte: ["$execution.attempts", MAX_EXECUTION_ATTEMPTS] }, "ready", "ready"] })
    );
  });

  // A board may have more than one active column; the row names the one the task was in
  it("names the active column the task was actually in", async () => {
    projectFindOne.mockReturnValue({
      lean: () =>
        Promise.resolve({
          ...board,
          columns: [...board.columns, { id: "pairing", role: "active", order: 4 }],
        }),
    });
    expired(expiredTask({ status: "pairing" }));

    await releaseExpiredTasks(db, "p1", now);

    expect(find.mock.calls[0][0].status).toEqual({ $in: ["doing", "pairing"] });
    expect(logActivity).toHaveBeenCalledWith(db, "p1", "t1", "worker-user-1", "status_changed", "status", "pairing", "ready");
  });

  it("does nothing on a board with no active column", async () => {
    projectFindOne.mockReturnValue({
      lean: () => Promise.resolve({ columns: [{ id: "ready", role: "approved", order: 1 }] }),
    });

    expect(await releaseExpiredTasks(db, "p1", now)).toBe(0);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  // BP-1045. A task a worker ran has no other trace of leaving its active column
  describe("leaving a row in the task's history", () => {
    it("writes one status_changed row per task it moved, naming both columns", async () => {
      expired(expiredTask({ _id: "t1" }), expiredTask({ _id: "t2", execution: { workerId: "w1", attempts: MAX_EXECUTION_ATTEMPTS } }));

      await releaseExpiredTasks(db, "p1", now);

      const rows = vi.mocked(logActivity).mock.calls.filter((call) => call[4] === "status_changed");
      expect(rows.map((call) => [call[2], call[6], call[7]])).toEqual([
        ["t1", "doing", "ready"],
        ["t2", "doing", "escalated"],
      ]);
    });

    it("writes nothing for a task whose update matched nothing", async () => {
      find.mockReturnValue({ lean: () => Promise.resolve([{ _id: "t1" }]) });
      findOneAndUpdate.mockResolvedValue(null);

      await releaseExpiredTasks(db, "p1", now);

      expect(logActivity).not.toHaveBeenCalled();
    });

    // The machine whose lease ran out is the one that stopped answering, as in the announcement
    it("is authored by the machine whose lease ran out", async () => {
      expired(expiredTask());

      await releaseExpiredTasks(db, "p1", now);

      expect(userFindOne).toHaveBeenCalledWith({ username: "worker-w1", organisation: DEFAULT_ORGANISATION_ID }, "_id");
      expect(vi.mocked(logActivity).mock.calls[0][3]).toBe("worker-user-1");
    });

    it("still writes the row when the machine's identity has gone, with nobody as the author", async () => {
      userFindOne.mockReturnValue({ lean: async () => null });
      expired(expiredTask());

      await releaseExpiredTasks(db, "p1", now);

      expect(vi.mocked(logActivity).mock.calls[0][3]).toBeNull();
    });
  });

  // The move has no actor — the worker that held it is gone — so nothing else on this path says
  // it happened: nothing here fires a webhook or a notification
  describe("telling somebody the machine gave up", () => {
    const WATCHER = "507f1f77bcf86cd799439051";

    function abandoned() {
      expired(
        expiredTask({
          watchers: [WATCHER],
          execution: { workerId: "w1", attempts: MAX_EXECUTION_ATTEMPTS },
        })
      );
      // The machine that stopped answering owns the notification row
      userFindOne.mockReturnValue({ lean: async () => ({ _id: "worker-user-1" }) });
      collectRecipientsMock.mockReturnValue([WATCHER]);
    }

    it("names the task, the column it landed in and who it is for", async () => {
      abandoned();

      await releaseExpiredTasks(db, "p1", now);

      const [, notification] = createNotificationsMock.mock.calls.at(-1) ?? [];
      expect(notification.title).toBe("TP-9 needs a human: the run was abandoned");
      expect(notification.digestTitle).toBe("needs a human: the run was abandoned");
      expect(notification.recipientIds).toEqual([WATCHER]);
      expect(notification.email.kicker).toBe("Run abandoned");
      expect(notification.email.taskPills).toEqual([{ label: "Escalated", tone: "review" }]);
      expect(notification.email.projectRef).toBe("TP");
      expect(userFindOne).toHaveBeenCalledWith({ username: "worker-w1", organisation: DEFAULT_ORGANISATION_ID }, "_id");
      expect(notification.actorId).toBe("worker-user-1");
    });

    // The row's actor is a required reference; a machine whose identity has gone leaves nothing
    // truthful to put in it, and a half-written notification is worse than none
    it("says nothing when the worker's identity cannot be resolved", async () => {
      abandoned();
      userFindOne.mockReturnValue({ lean: async () => null });

      await releaseExpiredTasks(db, "p1", now);

      expect(createNotificationsMock).not.toHaveBeenCalled();
    });

    // The list is read before the update, so a poll that lost the race holds tasks somebody else
    // already moved and announced
    it("stays quiet when its own update moved nothing", async () => {
      abandoned();
      findOneAndUpdate.mockReset();
      findOneAndUpdate.mockResolvedValue(null);

      await releaseExpiredTasks(db, "p1", now);

      expect(createNotificationsMock).not.toHaveBeenCalled();
    });

    it("says nothing about a task nobody is assigned to or watching", async () => {
      abandoned();
      collectRecipientsMock.mockReturnValue([]);

      await releaseExpiredTasks(db, "p1", now);

      expect(createNotificationsMock).not.toHaveBeenCalled();
    });

    it("does not announce a task that still had attempts left", async () => {
      expired(expiredTask({ watchers: [WATCHER], execution: { workerId: "w1", attempts: 1 } }));
      collectRecipientsMock.mockReturnValue([WATCHER]);

      await releaseExpiredTasks(db, "p1", now);

      expect(createNotificationsMock).not.toHaveBeenCalled();
    });

    // The sweep stops at the failure, but what it had already moved is still told to somebody:
    // nothing would read those tasks again, so the announcement is the only chance
    it("still announces what it moved when a later update fails", async () => {
      find.mockReturnValue({ lean: () => Promise.resolve([{ _id: "t1" }, { _id: "t2" }]) });
      collectRecipientsMock.mockReturnValue([WATCHER]);
      // The first update succeeds, the second throws
      findOneAndUpdate.mockReset();
      findOneAndUpdate
        .mockResolvedValueOnce(
          expiredTask({ _id: "t1", watchers: [WATCHER], execution: { workerId: "w1", attempts: MAX_EXECUTION_ATTEMPTS } })
        )
        .mockRejectedValueOnce(new Error("lost the connection"));

      await expect(releaseExpiredTasks(db, "p1", now)).rejects.toThrow("lost the connection");

      await vi.waitFor(() => expect(createNotificationsMock).toHaveBeenCalledTimes(1));
    });

    // Nothing awaits the announcement — the poll has already been answered — so a rejection
    // escaping it is an unhandled rejection, which ends the process rather than losing one mail.
    //
    // The failure is an implementation that THROWS, not mockRejectedValue: that one builds its
    // rejected promise when the test sets it up, vitest handles it there, and the test then passes
    // with the .catch() deleted — the one thing it exists to prove.
    it("logs and survives an announcement that throws", async () => {
      abandoned();
      const reported = vi.spyOn(console, "error").mockImplementation(() => {});
      // The row's author is read first, the announcement's second
      userFindOne.mockImplementationOnce(() => ({ lean: async () => ({ _id: "worker-user-1" }) }));
      userFindOne.mockImplementationOnce(() => {
        throw new Error("mongo is having a bad afternoon");
      });

      await expect(releaseExpiredTasks(db, "p1", now)).resolves.toBe(1);

      await vi.waitFor(() =>
        expect(reported).toHaveBeenCalledWith(
          "Failed to announce an abandoned run:",
          expect.any(Error)
        )
      );
      reported.mockRestore();
    });
  });
});

describe("recordTaskPhase", () => {
  const TASK_ID = "69a52e3b399b27d3cbb2c5b7";
  const holder = {
    _id: TASK_ID,
    organisation: DEFAULT_ORGANISATION_ID,
    execution: { workerId: "w1", runId: "run-1", attempts: 1 },
  };

  const before = (execution: object | null) =>
    findByIdAndUpdate.mockReturnValue({ lean: async () => execution && { _id: TASK_ID, project: "p1", execution } });

  beforeEach(() => {
    raiseBoardVersion.mockClear();
    findByIdAndUpdate.mockReset();
    before({ phase: "agent", phaseAt: new Date() });
  });

  async function filterFor(seq: number) {
    findByIdAndUpdate.mockClear();
    await recordTaskPhase(db, { taskId: TASK_ID, workerId: "w1", runId: "run-1", seq, phase: "agent" });
    return findByIdAndUpdate.mock.calls[0][0];
  }

  // A bare $lt never matches a missing field, so with one branch this filter would drop the first
  // phase of every task that has never carried one — which is all of them, once
  it("applies the first phase to a task that has no phaseSeq at all", async () => {
    expect(matches(await filterFor(1), holder)).toBe(true);
  });

  it("applies an event newer than the phase already on the task", async () => {
    const doc = { ...holder, execution: { ...holder.execution, phaseSeq: 3 } };
    expect(matches(await filterFor(7), doc)).toBe(true);
  });

  it("drops an event overtaken by a newer one", async () => {
    const doc = { ...holder, execution: { ...holder.execution, phaseSeq: 7 } };
    expect(matches(await filterFor(3), doc)).toBe(false);
  });

  // The worker mints its own runId, so it knows the one it used an hour ago. Every exit clears the
  // run identity precisely so that replaying it reaches nothing — and note the release also unsets
  // phaseSeq, so the $exists branch would otherwise accept any seq, however stale
  it("drops a replay of the run the task was released from", async () => {
    const released = { _id: TASK_ID, organisation: DEFAULT_ORGANISATION_ID, execution: { workerId: "w1", attempts: 1 } };
    expect(matches(await filterFor(1), released)).toBe(false);
  });

  it("drops an event carrying a seq already recorded", async () => {
    const doc = { ...holder, execution: { ...holder.execution, phaseSeq: 3 } };
    expect(matches(await filterFor(3), doc)).toBe(false);
  });

  // The run is the authorization: without these two clauses a worker could write a phase onto any
  // task in the instance, including one another worker is holding
  it("refuses a worker that is not the one holding the task", async () => {
    const doc = { ...holder, execution: { ...holder.execution, workerId: "w2" } };
    expect(matches(await filterFor(1), doc)).toBe(false);
  });

  it("refuses a run the task has moved on from", async () => {
    const doc = { ...holder, execution: { ...holder.execution, runId: "run-0" } };
    expect(matches(await filterFor(1), doc)).toBe(false);
  });

  it("refuses a different task", async () => {
    const doc = { ...holder, _id: "69a52e3b399b27d3cbb2c5c9" };
    expect(matches(await filterFor(1), doc)).toBe(false);
  });

  it("stamps the phase, its seq and when it arrived", async () => {
    await recordTaskPhase(db, {
      taskId: TASK_ID,
      workerId: "w1",
      runId: "run-1",
      seq: 4,
      phase: "gates:build",
    });

    const update = findByIdAndUpdate.mock.calls[0][1];
    expect(update.$set["execution.phase"]).toBe("gates:build");
    expect(update.$set["execution.phaseSeq"]).toBe(4);
    expect(update.$set["execution.phaseAt"]).toBeInstanceOf(Date);
  });

  it("reports whether the write landed", async () => {
    const event = { taskId: TASK_ID, workerId: "w1", runId: "run-1", seq: 1, phase: "agent" };

    expect(await recordTaskPhase(db, event)).toBe(true);

    before(null);
    expect(await recordTaskPhase(db, event)).toBe(false);
    expect(raiseBoardVersion).not.toHaveBeenCalled();
  });

  // A worker reports on every tool call; the same phase again only keeps a card from going quiet, which the board's poll shows (BP-1248)
  it.each([
    ["another phase", { phase: "build", phaseAt: new Date() }, 1],
    ["the first one of a run", { startedAt: new Date() }, 1],
    ["the same phase again", { phase: "agent", phaseAt: new Date() }, 0],
    ["the same phase after the card had gone quiet", { phase: "agent", phaseAt: new Date(Date.now() - 6 * 60_000) }, 1],
  ])("tells open boards about %s: %#", async (_what, execution, times) => {
    before(execution);
    await recordTaskPhase(db, { taskId: TASK_ID, workerId: "w1", runId: "run-1", seq: 9, phase: "agent" });
    expect(raiseBoardVersion.mock.calls).toEqual(times ? [[db, "p1"]] : []);
  });
});

describe("phaseFrom", () => {
  it("keeps a label a badge can show", () => {
    expect(phaseFrom("gates:build")).toBe("gates:build");
    expect(phaseFrom("  agent  ")).toBe("agent");
  });

  it("refuses anything that is not a label", () => {
    expect(phaseFrom("")).toBeNull();
    expect(phaseFrom("   ")).toBeNull();
    expect(phaseFrom(42)).toBeNull();
    expect(phaseFrom(undefined)).toBeNull();
    expect(phaseFrom({ phase: "agent" })).toBeNull();
    expect(phaseFrom("x".repeat(MAX_PHASE_LENGTH + 1))).toBeNull();
    expect(phaseFrom("agent\nwipe")).toBeNull();
    expect(phaseFrom("agent\u001b[2Kwipe")).toBeNull();
  });
});

// A frozen badge is worse than none: a gate rejection lands in a review column, not done, so the
// most common non-merge outcome is the one that has to clear
describe("clearing the phase on every exit from the active column", () => {
  const board = {
    columns: [
      { id: "ready", role: "approved", order: 1 },
      { id: "doing", role: "active", order: 2 },
      { id: "checking", role: "review", order: 3, triggersPmReview: true },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board) });
    findOne.mockReturnValue({
      lean: () => Promise.resolve({ _id: "t1", taskNumber: 1, status: "doing", title: "x" }),
      populate: () => ({
        lean: () => Promise.resolve({ _id: "t1", taskNumber: 1, status: "doing", title: "x" }),
      }),
    });
    findOneAndUpdate.mockReturnValue({
      populate: () => Promise.resolve({ _id: "t1", taskNumber: 1, status: "checking", title: "x" }),
    });
    updateMany.mockResolvedValue({ modifiedCount: 0 });
  });

  it("clears it when a gate rejection moves the task to a review column", async () => {
    await changeStatus(db, "p1", "t1", "checking", "actor");

    expect(unsetKeys(findOneAndUpdate.mock.calls[0][1])).toEqual([...RUN_KEYS, "hold"]);
  });

  // BP-1117. Which writes give an attempt back; that the pipeline really does is e2e/settings-fault-hold
  describe("the attempt of a run stopped by settings", () => {
    const setOf = () => (findOneAndUpdate.mock.calls[0][1] as { $set?: Record<string, unknown> }[])[0].$set ?? {};

    beforeEach(() => {
      const held = { _id: "t1", taskNumber: 1, status: "doing", title: "x", execution: { runId: "run-1", workerId: "w1", attempts: 2 } };
      findOne.mockReturnValue({ lean: () => Promise.resolve(held) });
    });

    it("comes back in the write that moves the task, for the worker holding the run", async () => {
      await changeStatus(db, "p1", "t1", "checking", "actor", { workerId: "w1", refundAttempt: true });

      expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
      expect(setOf()).toMatchObject({ status: "checking", "execution.attempts": expect.anything() });
    });

    it("stays spent when nobody asked", async () => {
      await changeStatus(db, "p1", "t1", "checking", "actor", { workerId: "w1" });

      expect(setOf()).not.toHaveProperty("execution.attempts");
    });

    it("stays spent for a report that lands after the run ended, on a task somebody has since moved", async () => {
      const ended = { _id: "t1", taskNumber: 1, status: "ready", title: "x", execution: { workerId: "w1", attempts: 2 } };
      findOne.mockReturnValue({ lean: () => Promise.resolve(ended) });

      await changeStatus(db, "p1", "t1", "checking", "actor", { workerId: "w1", refundAttempt: true });

      expect(setOf()).toMatchObject({ status: "checking" });
      expect(setOf()).not.toHaveProperty("execution.attempts");
    });

    it("stays spent when the status is resent, which is what a replayed report looks like", async () => {
      await changeStatus(db, "p1", "t1", "doing", "actor", { workerId: "w1", refundAttempt: true });

      expect(setOf()).not.toHaveProperty("execution.attempts");
    });
  });

  // BP-1266. The pipeline on a real MongoDB is e2e/answers-reach-the-next-run
  describe("the attempt of a run that ended with a question", () => {
    const ask = async (execution: Record<string, unknown>, options: Record<string, unknown> = { workerId: "w1", endedWithQuestion: true }) => {
      const held = { _id: "t1", taskNumber: 1, status: "doing", title: "x", execution: { runId: "run-1", workerId: "w1", ...execution } };
      findOne.mockReturnValue({ lean: () => Promise.resolve(held) });
      findOneAndUpdate.mockClear();
      await changeStatus(db, "p1", "t1", "checking", "actor", options);
      const set = setStage(findOneAndUpdate.mock.calls[0][1]);
      const after = (field: string) => (field in set ? evaluateExpr(set[field], held) : undefined);
      return { attempts: after("execution.attempts"), questions: after("execution.questions") };
    };

    it("comes back for the first five questions of a task, and stays spent from the sixth", async () => {
      expect(await ask({ attempts: 1 })).toEqual({ attempts: 0, questions: 1 });
      expect(await ask({ attempts: 2, questions: 4 })).toEqual({ attempts: 1, questions: 5 });
      expect(await ask({ attempts: 2, questions: 5 })).toEqual({ attempts: 2, questions: 6 });
    });

    it("is not given back twice when the report names both reasons", async () => {
      expect(await ask({ attempts: 2 }, { workerId: "w1", endedWithQuestion: true, refundAttempt: true })).toMatchObject({ attempts: 1 });
    });

    it("stays spent, and counts no question, for anybody but the worker holding the run", async () => {
      expect(await ask({ attempts: 1, runId: "" })).toEqual({ attempts: undefined, questions: undefined });
      expect(await ask({ attempts: 1 }, { force: true, endedWithQuestion: true })).toEqual({ attempts: undefined, questions: undefined });
    });
  });

  // BP-1128: a worker reporting a merge it queued hours ago moves the task only from review
  describe("a move that names the column it expects the task in", () => {
    beforeEach(() => {
      findOne.mockReturnValue({ lean: () => Promise.resolve({ _id: "t1", taskNumber: 1, status: "checking", title: "x" }) });
    });

    it("moves a task still in that column", async () => {
      const result = await changeStatus(db, "p1", "t1", "doing", "actor", { from: "checking" });

      expect(result.ok).toBe(true);
      expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
    });

    it("answers 412, not the held-run 409 the outbox would retry, once another run holds the task", async () => {
      const held = { _id: "t1", taskNumber: 1, status: "doing", title: "x", execution: { runId: "run-2", workerId: "w2", attempts: 1 } };
      findOne.mockReturnValue({ lean: () => Promise.resolve(held) });

      const result = await changeStatus(db, "p1", "t1", "ready", "actor", { workerId: "w1", from: "checking" });

      expect(result).toMatchObject({ ok: false, status: 412 });
      expect(findOneAndUpdate).not.toHaveBeenCalled();
    });

    it("moves a task whose last run is the one named, and refuses with 412 once another run has claimed it", async () => {
      findOne.mockReturnValue({
        lean: () => Promise.resolve({ _id: "t1", taskNumber: 1, status: "checking", title: "x", execution: { lastRunId: "run-2" } }),
      });

      expect(await changeStatus(db, "p1", "t1", "doing", "actor", { from: "checking", fromRun: "run-1" })).toMatchObject({ ok: false, status: 412 });
      expect(findOneAndUpdate).not.toHaveBeenCalled();
      expect((await changeStatus(db, "p1", "t1", "doing", "actor", { from: "checking", fromRun: "run-2" })).ok).toBe(true);
    });

    it("refuses with 412 and writes nothing once a person has moved it elsewhere", async () => {
      const result = await changeStatus(db, "p1", "t1", "doing", "actor", { from: "ready" });

      expect(result).toMatchObject({ ok: false, status: 412 });
      expect(findOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  // BP-758: this is the write the worker's outcome record is sent after, and lastRunId is what the
  // record is then matched by
  it("keeps the id the run's record is matched by", async () => {
    await changeStatus(db, "p1", "t1", "checking", "actor");

    expect(unsetKeys(findOneAndUpdate.mock.calls[0][1])).not.toContain("execution.lastRunId");
  });

  it("clears it when the edit form PUTs a new status", async () => {
    await updateTask(db, "p1", "t1", { status: "checking" }, "actor");

    expect(unsetKeys(findOneAndUpdate.mock.calls[0][1])).toEqual([...RUN_KEYS, "hold"]);
  });

  // BP-876: how long a task took is read per project, so the row has to say which one it belongs to
  it("records a move on the board under the project it happened in", async () => {
    await changeStatus(db, "p1", "t1", "checking", "actor");

    expect(logActivity).toHaveBeenCalledWith(db, "p1", "t1", "actor", "status_changed", "status", "doing", "checking");
  });

  it("records a move through the edit form under the project it happened in", async () => {
    await updateTask(db, "p1", "t1", { status: "checking" }, "actor");

    expect(logActivity).toHaveBeenCalledWith(db, "p1", "t1", "actor", "status_changed", "status", "doing", "checking");
  });

  // The phase belongs to the run, not to the card: renaming a task the worker is running must not
  // blank the badge
  it("leaves it alone when the edit touches no status", async () => {
    await updateTask(db, "p1", "t1", { title: "renamed" }, "actor");

    expect(unsetKeys(findOneAndUpdate.mock.calls[0][1])).toEqual([]);
  });

  // BP-320: the 409 guard was conditional on the status actually changing, but the pipeline that
  // followed unset the run fields unconditionally. So resending the status a task already held
  // skipped the refusal and still detached the worker — no force needed, so the machine-credential
  // refusal on the route never fired either. CLAUDE.md states the opposite as a guarantee:
  // "staying in the column — a reorder, or resending the status already held — never touches the run".
  it("leaves the run alone when the status a task already holds is resent", async () => {
    await changeStatus(db, "p1", "t1", "doing", "actor");

    expect(unsetKeys(findOneAndUpdate.mock.calls[0][1])).toEqual([]);
  });

  it("does not clear the assignee when the status is resent unchanged", async () => {
    await changeStatus(db, "p1", "t1", "doing", "actor");

    const stages = findOneAndUpdate.mock.calls[0][1] as Record<string, never>[];
    const setStage = stages.find((stage) => "$set" in stage) as
      | { $set: Record<string, unknown> }
      | undefined;
    expect(setStage?.$set).not.toHaveProperty("assignee");
  });

  it("clears it when the task is released with the attempt refunded", async () => {
    findOneAndUpdate.mockResolvedValue({ _id: "t1" });

    await releaseTask(db, "p1", "t1");

    expect(unsetKeys(findOneAndUpdate.mock.calls[0][1])).toEqual(RUN_KEYS);
  });

  it("clears it when the release charges the attempt", async () => {
    findOneAndUpdate.mockResolvedValue({ _id: "t1" });

    await releaseTask(db, "p1", "t1", { refund: false });

    const stages = findOneAndUpdate.mock.calls[0][1];
    expect(stages[stages.length - 1]).toEqual({ $unset: RUN_KEYS });
  });

  // One pipeline serves both outcomes since BP-1045: it picks the column from the attempts itself
  it("clears it when a lease expires, whether or not attempts remain", async () => {
    find.mockReturnValue({ lean: () => Promise.resolve([{ _id: "t1" }]) });
    findOneAndUpdate.mockReset();
    findOneAndUpdate.mockResolvedValue({ _id: "t1", status: "doing", execution: { attempts: 1 } });

    await releaseExpiredTasks(db, "p1", new Date("2026-07-31T12:00:00.000Z"));

    expect(findOneAndUpdate.mock.calls).toHaveLength(1);
    expect(unsetKeys(findOneAndUpdate.mock.calls[0][1])).toEqual(RUN_KEYS);
  });
});

describe("toApiExecution", () => {
  const running = {
    runId: "run-1",
    workerId: "w1",
    attempts: 1,
    startedAt: new Date("2026-08-03T09:00:00.000Z"),
    lastError: "",
    phase: "gates:build",
    phaseAt: new Date("2026-08-03T09:05:00.000Z"),
    phaseSeq: 7,
  };

  // workerId and startedAt survive a run; only the run identity is cleared. Keying on those would
  // leave a finished task rendering as one that had just started, forever.
  it("says nothing about a task no run is holding", () => {
    expect(toApiExecution({ ...running, runId: "", phase: undefined })).toBeUndefined();
    expect(toApiExecution(undefined)).toBeUndefined();
  });

  it("publishes only what a reader may see", () => {
    const api = toApiExecution(running)!;

    expect(Object.keys(api).sort()).toEqual(["asOf", "phase", "phaseAt", "startedAt", "workerId"]);
  });

  // A raw ObjectId names nothing to the person reading the card; the fleet console has shown the
  // name all along.
  it("names the worker when the caller can resolve it", () => {
    const api = toApiExecution(running, new Map([["w1", "rig-laptop"]]))!;

    expect(api.workerName).toBe("rig-laptop");
    expect(api.workerId).toBe("w1");
  });

  it("falls back to the id alone when the name cannot be resolved", () => {
    const api = toApiExecution(running, new Map())!;

    expect(api.workerName).toBeUndefined();
    expect(api.workerId).toBe("w1");
  });

  it("omits the name for a run with no worker recorded", () => {
    const api = toApiExecution({ ...running, workerId: "" }, new Map([["w1", "rig-laptop"]]))!;

    expect(api).not.toHaveProperty("workerName");
  });

  // runId is the scope recordTaskPhase authorises against; attempts counts attempts spent and
  // lastError is only ever "", so neither can be rendered as if it meant something
  it("keeps the run identity and the misleading counters off the wire", () => {
    const serialised = JSON.stringify(toApiExecution(running));

    expect(serialised).not.toContain("run-1");
    expect(serialised).not.toContain("phaseSeq");
    expect(serialised).not.toContain("attempts");
    expect(serialised).not.toContain("lastError");
  });

  it("carries the clock the ages were measured against", () => {
    const api = toApiExecution(running)!;

    expect(Number.isFinite(Date.parse(api.asOf!))).toBe(true);
  });
});

// A worker claims by assigning the task to itself. That is the concurrency answer for several
// machines on one project, and it makes a task parked for a colleague untouchable — but it opens a
// trap: a task left assigned to a machine that is no longer running it is a task nobody will ever
// claim again, and nothing says why. Both halves live or die together.
// A parseable ObjectId, because the claim casts it before writing — Mongoose does not cast an
// update pipeline, so this is the only thing standing between a ref field and a raw string
const IDENTITY = "6a70afff45d39cd9bc8bb600";

describe("claiming by assignment", () => {
  const board = {
    columns: [
      { id: "ready", role: "approved", order: 1 },
      { id: "doing", role: "active", order: 2 },
      { id: "checking", role: "review", order: 3, triggersPmReview: true },
      { id: "shipped", role: "done", order: 4 },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board) });
    findOneAndUpdate.mockResolvedValue({ _id: "t1" });
    updateMany.mockResolvedValue({ modifiedCount: 0 });
  });

  // The filter matched on both fields, so writing either could only overwrite the hand-over with
  // itself — or, if the expression were ever wrong, quietly rewrite whose task it is
  it("touches neither the assignee nor the assigner", async () => {
    await claimNextTask(db, "p1", "w1", "run-1", OWNER);

    expect(claimSet(findOneAndUpdate.mock.calls[0])).not.toHaveProperty("assignee");
    expect(claimSet(findOneAndUpdate.mock.calls[0])).not.toHaveProperty("assignedBy");
    expect(claimSet(findOneAndUpdate.mock.calls[0]).status).toBe("doing");
  });

  // Not omitted: releasing reads $ifNull over this field and treats MISSING as "the claim assigned
  // it", so leaving it out blanks the person's own assignment on the first release — and a blanked
  // task drops out of what any machine may claim and is never retried.
  it("records that the claim is not what assigned the task", async () => {
    await claimNextTask(db, "p1", "w1", "run-1", OWNER);

    expect(claimSet(findOneAndUpdate.mock.calls[0])["execution.assignedByRun"]).toBe(false);
  });

  it("claims nothing rather than throwing on an owner that is not an id", async () => {
    expect(await claimNextTask(db, "p1", "w1", "run-1", "u-owner")).toBeNull();
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe("every way back to the board clears the assignment", () => {
  const board = {
    columns: [
      { id: "ready", role: "approved", order: 1 },
      { id: "doing", role: "active", order: 2 },
      { id: "checking", role: "review", order: 3, triggersPmReview: true },
    ],
  };

  // Cleared only for a task a run still holds, and only when the claim is what assigned it: these
  // same updates are what a person dragging a card goes through, and clearing their assignment
  // would be a bug of its own.
  //
  // Compared by shape, which proves every exit path applies the same rule and nothing about what
  // the rule means — a shape assertion is how the `""`-is-truthy bug shipped. The meaning is
  // e2e/claim-ownership.spec.ts, which runs these updates against a real MongoDB.
  const CLEARED = CLEAR_WORKER_ASSIGNEE.assignee;
  // Same shape check, same reason, for the field that has to clear alongside it: an assignedBy
  // left behind here would go on describing a person who has nothing to do with the empty assignee.
  const CLEARED_BY = CLEAR_WORKER_ASSIGNEE.assignedBy;

  beforeEach(() => {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board) });
    findOne.mockReturnValue({
      lean: () => Promise.resolve({ _id: "t1", taskNumber: 1, status: "doing", title: "x" }),
      populate: () => ({
        lean: () => Promise.resolve({ _id: "t1", taskNumber: 1, status: "doing", title: "x" }),
      }),
    });
    findOneAndUpdate.mockReturnValue({
      populate: () => Promise.resolve({ _id: "t1", taskNumber: 1, status: "checking", title: "x" }),
    });
    updateMany.mockResolvedValue({ modifiedCount: 0 });
  });

  it("clears it on a gate rejection into a review column", async () => {
    await changeStatus(db, "p1", "t1", "checking", "actor");

    expect(setStage(findOneAndUpdate.mock.calls[0][1]).assignee).toEqual(CLEARED);
    expect(setStage(findOneAndUpdate.mock.calls[0][1]).assignedBy).toEqual(CLEARED_BY);
  });

  it("clears it when the run is released with the attempt refunded", async () => {
    findOneAndUpdate.mockResolvedValue({ _id: "t1" });

    await releaseTask(db, "p1", "t1");

    expect(setStage(findOneAndUpdate.mock.calls[0][1]).assignee).toEqual(CLEARED);
    expect(setStage(findOneAndUpdate.mock.calls[0][1]).assignedBy).toEqual(CLEARED_BY);
  });

  it("clears it when the release charges the attempt", async () => {
    findOneAndUpdate.mockResolvedValue({ _id: "t1" });

    await releaseTask(db, "p1", "t1", { refund: false });

    expect(setStage(findOneAndUpdate.mock.calls[0][1]).assignee).toEqual(CLEARED);
    expect(setStage(findOneAndUpdate.mock.calls[0][1]).assignedBy).toEqual(CLEARED_BY);
  });

  it("clears it on a lease expiry, crashed and exhausted alike", async () => {
    find.mockReturnValue({ lean: () => Promise.resolve([{ _id: "t1" }]) });
    findOneAndUpdate.mockReset();
    findOneAndUpdate.mockResolvedValue({ _id: "t1", status: "doing", execution: { attempts: 1 } });

    await releaseExpiredTasks(db, "p1", new Date("2026-07-31T12:00:00.000Z"));

    expect(findOneAndUpdate.mock.calls).toHaveLength(1);
    const update = findOneAndUpdate.mock.calls[0][1];
    expect(setStage(update).assignee).toEqual(CLEARED);
    expect(setStage(update).assignedBy).toEqual(CLEARED_BY);
  });

  // Mongoose validates a pipeline update only when told it is one; the mock accepts it either way,
  // so a missing flag would ship silently and every one of these updates would be rejected live
  it("marks every one of them as a pipeline update", async () => {
    findOneAndUpdate.mockResolvedValue({ _id: "t1" });
    find.mockReturnValue({ lean: () => Promise.resolve([{ _id: "t1" }]) });
    await releaseTask(db, "p1", "t1");
    await releaseTask(db, "p1", "t1", { refund: false });
    await releaseExpiredTasks(db, "p1", new Date("2026-07-31T12:00:00.000Z"));

    expect(findOneAndUpdate.mock.calls).toHaveLength(3);
    for (const call of findOneAndUpdate.mock.calls) {
      expect(Array.isArray(call[1])).toBe(true);
      expect(call[2]?.updatePipeline).toBe(true);
    }
  });

  it("leaves a person's own assignment alone when the edit form moves a task nobody is running", async () => {
    findOne.mockReturnValue({
      lean: () => Promise.resolve({ _id: "t1", taskNumber: 1, status: "doing", title: "x", execution: {} }),
      populate: () => ({
        lean: () => Promise.resolve({ _id: "t1", taskNumber: 1, status: "doing", title: "x", execution: {} }),
      }),
    });

    await updateTask(db, "p1", "t1", { status: "checking" }, "actor");

    expect(findOneAndUpdate.mock.calls[0][1].$set).not.toHaveProperty("assignee");
    expect(findOneAndUpdate.mock.calls[0][1].$set).not.toHaveProperty("assignedBy");
  });

  it("clears it when the edit form moves a task a worker is running", async () => {
    findOne.mockReturnValue({
      lean: () =>
        Promise.resolve({
          _id: "t1",
          taskNumber: 1,
          status: "doing",
          title: "x",
          execution: { runId: "r1", workerId: "w1" },
        }),
      populate: () => ({
        lean: () =>
          Promise.resolve({
            _id: "t1",
            taskNumber: 1,
            status: "doing",
            title: "x",
            execution: { runId: "r1", workerId: "w1" },
          }),
      }),
    });

    await updateTask(db, "p1", "t1", { status: "checking" }, "actor", true);

    expect(findOneAndUpdate.mock.calls[0][1].$set.assignee).toBeNull();
    expect(findOneAndUpdate.mock.calls[0][1].$set.assignedBy).toBeNull();
  });
});

describe("what the clearing expression actually evaluates to", () => {
  const CLEARING = CLEAR_WORKER_ASSIGNEE.assignee;

  it("keeps a person's assignment on a task no worker has ever run", () => {
    const doc = { assignee: "USER-A", execution: { workerId: "" } };

    expect(evaluateExpr(CLEARING, doc)).toBe("USER-A");
  });

  it("keeps it on a task with no execution subdocument at all", () => {
    expect(evaluateExpr(CLEARING, { assignee: "USER-A" })).toBe("USER-A");
  });

  it("clears it on a task a run still holds, when the claim is what assigned it", () => {
    const doc = { assignee: IDENTITY, execution: { runId: "r1", workerId: "w1" } };

    expect(evaluateExpr(CLEARING, doc)).toBeNull();
  });

  // workerId outlives the run as history, so keying on it cleared the assignee of any task a
  // worker had ever touched — "assign it to the worker, then drag it" undid the hand-over
  it("keeps it on a task a worker finished long ago", () => {
    const doc = { assignee: "USER-A", execution: { runId: "", workerId: "w1" } };

    expect(evaluateExpr(CLEARING, doc)).toBe("USER-A");
  });

  // A released task with no assignee drops out of what a worker may claim under scope "assigned",
  // so blanking a person's hand-over here loses the work silently rather than failing
  it("keeps a hand-over the claim did not make, even mid-run", () => {
    const doc = {
      assignee: "USER-A",
      execution: { runId: "r1", workerId: "w1", assignedByRun: false },
    };

    expect(evaluateExpr(CLEARING, doc)).toBe("USER-A");
  });

  // Absent means the claim assigned it: everything claimed before the field existed went through
  // a filter that refused any assignee
  it("treats a missing assignedByRun as the claim's own assignment", () => {
    const doc = { assignee: IDENTITY, execution: { runId: "r1", workerId: "w1" } };

    expect(evaluateExpr(CLEARING, doc)).toBeNull();
  });

  // The shipped-and-reverted version, kept as the thing this must never become again
  it("would have cleared every assignment had it leaned on truthiness", () => {
    const naive = { $cond: [{ $ifNull: ["$execution.workerId", false] }, null, "$assignee"] };
    const doc = { assignee: "USER-A", execution: { workerId: "" } };

    expect(evaluateExpr(naive, doc)).toBeNull();
  });

  // assignedBy on its own condition, not assignee's: a doc where the two differ is what would
  // catch a copy-paste that left assignedBy reading $assignee instead of $assignedBy.
  const CLEARING_BY = CLEAR_WORKER_ASSIGNEE.assignedBy;

  it("clears assignedBy exactly when it clears assignee", () => {
    const doc = {
      assignee: "USER-A",
      assignedBy: "USER-B",
      execution: { runId: "r1", workerId: "w1" },
    };

    expect(evaluateExpr(CLEARING_BY, doc)).toBeNull();
  });

  it("keeps assignedBy exactly when it keeps assignee, and keeps assignedBy's own value", () => {
    const doc = {
      assignee: "USER-A",
      assignedBy: "USER-B",
      execution: { runId: "", workerId: "w1" },
    };

    expect(evaluateExpr(CLEARING_BY, doc)).toBe("USER-B");
  });
});

// CP-235. A worker claims a task and works on it for minutes; anyone moving that card — by drag,
// by the edit form, through MCP, or the PM agent — used to detach the run silently and leave the
// machine working on a task it no longer held.
describe("refusing to detach a live run", () => {
  const board = {
    key: "TP",
    columns: [
      { id: "ready", role: "approved", order: 1 },
      { id: "doing", role: "active", order: 2 },
      { id: "checking", role: "review", order: 3 },
    ],
  };

  const held = {
    _id: "t1",
    taskNumber: 7,
    status: "doing",
    title: "x",
    execution: { runId: "r1", workerId: "w1", phase: "agent", phaseAt: new Date() },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board) });
    findOne.mockReturnValue({
      lean: () => Promise.resolve(held),
      populate: () => ({ lean: () => Promise.resolve(held) }),
    });
    findOneAndUpdate.mockReturnValue({
      populate: () => Promise.resolve({ _id: "t1", taskNumber: 7, status: "checking", title: "x" }),
    });
    updateMany.mockResolvedValue({ modifiedCount: 0 });
    workerFindOne.mockReturnValue({ lean: () => Promise.resolve({ name: "mac-mini" }) });
  });

  it("refuses a status change that would take the task from its worker", async () => {
    const result = await changeStatus(db, "p1", "t1", "checking", "actor");

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.status).toBe(409);
    // The refusal has to happen before the write, not be undone after it
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("names the worker and the phase, so the caller can say who holds it", async () => {
    const result = await changeStatus(db, "p1", "t1", "checking", "actor");

    expect(result.ok === false && result.error).toContain("TP-7");
    expect(result.ok === false && result.error).toContain("mac-mini");
    expect(result.ok === false && result.error).toContain("agent");
    expect(result.ok === false && result.runConflict).toMatchObject({
      workerId: "w1",
      workerName: "mac-mini",
      phase: "agent",
    });
  });

  it("falls back to the worker id when the fleet no longer knows the name", async () => {
    workerFindOne.mockReturnValue({ lean: () => Promise.resolve(null) });

    const result = await changeStatus(db, "p1", "t1", "checking", "actor");

    expect(result.ok === false && result.error).toContain("w1");
  });

  it("goes through when the move is forced", async () => {
    const result = await changeStatus(db, "p1", "t1", "checking", "actor", true);

    expect(result.ok).toBe(true);
    expect(unsetKeys(findOneAndUpdate.mock.calls[0][1])).toEqual([...RUN_KEYS, "hold"]);
  });

  // BP-335: the hold exists to stop a task being taken away from the machine running it, which is
  // not something that machine can do to itself. Refusing the holder meant every worker success
  // path answered 409 — the outbox retried forever and the task sat in the active column until the
  // two-hour lease expired, with its work already merged.
  it("lets the run's own holder report its outcome", async () => {
    const result = await changeStatus(db, "p1", "t1", "checking", "actor", { workerId: "w1" });

    expect(result.ok).toBe(true);
    expect(unsetKeys(findOneAndUpdate.mock.calls[0][1])).toEqual([...RUN_KEYS, "hold"]);
  });

  it("still refuses a different worker", async () => {
    const result = await changeStatus(db, "p1", "t1", "checking", "actor", { workerId: "w2" });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.status).toBe(409);
  });

  // A person has no verified worker id, so an absent one must never read as "I am the holder"
  it("does not treat an absent worker id as the holder", async () => {
    const result = await changeStatus(db, "p1", "t1", "checking", "actor", { workerId: undefined });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.status).toBe(409);
  });

  // The run's workerId is "" on a task claimed before that field existed; an empty caller id must
  // not match it
  it("does not treat an empty worker id as matching an empty holder", async () => {
    findOne.mockReturnValue({
      lean: () =>
        Promise.resolve({
          _id: "t1",
          taskNumber: 1,
          status: "doing",
          execution: { runId: "r1", workerId: "" },
        }),
    });

    const result = await changeStatus(db, "p1", "t1", "checking", "actor", { workerId: "" });

    expect(result.ok).toBe(false);
  });

  // A reorder inside the column resends the status the task already has — that never released
  // the run, and must not start refusing either
  it("does not refuse a status that is not actually changing", async () => {
    const result = await changeStatus(db, "p1", "t1", "doing", "actor");

    expect(result.ok).toBe(true);
    expect(findOneAndUpdate).toHaveBeenCalled();
  });

  it("refuses the same move made through the edit form", async () => {
    const result = await updateTask(db, "p1", "t1", { status: "checking" }, "actor");

    expect(result.ok === false && result.status).toBe(409);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("forces through the edit form too", async () => {
    const result = await updateTask(db, "p1", "t1", { status: "checking" }, "actor", true);

    expect(result.ok).toBe(true);
  });

  it("lets an edit that leaves the column alone through untouched", async () => {
    const result = await updateTask(db, "p1", "t1", { title: "renamed" }, "actor");

    expect(result.ok).toBe(true);
    expect(findOneAndUpdate).toHaveBeenCalled();
  });

  it("does not refuse a task no run is holding", async () => {
    findOne.mockReturnValue({
      lean: () => Promise.resolve({ _id: "t1", taskNumber: 7, status: "doing", title: "x" }),
      populate: () => ({ lean: () => Promise.resolve({ _id: "t1", taskNumber: 7, status: "doing" }) }),
    });

    const result = await changeStatus(db, "p1", "t1", "checking", "actor");

    expect(result.ok).toBe(true);
  });
});

// A board may define two columns with the active role. A forced move between them leaves the task
// active while the run is already gone, and a release keyed on status alone would then pull it back
// to the approved column and spend an attempt for a move somebody made on purpose.
describe("releaseTask only applies to a task the run still holds", () => {
  const twoActive = {
    columns: [
      { id: "ready", role: "approved", order: 1 },
      { id: "doing", role: "active", order: 2 },
      { id: "reviewing", role: "active", order: 3 },
    ],
  };

  const held = { _id: "t1", organisation: DEFAULT_ORGANISATION_ID, project: "p1", status: "reviewing", execution: { runId: "r1", attempts: 1 } };
  const released = { _id: "t1", organisation: DEFAULT_ORGANISATION_ID, project: "p1", status: "reviewing", execution: { runId: "", attempts: 1 } };

  // sift has no $expr; run-stop.integration.test.ts asks a real server whose stop a mark is
  const holds = ({ $expr: _whoseStop, ...filter }: Record<string, unknown>, doc: unknown) => matches(filter, doc);

  beforeEach(() => {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(twoActive) });
    findOneAndUpdate.mockResolvedValue({ _id: "t1" });
  });

  it("matches a task whose run is still on it", async () => {
    await releaseTask(db, "p1", "t1");

    expect(holds(findOneAndUpdate.mock.calls[0][0], held)).toBe(true);
  });

  it("does not match one whose run was already taken away", async () => {
    await releaseTask(db, "p1", "t1");

    expect(holds(findOneAndUpdate.mock.calls[0][0], released)).toBe(false);
  });

  it("holds for the no-refund path too", async () => {
    await releaseTask(db, "p1", "t1", { refund: false });

    const filter = findOneAndUpdate.mock.calls[0][0];
    expect(holds(filter, held)).toBe(true);
    expect(holds(filter, released)).toBe(false);
  });
});

// Before CP-250 only a fixed list of columns reached the history, so every project-defined field
// — which since CP-213 is most of what people edit — changed in silence.
/**
 * BP-497 review. `updatedAt` is the field a caller reads as proof a write landed, which is why an
 * update that is not an edit must not move it. `onlyOrder` had covered the reorder half of that
 * since the board started dragging cards, untested; the empty-body half was still open.
 */
describe("updateTask and the writes that are not edits", () => {
  function setup() {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    findOne.mockReturnValue({
      lean: () => Promise.resolve({ _id: "t1", taskNumber: 7, status: "doing", title: "x" }),
      populate: () => ({
        lean: () => Promise.resolve({ _id: "t1", taskNumber: 7, status: "doing", title: "x" }),
      }),
    });
    findOneAndUpdate.mockReturnValue({
      populate: () => Promise.resolve({ _id: "t1", taskNumber: 7, status: "doing" }),
    });
  }

  function timestampsOf() {
    return findOneAndUpdate.mock.calls[0][2].timestamps;
  }

  // The control: without it, a guard that switched timestamps off for everything would read
  // exactly like the two assertions below passing
  it("stamps an ordinary edit", async () => {
    setup();

    await updateTask(db, "p1", "t1", { title: "renamed" }, "actor");

    expect(timestampsOf()).toBe(true);
  });

  it("does not stamp a card dragged inside its column", async () => {
    setup();

    await updateTask(db, "p1", "t1", { order: 3 }, "actor");

    expect(timestampsOf()).toBe(false);
  });

  it("does not stamp a body that sets nothing at all", async () => {
    setup();

    await updateTask(db, "p1", "t1", {}, "actor");

    expect(timestampsOf()).toBe(false);
  });
});

describe("updateTask while the task has to stay in the caller's hands (BP-1185)", () => {
  const read = (doc: Record<string, unknown>) => ({
    populate: () => Object.assign(Promise.resolve(doc), { lean: () => Promise.resolve(doc) }),
  });
  const mine = { _id: "t1", taskNumber: 7, status: "doing", title: "x", assignee: { _id: "u1", username: "ann" } };

  function setup(found: unknown, now: Record<string, unknown> = mine) {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    findOne.mockImplementation(() => read(findOneAndUpdate.mock.calls.length > 0 ? now : mine));
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve(found) });
  }

  it("writes only where the task is still assigned to the caller", async () => {
    setup({ ...mine, title: "renamed" });

    const result = await updateTask(db, "p1", "t1", { title: "renamed" }, "u1", false, null, { whileAssignedTo: "u1" });

    expect(result.ok).toBe(true);
    expect(findOneAndUpdate.mock.calls[0][0]).toMatchObject({ _id: "t1", project: "p1", assignee: "u1" });
  });

  it("puts no such condition on a write that does not ask for one", async () => {
    setup({ ...mine, title: "renamed" });

    await updateTask(db, "p1", "t1", { title: "renamed" }, "u1");

    expect(findOneAndUpdate.mock.calls[0][0]).not.toHaveProperty("assignee");
  });

  it("refuses, rather than calling it missing, once somebody else has the task", async () => {
    setup(null, { ...mine, assignee: { _id: "u2", username: "bartek" } });

    const result = await updateTask(db, "p1", "t1", { title: "late" }, "u1", false, null, { whileAssignedTo: "u1" });

    expect(result).toMatchObject({ ok: false, status: 403, error: expect.stringMatching(/no longer assigned to you/) });
  });

  it("refuses the same way once the task has been taken off everybody", async () => {
    setup(null, { ...mine, assignee: null });

    const result = await updateTask(db, "p1", "t1", { title: "late" }, "u1", false, null, { whileAssignedTo: "u1" });

    expect(result).toMatchObject({ ok: false, status: 403 });
  });
});

describe("updateTask writing project fields to the history", () => {
  const difficulty = {
    _id: "f-diff",
    name: "Difficulty",
    fieldType: "dropdown",
    options: [
      { id: "opt-m", value: "M", color: "#000", order: 0 },
      { id: "opt-l", value: "L", color: "#000", order: 1 },
    ],
  };
  const board = { ...customBoard, customFields: [difficulty] };

  function stored(values: Record<string, unknown> | Map<string, unknown>) {
    return { _id: "t1", taskNumber: 7, status: "doing", title: "x", customFieldValues: values };
  }

  function fieldEntries() {
    return (logActivities as ReturnType<typeof vi.fn>).mock.calls
      .flatMap((call) => call[1] as { field: string }[])
      .filter((row) => row.field === "Difficulty");
  }

  // The two sides genuinely differ in production: the read before the write is lean and gives a
  // plain object, while the update returns a hydrated document whose values are a Map. Feeding
  // both sides the same shape here would hide exactly that.
  function setup(before: Record<string, unknown>, after: Record<string, unknown>) {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board) });
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored(before)),
      populate: () => ({ lean: () => Promise.resolve(stored(before)) }),
    });
    findOneAndUpdate.mockReturnValue({
      populate: () => Promise.resolve(stored(new Map(Object.entries(after)))),
    });
  }

  it("logs the change under the field's name, in the values a reader recognises", async () => {
    setup({ "f-diff": "opt-m" }, { "f-diff": "opt-l" });

    const result = await updateTask(db, "p1", "t1", { customFieldValues: { "f-diff": "opt-l" } }, "actor");

    expect(result.ok).toBe(true);
    expect(fieldEntries()).toEqual([
      { projectId: "p1", taskId: "t1", userId: "actor", action: "updated", field: "Difficulty", oldValue: "M", newValue: "L", customField: true, fieldType: "dropdown" },
    ]);
  });

  it("logs a cleared field rather than passing over it", async () => {
    setup({ "f-diff": "opt-m" }, {});

    await updateTask(db, "p1", "t1", { customFieldValues: {} }, "actor");

    expect(fieldEntries()).toEqual([expect.objectContaining({ oldValue: "M", newValue: "" })]);
  });

  it("writes one entry per field, never two", async () => {
    setup({ "f-diff": "opt-m" }, { "f-diff": "opt-l" });

    await updateTask(db, "p1", "t1", { customFieldValues: { "f-diff": "opt-l" } }, "actor");

    expect(fieldEntries()).toHaveLength(1);
  });

  it("loads no definitions for an edit that carries no fields at all", async () => {
    setup({ "f-diff": "opt-m" }, { "f-diff": "opt-m" });

    await updateTask(db, "p1", "t1", { title: "renamed" }, "actor");

    expect(fieldEntries()).toHaveLength(0);
  });

  // The shape every real writer sends: the board's inline edit, MCP and the PM agent all merge
  // the task's current values with the one they are changing, so all the other fields arrive
  // unchanged on every single save. Logging those would bury the real change in noise.
  it("says nothing about the untouched fields a full map carries along", async () => {
    setup({ "f-diff": "opt-m" }, { "f-diff": "opt-m" });

    await updateTask(db, "p1", "t1", { customFieldValues: { "f-diff": "opt-m" } }, "actor");

    expect(fieldEntries()).toHaveLength(0);
  });
});


describe("updateTask given changes to project fields (BP-1240)", () => {
  const field = (_id: string, fieldType: string, ids: string[] = [], over = {}) => ({
    _id, name: _id, fieldType, required: false, archived: false, options: ids.map((id, order) => ({ id, value: id, color: "#000", order })), ...over,
  });
  const fields = [field("size", "dropdown", ["s", "l"]), field("labels", "multiselect", ["back", "design", "urgent"]), field("notes", "text")];

  function setup(stored: Record<string, unknown>, customFields = fields) {
    vi.clearAllMocks();
    const task = { _id: "t1", taskNumber: 7, status: "doing", title: "x", customFieldValues: stored };
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve({ ...customBoard, customFields }) });
    findOne.mockReturnValue({ lean: () => Promise.resolve(task), populate: () => ({ lean: () => Promise.resolve(task) }) });
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve({ ...task, customFieldValues: { ...stored, notes: "mine" } }) });
  }
  const written = () => findOneAndUpdate.mock.calls[0][1].$set;
  const change = (customFieldChanges: unknown, rest = {}) => updateTask(db, "p1", "t1", { customFieldChanges, ...rest }, "actor");

  it("writes the named field alone", async () => {
    setup({ size: "l", notes: "" });

    expect((await change({ notes: { from: "", to: "mine" } })).ok).toBe(true);

    expect(written()).toEqual({ "customFieldValues.notes": "mine" });
  });

  it("applies a list's change to the options it holds", async () => {
    setup({ labels: ["back", "urgent"] });

    await change({ labels: { from: ["back"], to: ["design"] } });

    expect(written()).toEqual({ "customFieldValues.labels": ["urgent", "design"] });
  });

  it("records the change in the history", async () => {
    setup({ notes: "" });

    await change({ notes: { from: "", to: "mine" } });

    expect(logActivities).toHaveBeenCalledWith(db, [expect.objectContaining({ field: "notes", oldValue: "", newValue: "mine" })]);
  });

  it("passes over a field the board no longer has", async () => {
    setup({ size: "l" });

    expect((await change({ gone: { from: "", to: "x" } })).ok).toBe(true);

    expect(written()).toEqual({});
  });

  it("is not stopped by a value left behind by a field the board no longer has", async () => {
    setup({ gone: "x", notes: "" });

    expect((await change({ notes: { from: "", to: "mine" } })).ok).toBe(true);

    expect(written()).toEqual({ "customFieldValues.notes": "mine" });
  });

  it("refuses a value the field does not take, and a required field left empty", async () => {
    setup({ size: "l" });
    expect(await change({ size: { from: "l", to: "xl" } })).toMatchObject({ ok: false, status: 400 });

    setup({ notes: "a" }, [field("notes", "text", [], { required: true })]);
    expect(await change({ notes: { from: "a", to: "" } })).toMatchObject({ ok: false, status: 400, error: "notes is required" });
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it.each([[null], ["x"], [[]], [{ notes: "mine" }], [{ notes: null }], [{ notes: { from: "" } }]])(
    "refuses %j, which names no change",
    async (changes) => {
      setup({ notes: "" });

      expect(await change(changes)).toMatchObject({ ok: false, status: 400 });
      expect(findOneAndUpdate).not.toHaveBeenCalled();
    }
  );

  it("refuses the changes together with the whole map", async () => {
    setup({ notes: "" });

    expect(await change({ notes: { from: "", to: "mine" } }, { customFieldValues: {} })).toMatchObject({ ok: false, status: 400 });
  });

  it("still replaces every field with a whole map", async () => {
    setup({ size: "l", notes: "" });

    await updateTask(db, "p1", "t1", { customFieldValues: { notes: "mine" } }, "actor");

    expect(written()).toEqual({ customFieldValues: { notes: "mine" } });
  });
});

/**
 * Moving a task to another column sets off webhooks, notifications and — for a recurring task
 * reaching a done column — the next occurrence. The board PATCHes the status; the edit form PUTs
 * the whole task. Only the second path was missing all of it, and every test here passed anyway
 * because none of them asked what a status change announces.
 */
describe("a status change announces the same things whichever path made it", () => {
  const board = {
    key: "TP",
    columns: [
      { id: "doing", label: "Doing", role: "active", order: 1 },
      { id: "shipped", label: "Shipped", role: "done", order: 2 },
    ],
  };

  function setup(over: Record<string, unknown> = {}) {
    vi.clearAllMocks();
    const before = { _id: "t1", taskNumber: 7, status: "doing", title: "x", ...over };
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board) });
    findOne.mockReturnValue({
      lean: () => Promise.resolve(before),
      populate: () => ({ lean: () => Promise.resolve(before) }),
    });
    findOneAndUpdate.mockReturnValue({
      populate: () => Promise.resolve({ ...before, status: "shipped" }),
    });
    updateMany.mockResolvedValue({ modifiedCount: 0 });
    projectFindOneAndUpdate.mockResolvedValue({ _id: "p1", key: "TP", taskCounter: 8 });
    taskCreate.mockResolvedValue({ _id: "t2", taskNumber: 8 });
  }

  const webhookPayloads = () =>
    (dispatchWebhooks as ReturnType<typeof vi.fn>).mock.calls.map((c) => [c[2], c[3]]);

  // Minting the next occurrence is deliberately fire-and-forget, so an assertion about it has to
  // let the chain settle rather than lean on how many awaits happen to be in front of it
  const flush = () => new Promise((r) => setTimeout(r, 0));

  // BP-396. `status_changed` had this assertion and `task_created` did not, so deleting the
  // dispatch from createTask left every test in the repository green — the e2e specs written for
  // webhooks included, because their subject is a delivery being *refused*. Silence reads the same
  // whether the guard stopped it or nobody ever announced it.
  it("dispatches a webhook when a task is created", async () => {
    setup();
    projectFindOneAndUpdate.mockResolvedValue({ _id: "p1", key: "TP", name: "A board", taskCounter: 8 });
    taskCreate.mockImplementation(async (doc: Record<string, unknown>) => ({ ...doc, _id: "new", taskNumber: 8 }));
    taskFindById.mockReturnValue({ populate: () => ({ lean: async () => ({ _id: "new" }) }) });

    await createTask(db, "p1", "actor", { title: "Announced to the room", status: "doing" });

    expect(webhookPayloads()).toHaveLength(1);
    const [event, payload] = webhookPayloads()[0];
    expect(event).toBe("task_created");
    // The payload too: an event announcing the wrong task is its own bug, and the receiver has
    // nothing else to go on
    expect(payload).toMatchObject({
      project: { key: "TP", name: "A board" },
      task: { taskKey: "TP-8", title: "Announced to the room", status: "doing" },
    });
  });

  it("records the creation under the project the task was made in", async () => {
    setup();
    projectFindOneAndUpdate.mockResolvedValue({ _id: "p1", key: "TP", name: "A board", taskCounter: 8 });
    taskCreate.mockImplementation(async (doc: Record<string, unknown>) => ({ ...doc, _id: "new", taskNumber: 8 }));
    taskFindById.mockReturnValue({ populate: () => ({ lean: async () => ({ _id: "new" }) }) });

    await createTask(db, "p1", "actor", { title: "Made here", status: "doing" });

    expect(logActivity).toHaveBeenCalledWith(db, "p1", "new", "actor", "created", "status", "", "doing");
  });

  it("dispatches a webhook from the board path", async () => {
    setup();
    await changeStatus(db, "p1", "t1", "shipped", "actor");
    expect(webhookPayloads()).toHaveLength(1);
    expect(webhookPayloads()[0][0]).toBe("status_changed");
    // A receiver listening to several boards has nothing else to tell them apart (BP-1018)
    expect(webhookPayloads()[0][1]).toMatchObject({
      project: { key: "TP" },
      task: { taskKey: "TP-7", status: "shipped" },
    });
  });

  it("leaves the personal notification out of a move that has one of its own, and still tells the channels (BP-1285)", async () => {
    setup();
    const moved = { _id: "t1", taskNumber: 7, title: "x", status: "shipped" } as never;
    const move = { projectId: "p1", taskId: "t1", oldTask: { _id: "t1", taskNumber: 7, title: "x", status: "doing" } as never, task: moved, actorId: "actor", project: board as never };

    await announceStatusChange(db, { ...move, tellFollowers: false });
    expect(createNotificationsMock).not.toHaveBeenCalled();
    expect(webhookPayloads()).toHaveLength(1);

    await announceStatusChange(db, move);
    expect(createNotificationsMock).toHaveBeenCalledTimes(1);
  });

  it("asks the PM to look at a move, except at one that waits for a person", async () => {
    setup();
    const moved = { _id: "t1", taskNumber: 7, title: "x", status: "shipped" } as never;
    const move = { projectId: "p1", taskId: "t1", oldTask: { _id: "t1", taskNumber: 7, title: "x", status: "doing" } as never, task: moved, actorId: "actor", project: board as never };
    vi.mocked(onTaskStatusChanged).mockClear();

    await announceStatusChange(db, { ...move, forAPerson: true });
    expect(onTaskStatusChanged).not.toHaveBeenCalled();
    expect(webhookPayloads()).toHaveLength(1);

    await announceStatusChange(db, move);
    expect(onTaskStatusChanged).toHaveBeenCalledTimes(1);
  });

  it("dispatches the identical webhook from the edit form", async () => {
    setup();
    await changeStatus(db, "p1", "t1", "shipped", "actor");
    const fromBoard = webhookPayloads();

    setup();
    await updateTask(db, "p1", "t1", { status: "shipped" }, "actor");

    expect(webhookPayloads()).toEqual(fromBoard);
  });

  it("sends the outbound notification from the edit form too", async () => {
    setup();
    await updateTask(db, "p1", "t1", { status: "shipped" }, "actor");
    expect(dispatchNotifications).toHaveBeenCalledTimes(1);
  });

  // The reported bug: a weekly task closed from the detail view simply stopped recurring
  it("creates the next occurrence when the edit form closes a recurring task", async () => {
    setup({ recurrence: { frequency: "weekly", interval: 1 } });
    raiseBoardVersion.mockClear();
    await updateTask(db, "p1", "t1", { status: "shipped" }, "actor");
    await flush();

    expect(taskCreate, "no next occurrence was created").toHaveBeenCalled();
    expect(raiseBoardVersion.mock.calls).toEqual([[db, "p1"]]);
  });

  // userId (here "actor") is whoever/whatever closed this occurrence — often the worker's own
  // identity finishing its run, not the person who owns the recurring series. The next occurrence
  // must keep the series' own assigner, not read as though the machine assigned it to itself.
  it("carries the original assigner into the next occurrence, not whoever closed this one", async () => {
    setup({ recurrence: { frequency: "weekly", interval: 1 }, assignee: "u9", assignedBy: "u9" });
    await updateTask(db, "p1", "t1", { status: "shipped" }, "actor");
    await flush();

    expect(taskCreate.mock.calls[0]?.[0].assignedBy).toBe("u9");
  });

  // BP-832. Nobody can see work handed to them while deactivated, and nobody would be told
  it("leaves the next occurrence unassigned when its assignee is deactivated", async () => {
    setup({ recurrence: { frequency: "weekly", interval: 1 }, assignee: "u9", assignedBy: "u9" });
    userExists.mockResolvedValueOnce(null);
    await updateTask(db, "p1", "t1", { status: "shipped" }, "actor");
    await flush();

    expect(taskCreate.mock.calls[0]?.[0].assignee).toBeNull();
    expect(userExists).toHaveBeenCalledWith({ _id: "u9", deactivatedAt: null, organisation: DEFAULT_ORGANISATION_ID });
  });

  it("keeps an active assignee on the next occurrence", async () => {
    setup({ recurrence: { frequency: "weekly", interval: 1 }, assignee: "u9", assignedBy: "u9" });
    await updateTask(db, "p1", "t1", { status: "shipped" }, "actor");
    await flush();

    expect(String(taskCreate.mock.calls[0]?.[0].assignee)).toBe("u9");
  });

  // BP-358: choosing an agent is the whole of the hand-over, so an occurrence created without one
  // is a task no machine looks at. A weekly task that ran autonomously for months would simply
  // stop, and the card would look entirely normal — no error, no field a person would notice.
  it("carries the agent into the next occurrence, or the series stops running on the machine", async () => {
    setup({
      recurrence: { frequency: "weekly", interval: 1 },
      assignee: "u9",
      assignedBy: "u9",
      agent: "a1",
    });
    await updateTask(db, "p1", "t1", { status: "shipped" }, "actor");
    await flush();

    expect(taskCreate.mock.calls[0]?.[0].agent).toBe("a1");
  });

  // Null rather than undefined: Task.create would default an absent field anyway, but the pair
  // above and below are the two halves of one decision and reading them together should not
  // require knowing which fields the schema defaults
  it("leaves the next occurrence of a hand-written task with no agent", async () => {
    setup({ recurrence: { frequency: "weekly", interval: 1 }, assignee: "u9", assignedBy: "u9" });
    await updateTask(db, "p1", "t1", { status: "shipped" }, "actor");
    await flush();

    expect(taskCreate.mock.calls[0]?.[0].agent).toBeNull();
  });

  // Asserting only on Task.create is too weak: without the recurrence guard the helper still
  // throws on destructuring an absent config, so create is never reached and the test passes on
  // the mutation. It burns a task number on the way, though — the counter is incremented first —
  // so that is what proves the guard is doing its job.
  it("creates none, and burns no task number, when the task does not recur", async () => {
    setup();
    await updateTask(db, "p1", "t1", { status: "shipped" }, "actor");
    await flush();

    expect(taskCreate).not.toHaveBeenCalled();
    expect(projectFindOneAndUpdate, "the recurrence counter was incremented anyway").not.toHaveBeenCalled();
  });

  // A reorder inside the same column is not a status change and must announce nothing
  it("announces nothing when the status does not actually move", async () => {
    setup();
    await updateTask(db, "p1", "t1", { title: "renamed" }, "actor");
    expect(dispatchWebhooks).not.toHaveBeenCalled();
    expect(taskCreate).not.toHaveBeenCalled();
  });
});

// BP-489. Two overlapping closes of the same recurring task both used to read the same
// `oldTask.status` before either write landed, so both minted a next occurrence. Guarding each
// write with the status just read means only one of two overlapping requests can ever match it.
describe("two overlapping closes of the same recurring task (BP-489)", () => {
  const board = {
    key: "TP",
    columns: [
      { id: "doing", label: "Doing", role: "active", order: 1 },
      { id: "shipped", label: "Shipped", role: "done", order: 2 },
    ],
  };

  function setup(over: Record<string, unknown> = {}) {
    vi.clearAllMocks();
    const before = { _id: "t1", taskNumber: 7, status: "doing", title: "x", ...over };
    // Distinct from `before` only in status: whoever wins the race is what a refetch reads back.
    const current = { ...before, status: "shipped" };
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board) });
    findOne.mockReturnValue({
      lean: () => Promise.resolve(before),
      // The shape a real Mongoose query has: `.populate(...).lean()` is updateTask's own oldTask
      // read (still `before`), while awaited directly — no further `.lean()` — it is the
      // refetch-on-lost-race path reading back whichever status actually won.
      populate: () => ({
        lean: () => Promise.resolve(before),
        then: (resolve: (v: unknown) => void) => resolve(current),
      }),
    });
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve(current) });
    updateMany.mockResolvedValue({ modifiedCount: 0 });
    return before;
  }

  it("changeStatus guards its write with the status it just read", async () => {
    const before = setup();
    await changeStatus(db, "p1", "t1", "shipped", "actor");

    expect(findOneAndUpdate.mock.calls[0][0]).toMatchObject({ status: before.status });
  });

  it("updateTask guards its write the same way when the edit form carries a status", async () => {
    const before = setup();
    await updateTask(db, "p1", "t1", { status: "shipped" }, "actor");

    expect(findOneAndUpdate.mock.calls[0][0]).toMatchObject({ status: before.status });
  });

  // Only a write that means to leave the column is guarded — an unrelated field edit resending
  // the status it already had must not start refusing on account of somebody else's transition.
  it("does not guard a write that stays in its column", async () => {
    setup();
    await updateTask(db, "p1", "t1", { title: "renamed" }, "actor");

    expect(findOneAndUpdate.mock.calls[0][0]).not.toHaveProperty("status");
  });

  it("reports the current task instead of a 404 when the guarded write loses the race", async () => {
    setup({ recurrence: { frequency: "weekly", interval: 1 } });
    // The guard firing: some other request's write already moved the status this one still
    // thinks is current, so the precondition no longer matches anything.
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve(null) });

    const result = await changeStatus(db, "p1", "t1", "shipped", "actor");

    expect(result.ok).toBe(true);
    expect(result.ok === true && result.data.status).toBe("shipped");
  });

  it("a lost race announces nothing and mints no second occurrence", async () => {
    setup({ recurrence: { frequency: "weekly", interval: 1 } });
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve(null) });

    const result = await changeStatus(db, "p1", "t1", "shipped", "actor");

    // Without this, reverting the null-handling branch back to a bare 404 leaves this test
    // green: a 404 never calls the webhook or Task.create either, for the wrong reason.
    expect(result.ok).toBe(true);
    expect(dispatchWebhooks).not.toHaveBeenCalled();
    expect(taskCreate).not.toHaveBeenCalled();
  });

  it("updateTask's lost race is silent in exactly the same way", async () => {
    setup({ recurrence: { frequency: "weekly", interval: 1 } });
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve(null) });

    const result = await updateTask(db, "p1", "t1", { status: "shipped" }, "actor");

    expect(result.ok).toBe(true);
    expect(dispatchWebhooks).not.toHaveBeenCalled();
    expect(taskCreate).not.toHaveBeenCalled();
  });
});

/**
 * BP-463: what the next occurrence should be, and when there should not be one.
 *
 * The board is deliberately unlike the seeded one in two ways. Its backlog column is not
 * `columns[0]` — on the seeded board `planned` is both, so an occurrence born in "whatever column
 * comes first" is indistinguishable from one born in the backlog. And it has two done-role
 * columns, which is what used to mint an occurrence per hop between them.
 */
describe("what the next occurrence of a recurring task is", () => {
  const board = {
    key: "TP",
    columns: [
      { id: "shipped", label: "Shipped", role: "done", order: 1 },
      { id: "later", label: "Later", role: "backlog", order: 2 },
      { id: "doing", label: "Doing", role: "active", order: 3 },
      { id: "released", label: "Released", role: "done", order: 4 },
    ],
  };

  // The mint is deliberately fire-and-forget, so the assertions have to let it run
  const flush = () => new Promise((r) => setTimeout(r, 0));

  function setup(
    over: Record<string, unknown> = {},
    columns: Record<string, unknown>[] = board.columns
  ) {
    vi.clearAllMocks();
    const before = {
      _id: "t1",
      taskNumber: 7,
      status: "doing",
      title: "weekly sweep",
      recurrence: { frequency: "weekly", interval: 1 },
      ...over,
    };
    const project = { ...board, columns };
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(project) });
    findOne.mockReturnValue({
      lean: () => Promise.resolve(before),
      populate: () => ({ lean: () => Promise.resolve(before) }),
    });
    // Answers with the column the move actually named, so the two done-role columns below are
    // told apart rather than collapsing into whichever one the fixture hardcoded
    findOneAndUpdate.mockImplementation((_filter: unknown, update: unknown) => ({
      populate: () =>
        Promise.resolve({ ...before, status: setStage(update).status ?? before.status }),
    }));
    updateMany.mockResolvedValue({ modifiedCount: 0 });
    projectFindOneAndUpdate.mockResolvedValue({ _id: "p1", ...project, taskCounter: 8 });
    taskCreate.mockResolvedValue({ _id: "t2", taskNumber: 8 });
  }

  const minted = () => taskCreate.mock.calls[0]?.[0];

  // BP-486's wiring, which is separate from its arithmetic: the resolved anchor has to reach the
  // successor's own document, or every occurrence re-derives the day from the one before it and the
  // climb back never happens. Measured — with the mint writing a null anchor instead, the pure
  // function's own tests stay green, because they thread the anchor by hand.
  it("hands the anchor to the occurrence it mints, or the climb back dies here", async () => {
    setup({
      dueDate: new Date("2026-01-31"),
      recurrence: { frequency: "monthly", interval: 1 },
    });
    await changeStatus(db, "p1", "t1", "shipped", "actor");
    await flush();

    // Clamped this time round, and the 31st recorded so the next one is not
    expect(minted()?.dueDate?.toISOString()).toBe("2026-02-28T00:00:00.000Z");
    expect(minted()?.recurrence).toMatchObject({ frequency: "monthly", anchorDay: 31 });
  });

  // The second hop, driven the same way: closing the clamped occurrence gets the chosen day back.
  it("gets the chosen day back on the occurrence after the short month", async () => {
    setup({
      dueDate: new Date("2026-02-28"),
      recurrence: { frequency: "monthly", interval: 1, anchorDay: 31 },
    });
    await changeStatus(db, "p1", "t1", "shipped", "actor");
    await flush();

    expect(minted()?.dueDate?.toISOString()).toBe("2026-03-31T00:00:00.000Z");
  });

  it("is not minted when the closed task was archived, though the same close mints one otherwise", async () => {
    setup();
    await changeStatus(db, "p1", "t1", "shipped", "actor");
    await flush();
    expect(taskCreate).toHaveBeenCalledTimes(1);

    setup({ archivedAt: new Date() });
    await changeStatus(db, "p1", "t1", "shipped", "actor");
    await flush();

    expect(taskCreate).not.toHaveBeenCalled();
  });

  it("is born in the backlog column even when that is not the first one", async () => {
    setup();
    await changeStatus(db, "p1", "t1", "shipped", "actor");
    await flush();

    expect(minted()?.status).toBe("later");
  });

  // Born in a done column the series ends silently: creation does not run the status-change side
  // effects, so nothing ever mints the occurrence after it
  it("is born somewhere it can be worked on when the board has no backlog column", async () => {
    setup({}, [
      { id: "shipped", label: "Shipped", role: "done", order: 1 },
      { id: "doing", label: "Doing", role: "active", order: 2 },
    ]);
    await changeStatus(db, "p1", "t1", "shipped", "actor");
    await flush();

    expect(minted()?.status).toBe("doing");
  });

  // Midsummer and midday on purpose: a date near a DST boundary would make this assertion depend
  // on the machine's timezone
  it("counts from the occurrence's own due date", async () => {
    setup({ dueDate: "2026-06-03T12:00:00.000Z" });
    await changeStatus(db, "p1", "t1", "shipped", "actor");
    await flush();

    expect(minted()?.dueDate?.toISOString()).toBe("2026-06-10T12:00:00.000Z");
  });

  // A task somebody deliberately left undated used to come back dated `now + interval`, and every
  // occurrence after that re-anchored to its own close time — so a weekly series closed on a
  // Tuesday and then a Friday landed eleven days later, and kept sliding
  it("stays undated when the occurrence it follows was undated", async () => {
    setup();
    await changeStatus(db, "p1", "t1", "shipped", "actor");
    await flush();

    expect(minted()?.dueDate).toBeNull();
  });

  it("mints nothing once the series' end is behind the occurrence that would come next", async () => {
    setup({
      dueDate: "2026-06-03T12:00:00.000Z",
      recurrence: { frequency: "weekly", interval: 1, endDate: "2026-06-08T00:00:00.000Z" },
    });
    await changeStatus(db, "p1", "t1", "shipped", "actor");
    await flush();

    expect(taskCreate).not.toHaveBeenCalled();
    expect(projectFindOneAndUpdate, "a task number was burned on a series that is over").not.toHaveBeenCalled();
  });

  it("goes on minting while the series' end is still ahead", async () => {
    setup({
      dueDate: "2026-06-03T12:00:00.000Z",
      recurrence: { frequency: "weekly", interval: 1, endDate: "2999-12-31T00:00:00.000Z" },
    });
    await changeStatus(db, "p1", "t1", "shipped", "actor");
    await flush();

    expect(taskCreate).toHaveBeenCalled();
  });

  // An undated series has no due date to judge the end against, so it is judged against the day
  // it reaches — otherwise an end date on an undated series would mean nothing at all
  it("ends an undated series once its end date has passed", async () => {
    setup({ recurrence: { frequency: "weekly", interval: 1, endDate: "2020-01-01T00:00:00.000Z" } });
    await changeStatus(db, "p1", "t1", "shipped", "actor");
    await flush();

    expect(taskCreate).not.toHaveBeenCalled();
  });

  it("mints nothing on a hop between two done columns", async () => {
    setup({ status: "shipped" });
    await changeStatus(db, "p1", "t1", "released", "actor");
    await flush();

    expect(taskCreate).not.toHaveBeenCalled();
    expect(projectFindOneAndUpdate).not.toHaveBeenCalled();
  });

  // Dragged out of Done and back: the closing move is a genuine one each time, so only the
  // successor already on record can stop the second mint
  it("mints nothing for an occurrence that already has a successor", async () => {
    setup();
    taskExists.mockResolvedValueOnce({ _id: "t2" });
    await changeStatus(db, "p1", "t1", "shipped", "actor");
    await flush();

    expect(taskExists).toHaveBeenCalledWith({ recurringParentId: "t1", organisation: DEFAULT_ORGANISATION_ID });
    expect(taskCreate).not.toHaveBeenCalled();
    expect(projectFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("carries the series' end into the occurrence it mints", async () => {
    const recurrence = { frequency: "weekly", interval: 1, endDate: "2999-12-31T00:00:00.000Z" };
    setup({ recurrence });
    await changeStatus(db, "p1", "t1", "shipped", "actor");
    await flush();

    expect(minted()?.recurrence).toEqual({ ...recurrence, anchorDay: null });
  });
});

/**
 * BP-463: `endDate` was neither stored nor rejected — a client setting one got a 200 and a series
 * that ran forever — and the interval's stated maximum of 365 was an HTML attribute and nothing
 * else, so a pasted 400 was accepted and stored end to end.
 */
describe("what a client may say about a repeating task", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sprintExists.mockResolvedValue(null);
    projectFindOneAndUpdate.mockResolvedValue({
      _id: "p1",
      taskCounter: 1,
      key: "BP",
      ...customBoard,
    });
    taskCreate.mockImplementation(async (doc: Record<string, unknown>) => ({ ...doc, _id: "new" }));
    taskFindById.mockReturnValue({ populate: () => ({ lean: async () => ({ _id: "new" }) }) });
    const stored = { _id: "t1", taskNumber: 7, status: "ready", title: "x" };
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored),
      populate: () => ({ lean: () => Promise.resolve(stored) }),
    });
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve(stored) });
  });

  const created = () => taskCreate.mock.calls.at(-1)?.[0];
  const written = () =>
    (findOneAndUpdate.mock.calls.at(-1)?.[1] as { $set?: Record<string, unknown> })?.$set;

  it("refuses an interval above the stated maximum rather than storing it", async () => {
    const result = await createTask(db, "p1", "actor", {
      title: "x",
      recurrence: { frequency: "weekly", interval: 400 },
    });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.status).toBe(400);
    expect(result.ok === false && result.error).toContain("365");
    expect(taskCreate).not.toHaveBeenCalled();
  });

  it("refuses an interval below one", async () => {
    const result = await createTask(db, "p1", "actor", {
      title: "x",
      recurrence: { frequency: "weekly", interval: 0 },
    });

    expect(result.ok === false && result.status).toBe(400);
  });

  it("refuses a frequency the schema does not have", async () => {
    const result = await createTask(db, "p1", "actor", {
      title: "x",
      recurrence: { frequency: "fortnightly", interval: 1 },
    });

    expect(result.ok === false && result.status).toBe(400);
  });

  // The worst of the three possible answers was the one it gave: 200 and a silent discard
  it("refuses an end date it cannot read rather than dropping it", async () => {
    const result = await createTask(db, "p1", "actor", {
      title: "x",
      recurrence: { frequency: "weekly", interval: 1, endDate: "whenever" },
    });

    expect(result.ok === false && result.status).toBe(400);
    expect(result.ok === false && result.error).toContain("endDate");
  });

  it("stores the end a client does give", async () => {
    const result = await createTask(db, "p1", "actor", {
      title: "x",
      recurrence: { frequency: "weekly", interval: 1, endDate: "2026-12-31" },
    });

    expect(result.ok).toBe(true);
    expect(created()?.recurrence.endDate).toEqual(new Date("2026-12-31"));
  });

  // No end is still the ordinary case, and saying so explicitly is what the editors send
  it("takes a null end as a series with no end", async () => {
    const result = await createTask(db, "p1", "actor", {
      title: "x",
      recurrence: { frequency: "weekly", interval: 1, endDate: null },
    });

    expect(result.ok).toBe(true);
    expect(created()?.recurrence.endDate).toBeNull();
  });

  it("refuses the same interval on an edit", async () => {
    const result = await updateTask(
      db,
      "p1",
      "t1",
      { recurrence: { frequency: "daily", interval: 100000 } },
      "actor"
    );

    expect(result.ok === false && result.status).toBe(400);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  // BP-486's invalidation rule, and the fragile half of it: the anchor is a stored fact, so what
  // keeps it honest is deciding correctly *when* it stops being true. Driven through `updateTask`
  // rather than through the helper, because the rule is about which fields the edit touched.
  describe("which day a monthly series stays anchored to", () => {
    const storedWith = (over: Record<string, unknown>) => {
      const stored = { _id: "t1", taskNumber: 7, status: "ready", title: "x", ...over };
      findOne.mockReturnValue({
        lean: () => Promise.resolve(stored),
        populate: () => ({ lean: () => Promise.resolve(stored) }),
      });
    };
    const anchored = { frequency: "monthly", interval: 1, endDate: null, anchorDay: 31 };

    // Both editors send the whole recurrence back with no anchor in it, so without carrying the
    // stored one across, changing the interval would quietly cost a person the 31st they chose.
    it("keeps it when only the rhythm changes", async () => {
      storedWith({ recurrence: anchored });
      await updateTask(db, "p1", "t1", { recurrence: { frequency: "monthly", interval: 2 } }, "actor");

      expect((written()?.recurrence as { anchorDay?: number })?.anchorDay).toBe(31);
    });

    // A different rhythm is not the same series' day: the next mint takes it from the due date.
    it("drops it when the frequency changes", async () => {
      storedWith({ recurrence: anchored });
      await updateTask(db, "p1", "t1", { recurrence: { frequency: "weekly", interval: 1 } }, "actor");

      expect((written()?.recurrence as { anchorDay?: number | null })?.anchorDay).toBeNull();
    });

    // Writing a due date IS choosing a day, and this is what lets somebody retarget a series by
    // editing it — the reason the anchor cannot just live at the series' root.
    it("clears it when the due date is chosen again", async () => {
      storedWith({ recurrence: anchored });
      await updateTask(db, "p1", "t1", { dueDate: "2026-03-05" }, "actor");

      expect(written()).toMatchObject({ "recurrence.anchorDay": null });
    });

    // The dotted path would otherwise build a partial subdocument on a task that has no rhythm,
    // and `frequency` is required — so the write would fail validation as a 500.
    it("writes nothing about it when the task does not repeat", async () => {
      storedWith({ recurrence: null });
      await updateTask(db, "p1", "t1", { dueDate: "2026-03-05" }, "actor");

      expect(Object.keys(written() ?? {})).not.toContain("recurrence.anchorDay");
    });

    // Both at once is the create-form-style edit: the recurrence is fresh, so the due date decides
    // and there is no dotted path to conflict with the subdocument being replaced.
    it("lets the new due date decide when both are written together", async () => {
      storedWith({ recurrence: anchored });
      await updateTask(
        db,
        "p1",
        "t1",
        { dueDate: "2026-03-05", recurrence: { frequency: "monthly", interval: 1 } },
        "actor"
      );

      const set = written() ?? {};
      expect((set.recurrence as { anchorDay?: number | null })?.anchorDay).toBeNull();
      expect(Object.keys(set)).not.toContain("recurrence.anchorDay");
    });
  });

  it("stores an end set on an edit", async () => {
    const result = await updateTask(
      db,
      "p1",
      "t1",
      { recurrence: { frequency: "daily", interval: 2, endDate: "2026-12-31" } },
      "actor"
    );

    expect(result.ok).toBe(true);
    expect(written()?.recurrence).toEqual({
      anchorDay: null,
      frequency: "daily",
      interval: 2,
      endDate: new Date("2026-12-31"),
    });
  });

  it("still clears the recurrence when an edit sends none", async () => {
    const result = await updateTask(db, "p1", "t1", { recurrence: null }, "actor");

    expect(result.ok).toBe(true);
    expect(written()?.recurrence).toBeNull();
  });
});

// BP-314: `sprint` was on updateTask's allowed list and written straight through, and the sprint
// routes then read and sweep by sprint id alone — so a task from board A could sit in board B's
// sprint, inflate its counts and be moved when B completed it.
const OURS = "507f1f77bcf86cd799439011";

describe("a task's sprint has to belong to the task's project", () => {
  const OTHER = "507f1f77bcf86cd799439012";

  beforeEach(() => {
    sprintExists.mockClear();
    sprintExists.mockResolvedValue(null);
    // Set here rather than inherited from whichever describe ran last: the three tests that reach
    // the write were passing on a mock configured elsewhere in this file, and failed under
    // --sequence.shuffle.tests roughly one run in four.
    const task = { _id: "t1", taskNumber: 1, status: "doing", title: "x" };
    findOne.mockReturnValue({
      lean: () => Promise.resolve(task),
      populate: () => ({ lean: () => Promise.resolve(task) }),
    });
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve(task) });
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
  });

  it("refuses a sprint this project does not have", async () => {
    const result = await updateTask(db, "p1", "t1", { sprint: OTHER }, "actor");

    expect(result.ok).toBe(false);
    expect(sprintExists).toHaveBeenCalledWith({ _id: OTHER, project: "p1", organisation: DEFAULT_ORGANISATION_ID });
  });

  it("refuses a sprint id that is not an object id at all", async () => {
    const result = await updateTask(db, "p1", "t1", { sprint: "nope" }, "actor");

    expect(result.ok).toBe(false);
    expect(sprintExists).not.toHaveBeenCalled();
  });

  it("lets a task be taken out of its sprint", async () => {
    const result = await updateTask(db, "p1", "t1", { sprint: null }, "actor");

    expect(sprintExists).not.toHaveBeenCalled();
    expect(result.ok).toBe(true);
  });

  // "" is what a cleared <select> sends. sprint is an ObjectId, so it used to reach the update and
  // surface as a CastError 500 rather than clearing the field.
  it("treats an empty string as clearing the sprint, not as a value to cast", async () => {
    const result = await updateTask(db, "p1", "t1", { sprint: "" }, "actor");

    expect(sprintExists).not.toHaveBeenCalled();
    expect(result.ok).toBe(true);
    const written = findOneAndUpdate.mock.calls.at(-1)?.[1] as { $set?: Record<string, unknown> };
    expect(written?.$set?.sprint ?? null).toBeNull();
  });

  it("keeps a sprint this project does have", async () => {
    sprintExists.mockResolvedValue({ _id: OURS });

    const result = await updateTask(db, "p1", "t1", { sprint: OURS }, "actor");

    expect(result.ok).toBe(true);
    expect(sprintExists).toHaveBeenCalledWith({ _id: OURS, project: "p1", organisation: DEFAULT_ORGANISATION_ID });
  });
});

// createTask writes `sprint` too, and reverting its guard used to leave the whole suite green
describe("createTask and a foreign sprint", () => {
  const OTHER = "507f1f77bcf86cd799439012";

  beforeEach(() => {
    sprintExists.mockClear();
    sprintExists.mockResolvedValue(null);
    // The board createTask validates against, read before the counter moves (BP-438)
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    projectFindOneAndUpdate.mockResolvedValue({
      _id: "p1",
      taskCounter: 1,
      key: "BP",
      ...customBoard,
    });
    taskCreate.mockImplementation(async (doc: Record<string, unknown>) => ({ ...doc, _id: "new" }));
    taskFindById.mockReturnValue({ populate: () => ({ lean: async () => ({ _id: "new" }) }) });
  });

  it("does not store a sprint belonging to another project", async () => {
    await createTask(db, "p1", "actor", { title: "x", sprint: OTHER });

    expect(sprintExists).toHaveBeenCalledWith({ _id: OTHER, project: "p1", organisation: DEFAULT_ORGANISATION_ID });
    expect(taskCreate.mock.calls.at(-1)?.[0].sprint).toBeNull();
  });

  it("does not query for a sprint id that is not an object id", async () => {
    await createTask(db, "p1", "actor", { title: "x", sprint: "nope" });

    expect(sprintExists).not.toHaveBeenCalled();
    expect(taskCreate.mock.calls.at(-1)?.[0].sprint).toBeNull();
  });

  it("keeps a sprint this project does have", async () => {
    sprintExists.mockResolvedValue({ _id: OURS });

    await createTask(db, "p1", "actor", { title: "x", sprint: OURS });

    expect(taskCreate.mock.calls.at(-1)?.[0].sprint).toBe(OURS);
  });
});

/**
 * BP-515. Sibling of BP-511's `assignee` fix, raised by that ticket's independent review:
 * `createTask` and `updateTask` interpolated `category`/`status` into their refusal with no
 * bound, and reached a model as a tool result the same way `noAccessToAssign` does. The GET route's
 * four refusals already slice to 64; these did not.
 *
 * Widened twice past what the ticket named, both times because the same interpolation exists a
 * second place: `updateTask` carries an identical category/status pair the ticket did not quote,
 * and `schemaValuesOrRefusal` — called by both writers — does the same to `priority` and
 * `dueDate` (caught by this file's own independent review). Same root cause each time, fixed
 * together rather than filed as near-duplicate tickets.
 *
 * `.not.toContain("y".repeat(65))` rather than a loose `error.length` bound: the review that
 * found the widened scope also found that `toBeLessThan(500)` passes for a slice at 400, so it
 * does not actually pin the 64 this ticket is about.
 */
describe("createTask and updateTask do not echo an unbounded value into their refusals", () => {
  const board = { categories: [{ name: "bug" }], ...customBoard };
  const UNBOUNDED = "y".repeat(5000);
  const NOT_SLICED = "y".repeat(65);

  beforeEach(() => {
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board) });
  });

  describe.each([
    ["category", "createTask", (v: unknown) => createTask(db, "p1", "actor", { title: "x", category: v })],
    ["status", "createTask", (v: unknown) => createTask(db, "p1", "actor", { title: "x", status: v })],
    ["category", "updateTask", (v: unknown) => updateTask(db, "p1", "t1", { category: v }, "actor")],
    ["status", "updateTask", (v: unknown) => updateTask(db, "p1", "t1", { status: v }, "actor")],
    ["priority", "createTask", (v: unknown) => createTask(db, "p1", "actor", { title: "x", priority: v })],
    ["priority", "updateTask", (v: unknown) => updateTask(db, "p1", "t1", { priority: v }, "actor")],
    ["dueDate", "createTask", (v: unknown) => createTask(db, "p1", "actor", { title: "x", dueDate: v })],
    ["dueDate", "updateTask", (v: unknown) => updateTask(db, "p1", "t1", { dueDate: v }, "actor")],
  ] as const)("%s, via %s", (_field, _writer, call) => {
    it("bounds an unbounded value in its refusal", async () => {
      const result = await call(UNBOUNDED);

      expect(result).toMatchObject({ ok: false, status: 400 });
      expect((result as { error: string }).error).not.toContain(NOT_SLICED);
    });

    // The control: a short invalid value still names itself, so the bound has not swallowed the
    // information an honest caller needs to fix their request.
    it("still names a short invalid value", async () => {
      const result = await call("not-real");

      expect(result).toMatchObject({ error: expect.stringContaining("not-real") });
    });
  });
});

/**
 * Choosing the agent chooses what runs on the operator's machine, under bypassPermissions, in
 * their own checkout. BP-345 held it to instance admins because, at the time, choosing one could
 * arm a machine belonging to somebody else. Since BP-358 a claim takes only what its own owner
 * assigned to themselves, so the routing holds that boundary — see "what a member can and cannot
 * arm by choosing an agent" — and the choice belongs to whoever may edit the task, which is what
 * `withProjectPermission` on the route already answers.
 *
 * What stays here is which agents may run on this project at all, below.
 */
describe("choosing a task's agent", () => {
  const AGENT = "69a52e3b399b27d3cbb2c5a5";
  const OTHER = "69a52e3b399b27d3cbb2c5b7";

  // Exactly what the API stores for an agent somebody has actually composed. Not `{}`: an agent
  // with no composition is a real and common state — every agent is empty between "New agent" and
  // the first block dragged into it — and a fixture that always carried one could never notice a
  // writer that lets a draft through onto a task (BP-358).
  const COMPOSED = { implementation: [{ key: "write-the-change" }] };

  /**
   * Three people, never collapsed into one id. With the caller, the assignee and the agent's owner
   * all the same string, "the actor owns this agent" and "the actor is the assignee" are the same
   * assertion, and no test below could say which of the two rules was doing the work.
   */
  const ACTOR = "u-actor";
  const MATE = "u-colleague";

  // The before-image the activity log reads. Answered through both `lean()` and `populate().lean()`
  // so a change of shape in the reader does not silently hand every test an undefined task.
  //
  // The assignee arrives POPULATED, which is the shape updateTask reads it in; `assignedBy` mirrors
  // it, so every fixture here is a task somebody handed to themselves — the only shape a machine
  // ever takes, and therefore the only one worth asking about an agent.
  function storedAgent(agent: string | null, assignee: string | null = ACTOR) {
    const task = {
      _id: "t1",
      taskNumber: 1,
      status: "doing",
      title: "x",
      agent,
      assignee: assignee ? { _id: assignee, username: "whoever" } : null,
      assignedBy: assignee,
    };
    findOne.mockReturnValue({
      lean: () => Promise.resolve(task),
      populate: () => ({ lean: () => Promise.resolve(task) }),
    });
  }

  beforeEach(() => {
    findOneAndUpdate.mockReset();
    findOneAndUpdate.mockReturnValue({
      populate: () => Promise.resolve({ _id: "t1", taskNumber: 1, title: "x", execution: {} }),
    });
    projectFindOne.mockReset();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    // Its own describe sets this, rather than inheriting a mock from the block above — under
    // --sequence.shuffle that inheritance made two of these pass by accident.
    findOne.mockReset();
    storedAgent(null);
    agentInTheCatalog({ _id: AGENT, scope: "global", name: "Default", composition: COMPOSED });
  });

  /**
   * The bar BP-345 raised. updateTask took a `mayChooseAgent` boolean the route computed from the
   * live principal, defaulting to false, and answered 403 without it. Nothing about the caller is
   * consulted any more — the project gate on the route is the whole of it — so an ordinary member's
   * write goes through.
   */
  it("lets an ordinary caller choose one, with no capability to pass", async () => {
    const result = await updateTask(db, "p1", "t1", { agent: AGENT }, "member");

    expect(result.ok).toBe(true);
    expect(setStage(findOneAndUpdate.mock.calls[0][1]).agent).toBe(AGENT);
  });

  // "" is what a cleared picker sends, and it is not a value an ObjectId ref can hold. Without the
  // normalisation it reaches agentUsableOnProject and comes back as "that agent cannot run here" —
  // a 400 about a foreign agent, for the act of choosing none.
  it("lets the same caller clear it again, storing null rather than an empty string", async () => {
    storedAgent(AGENT);

    const result = await updateTask(db, "p1", "t1", { agent: "" }, "member");

    expect(result.ok).toBe(true);
    expect(setStage(findOneAndUpdate.mock.calls[0][1]).agent).toBeNull();
  });

  // The catalog is consulted for the field, not for the request: an ordinary edit must not start
  // paying for a lookup, nor fail on an agent it never named
  it("leaves an edit that names no agent alone", async () => {
    agentFindOne.mockClear();

    const result = await updateTask(db, "p1", "t1", { title: "renamed" }, "member");

    expect(result.ok).toBe(true);
    expect(setStage(findOneAndUpdate.mock.calls[0][1])).not.toHaveProperty("agent");
    expect(agentFindOne).not.toHaveBeenCalled();
  });

  describe("and which agents may run here at all", () => {
    it("refuses a project agent belonging to another project", async () => {
      agentInTheCatalog({ _id: AGENT, scope: "project", project: "p2", composition: COMPOSED });

      const result = await updateTask(db, "p1", "t1", { agent: AGENT }, ACTOR);

      expect(result).toMatchObject({ ok: false, status: 400 });
      expect(findOneAndUpdate).not.toHaveBeenCalled();
    });

    // On a COLLEAGUE's task, deliberately: a project agent was authored by a project admin
    // (`POST /api/agents` refuses one otherwise), so it is the board's own composition and runs
    // wherever the board's work goes. Nothing about it depends on who is holding the task.
    it("accepts a project agent belonging to this one, on anybody's task", async () => {
      storedAgent(null, MATE);
      agentInTheCatalog({ _id: AGENT, scope: "project", project: "p1", composition: COMPOSED });

      expect((await updateTask(db, "p1", "t1", { agent: AGENT }, ACTOR)).ok).toBe(true);
    });

    // Pointing a task at somebody else's personal agent would run their prompts, with write
    // access, on this project's checkout
    it("refuses another person's personal agent", async () => {
      agentInTheCatalog({ _id: AGENT, scope: "user", owner: OTHER, composition: COMPOSED });

      const result = await updateTask(db, "p1", "t1", { agent: AGENT }, ACTOR);

      expect(result).toMatchObject({ ok: false, status: 400 });
    });

    it("accepts the caller's own personal agent, on the caller's own task", async () => {
      agentInTheCatalog({ _id: AGENT, scope: "user", owner: ACTOR, composition: COMPOSED });

      expect((await updateTask(db, "p1", "t1", { agent: AGENT }, ACTOR)).ok).toBe(true);
    });

    /**
     * The hole the lowering left. A claim runs on the machine of whoever assigned the task to
     * themselves, and that need not be whoever picked the agent — so "the actor owns it" alone let
     * a member compose an agent from admin-authored blocks, put `merge` in it with no review gate
     * ahead of it (which agent-rules grades risky, not broken, so it stores), point a colleague's
     * self-assigned task at it and have it run on the colleague's machine under their credentials.
     *
     * Authoring a PROJECT agent takes project-admin; authoring a personal one takes nothing. So
     * this is the only scope where the composition is unvetted, and the only one narrowed.
     */
    it("refuses the caller's own personal agent on a colleague's task", async () => {
      storedAgent(null, MATE);
      agentInTheCatalog({ _id: AGENT, scope: "user", owner: ACTOR, composition: COMPOSED });

      const result = await updateTask(db, "p1", "t1", { agent: AGENT }, ACTOR);

      expect(result).toMatchObject({ ok: false, status: 400 });
      expect(findOneAndUpdate).not.toHaveBeenCalled();
    });

    // Distinguished from the foreign-owner refusal above, which shares the status and the code path
    // but not the message. Asserting only on `ok` would pass with either, and the two say opposite
    // things about what the reader should do next.
    it("says which task a personal agent would run on, and how to get there", async () => {
      storedAgent(null, MATE);
      agentInTheCatalog({ _id: AGENT, scope: "user", owner: ACTOR, composition: COMPOSED });

      const { error } = (await updateTask(db, "p1", "t1", { agent: AGENT }, ACTOR)) as {
        error: string;
      };

      expect(error).not.toMatch(/cannot run on this project/i);
      expect(error).toMatch(/personal agent/i);
      expect(error).toMatch(/assign this task to yourself/i);
      expect(error).toMatch(/project's agents/i);
    });

    // Nobody's task is not your task. An unassigned one is also the state a release leaves behind,
    // and whoever picks it up next would be the one running this composition.
    it("refuses the caller's own personal agent on an unassigned task", async () => {
      storedAgent(null, null);
      agentInTheCatalog({ _id: AGENT, scope: "user", owner: ACTOR, composition: COMPOSED });

      expect((await updateTask(db, "p1", "t1", { agent: AGENT }, ACTOR)).ok).toBe(false);
    });

    // A global agent is what the instance ships. It answers to neither rule, and asking it to would
    // make the built-in default unpickable on every task not already in the caller's hands.
    it("accepts a global agent whoever is holding the task", async () => {
      storedAgent(null, MATE);

      expect((await updateTask(db, "p1", "t1", { agent: AGENT }, ACTOR)).ok).toBe(true);
    });

    /**
     * Assignee and agent travel in one PUT — the detail view's auto-save sends every edited field
     * together — so the pair that matters is the one the task ENDS UP with. Read the stored
     * assignee instead and `{ assignee: colleague, agent: mine }` goes through on the strength of a
     * pairing the same write is about to end.
     */
    describe("the pairing it judges is the one the update leaves behind", () => {
      beforeEach(() => {
        agentInTheCatalog({ _id: AGENT, scope: "user", owner: ACTOR, composition: COMPOSED });
      });

      it("refuses handing my own task, and my own agent with it, to a colleague", async () => {
        storedAgent(null, ACTOR);
        userFindOne.mockResolvedValue({ _id: MATE, username: "colleague" });

        const result = await updateTask(
          db,
          "p1",
          "t1",
          { assignee: "colleague", agent: AGENT },
          ACTOR
        );

        expect(result).toMatchObject({ ok: false, status: 400 });
      });

      // The other direction, and the reason the check cannot simply read the stored value either:
      // taking a colleague's task on and picking my own agent in the same gesture is allowed
      it("accepts taking the task on and picking my own agent in one write", async () => {
        storedAgent(null, MATE);
        userFindOne.mockResolvedValue({ _id: ACTOR, username: "me" });

        expect(
          (await updateTask(db, "p1", "t1", { assignee: "me", agent: AGENT }, ACTOR)).ok
        ).toBe(true);
      });

      /**
       * Leaving the active column takes the task off the worker holding it, and that write blanks
       * the assignee — so the task this update leaves behind belongs to nobody, whatever it was
       * assigned to when it was read. Whoever picks it up next would be the one running this
       * composition, which is the case the rule exists for.
       */
      it("refuses my own agent in the same write that releases the task from a run", async () => {
        const held = {
          _id: "t1",
          taskNumber: 1,
          status: "doing",
          title: "x",
          agent: null,
          assignee: { _id: ACTOR, username: "me" },
          assignedBy: ACTOR,
          execution: { runId: "r1", workerId: "w1" },
        };
        findOne.mockReturnValue({
          lean: () => Promise.resolve(held),
          populate: () => ({ lean: () => Promise.resolve(held) }),
        });

        const result = await updateTask(
          db,
          "p1",
          "t1",
          { status: "ready", agent: AGENT },
          ACTOR,
          true
        );

        expect(result).toMatchObject({ ok: false, status: 400 });
        expect(findOneAndUpdate).not.toHaveBeenCalled();
      });
    });

    it("refuses an id that is not an object id, without querying for it", async () => {
      agentFindOne.mockClear();

      const result = await updateTask(db, "p1", "t1", { agent: "nonsense" }, ACTOR);

      expect(result).toMatchObject({ ok: false, status: 400 });
      expect(agentFindOne).not.toHaveBeenCalled();
    });

    it("refuses an agent that does not exist", async () => {
      agentInTheCatalog(null);

      expect((await updateTask(db, "p1", "t1", { agent: AGENT }, ACTOR)).ok).toBe(false);
    });

    /**
     * Every agent is born empty — `NewAgent` is {name, description, projectId} with no composition
     * — and storing an empty one is deliberate: it is a draft until something is dragged into it.
     *
     * Since BP-358 the task's own agent is the only thing a claim resolves, so an empty one written
     * onto a task is a task no machine can serve: snapshotFor answers null, the route hands it
     * straight back, and it sorts first again thirty seconds later. Nothing escalates, nothing is
     * logged, and every other claimable task on the project waits behind it.
     */
    describe("an agent nobody has composed yet", () => {
      const draft = (over: Record<string, unknown> = {}) =>
        agentInTheCatalog({ _id: AGENT, scope: "global", name: "Untitled agent", ...over });

      it("is refused, naming it and saying what is missing", async () => {
        draft();

        const result = await updateTask(db, "p1", "t1", { agent: AGENT }, ACTOR);

        expect(result).toMatchObject({ ok: false, status: 400 });
        expect((result as { error: string }).error).toContain("Untitled agent");
        expect((result as { error: string }).error).toMatch(/no steps/i);
        expect(findOneAndUpdate).not.toHaveBeenCalled();
      });

      // Distinguished from the cross-project and foreign-owner refusals, which share the status
      // and the code path but not the message — asserting only on `ok` would pass with either
      it("is refused for its emptiness, not for its scope", async () => {
        draft({ scope: "user", owner: ACTOR });

        const result = await updateTask(db, "p1", "t1", { agent: AGENT }, ACTOR);

        expect((result as { error: string }).error).not.toMatch(/cannot run on this project/i);
        expect((result as { error: string }).error).toMatch(/no steps/i);
      });

      // Buckets present but empty is what an agent looks like after its last block is removed
      it("is refused when every bucket it has is empty", async () => {
        draft({ composition: { analysis: [], implementation: [], delivery: [] } });

        expect((await updateTask(db, "p1", "t1", { agent: AGENT }, ACTOR)).ok).toBe(false);
      });

      // A bucket written before entries existed holds bare key strings, and normaliseComposition
      // reads either shape. One of those agents is runnable and must not be refused as a draft.
      it("accepts an agent whose composition still holds bare keys", async () => {
        draft({ composition: { implementation: ["write-the-change"] } });

        expect((await updateTask(db, "p1", "t1", { agent: AGENT }, ACTOR)).ok).toBe(true);
      });
    });
  });
});

/**
 * Assigning a task to yourself means "I am working on this" in every tracker. Under BP-358 a
 * machine takes its owner's work, so without recording who did the assigning there is no way to
 * tell that from "somebody handed this to my machine".
 */
describe("a task records who assigned it", () => {
  beforeEach(() => {
    findOneAndUpdate.mockReset();
    findOneAndUpdate.mockReturnValue({
      populate: () => Promise.resolve({ _id: "t1", taskNumber: 1, title: "x", execution: {} }),
    });
    projectFindOne.mockReset();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    // Assigned to somebody already, and POPULATED, which is the shape updateTask reads it in —
    // an unassigned fixture could not tell "the assignee moved" from "the body named the same one"
    const task = {
      _id: "t1",
      taskNumber: 1,
      status: "doing",
      title: "x",
      assignee: { _id: "u1", username: "owner", fullName: "Owner" },
      // Already recorded, so the no-op cases below are about the assignee not moving rather than
      // about the legacy repair
      assignedBy: "u9",
    };
    findOne.mockReturnValue({
      lean: () => Promise.resolve(task),
      populate: () => ({ lean: () => Promise.resolve(task) }),
    });
    // What User.findOne actually resolves to here — updateTask reads `._id` off it directly, with
    // no .lean(), so a mock wrapping the document in one would leave the id undefined
    userFindOne.mockResolvedValue({ _id: "u2", username: "kuba" });
  });

  // BP-832. Nobody can hand work to an account that signs in by no path
  it("refuses a deactivated assignee, in the words a stranger gets", async () => {
    userFindOne.mockResolvedValue({ _id: "u2", username: "kuba", deactivatedAt: new Date() });
    canBeAssignedMock.mockResolvedValueOnce(false);

    const result = await updateTask(db, "p1", "t1", { assignee: "kuba" }, "actor");

    expect(result).toMatchObject({ ok: false, status: 400, error: noAccessToAssign("kuba") });
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("says why when a task on this board already names them", async () => {
    userFindOne.mockResolvedValue({ _id: "u2", username: "kuba", deactivatedAt: new Date() });
    canBeAssignedMock.mockResolvedValueOnce(false);
    taskExists.mockResolvedValueOnce({ _id: "t9" });

    const result = await updateTask(db, "p1", "t1", { assignee: "kuba" }, "actor");

    expect(result).toMatchObject({ ok: false, status: 400, error: "kuba is deactivated" });
    expect(taskExists).toHaveBeenCalledWith(expect.objectContaining({ project: "p1", assignee: "u2" }));
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("stamps the actor when the assignee changes", async () => {
    await updateTask(db, "p1", "t1", { assignee: "kuba" }, "actor");

    expect(setStage(findOneAndUpdate.mock.calls[0][1]).assignedBy).toBe("actor");
  });

  it("stamps it when a task is unassigned, so the field never describes an older assignee", async () => {
    await updateTask(db, "p1", "t1", { assignee: null }, "actor");

    expect(setStage(findOneAndUpdate.mock.calls[0][1]).assignedBy).toBe("actor");
  });

  /**
   * The same call `agent` makes: re-sending the value a task already carries is a no-op. A REST or
   * MCP consumer that GETs a task, edits one field and PUTs the whole object back would otherwise
   * re-stamp itself as the assigner — which silently takes the task out of what any machine may
   * claim, with no error, no activity row, and a card that looks exactly as it did.
   */
  it("leaves the assigner alone when the body re-sends the assignee it already has", async () => {
    userFindOne.mockResolvedValue({ _id: "u1", username: "owner" });

    await updateTask(db, "p1", "t1", { assignee: "owner", title: "renamed" }, "somebody-else");

    expect(setStage(findOneAndUpdate.mock.calls[0][1])).not.toHaveProperty("assignedBy");
  });

  // Resolved first, then compared: the body carries a username and the stored value is an id, so
  // comparing before resolution would read every re-send as a change
  it("compares the resolved id, not the username the body carried", async () => {
    userFindOne.mockResolvedValue({ _id: "u1", username: "owner" });

    await updateTask(db, "p1", "t1", { assignee: "OWNER" }, "somebody-else");

    expect(setStage(findOneAndUpdate.mock.calls[0][1])).not.toHaveProperty("assignedBy");
  });

  /**
   * Every task stored before BP-358 has no assigner, and the documented repair is the ordinary
   * gesture: assign it. For the common legacy shape — already assigned to you — that assignment
   * does not MOVE, so the no-op rule above would make the repair a no-op too and the Agent row's
   * "assign it again to record that" a lie. Caught by e2e/claim-ownership.spec.ts, which drives the
   * real writer against a real document.
   */
  function legacyTaskAssignedTo(userId: string) {
    const legacy = { _id: "t1", taskNumber: 1, status: "doing", title: "x", assignee: { _id: userId } };
    findOne.mockReturnValue({
      lean: () => Promise.resolve(legacy),
      populate: () => ({ lean: () => Promise.resolve(legacy) }),
    });
    userFindOne.mockResolvedValue({ _id: userId, username: "owner" });
  }

  it("stamps a task that has no assigner yet, when its assignee takes it on themselves", async () => {
    legacyTaskAssignedTo("u1");

    await updateTask(db, "p1", "t1", { assignee: "owner" }, "u1");

    expect(setStage(findOneAndUpdate.mock.calls[0][1]).assignedBy).toBe("u1");
  });

  /**
   * The other side of the same clause, and the reason it is not simply "stamp whenever nothing is
   * recorded". The PM agent, MCP under a second account and any REST client that GETs a task and
   * PUTs the whole object back all send the assignee unchanged — and each would stamp ITSELF as
   * the assigner of a legacy task. That reads as a definite "somebody else handed you this" where
   * the truth is "nobody recorded it", and it is worse than the blank: the notice for it offers no
   * remedy, and the owner re-selecting themselves then changes nothing at all.
   */
  it("leaves a legacy task blank when a third writer merely echoes its assignee", async () => {
    legacyTaskAssignedTo("u1");

    await updateTask(db, "p1", "t1", { assignee: "owner", title: "renamed" }, "the-pm-agent");

    expect(setStage(findOneAndUpdate.mock.calls[0][1])).not.toHaveProperty("assignedBy");
  });

  // Still a hand-over when it really is one: moving a legacy task to somebody else records who did
  // it, actor and assignee being different people being exactly what that field is for
  it("still stamps a third writer that moves a legacy task to a different assignee", async () => {
    legacyTaskAssignedTo("u1");
    userFindOne.mockResolvedValue({ _id: "u2", username: "kuba" });

    await updateTask(db, "p1", "t1", { assignee: "kuba" }, "the-pm-agent");

    expect(setStage(findOneAndUpdate.mock.calls[0][1]).assignedBy).toBe("the-pm-agent");
  });

  it("leaves it alone when the edit touches no assignee", async () => {
    await updateTask(db, "p1", "t1", { title: "renamed" }, "actor");

    expect(setStage(findOneAndUpdate.mock.calls[0][1])).not.toHaveProperty("assignedBy");
  });

  /**
   * assignedBy is what says a machine may act unattended, and it is kept honest only by being
   * absent from updateTask's `allowed` array — so a request body naming it is dropped. Nothing
   * pinned that, and adding the field to the whitelist would look like an ordinary oversight while
   * handing every client the ability to forge its own consent.
   */
  it("ignores an assignedBy the caller supplied, rather than storing it", async () => {
    await updateTask(db, "p1", "t1", { title: "renamed", assignedBy: "somebody-else" }, "actor");

    expect(setStage(findOneAndUpdate.mock.calls[0][1])).not.toHaveProperty("assignedBy");
  });

  /**
   * BP-381, and the same rule one field along. `decision` is what says a person read a change and
   * accepted the push; it is written by one worker-credentialed route and nowhere else, and the
   * only thing keeping MCP, the edit form and the PM agent out of it is that it is not on this
   * list. A record forged here with `acceptable: true` and `state: "accepted"` is an unattended
   * agent authorising its own push.
   */
  it("ignores a decision the caller supplied, rather than storing it", async () => {
    await updateTask(
      db,
      "p1",
      "t1",
      { title: "renamed", decision: { state: "accepted", acceptable: true } },
      "actor"
    );

    expect(setStage(findOneAndUpdate.mock.calls[0][1])).not.toHaveProperty("decision");
  });
});

// createTask writes assignedBy too, and none of the tests above exercise that path
/**
 * BP-400. A task could be handed to somebody who cannot open the board. Since BP-328 delivery
 * checks the grant, so they correctly hear nothing — which left the assignment itself silently
 * broken: a 200, an avatar on the card, and nobody working on it.
 *
 * The rule lives in grants.ts and is exercised against real filters in grants.test.ts. What is
 * under test here is that task-service asks it, and obeys the answer, on every path that writes an
 * assignee — which is these two functions and nothing else in the repo.
 */
describe("assigning somebody who cannot reach the board", () => {
  beforeEach(() => {
    findOneAndUpdate.mockReset();
    findOneAndUpdate.mockReturnValue({
      populate: () => Promise.resolve({ _id: "t1", taskNumber: 1, title: "x", execution: {} }),
    });
    projectFindOne.mockReset();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    const task = {
      _id: "t1",
      taskNumber: 1,
      status: "doing",
      title: "x",
      assignee: { _id: "u1", username: "owner", fullName: "Owner" },
      assignedBy: "u9",
    };
    findOne.mockReturnValue({
      lean: () => Promise.resolve(task),
      populate: () => ({ lean: () => Promise.resolve(task) }),
    });
    userFindOne.mockResolvedValue({ _id: "u2", username: "kuba" });
  });

  it("refuses the move, with a 400 rather than a silent success", async () => {
    canBeAssignedMock.mockResolvedValue(false);

    const result = await updateTask(db, "p1", "t1", { assignee: "kuba" }, "actor");

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ status: 400 });
  });

  it("names the person it refused", async () => {
    canBeAssignedMock.mockResolvedValue(false);

    const result = await updateTask(db, "p1", "t1", { assignee: "kuba" }, "actor");

    expect(result).toMatchObject({ error: expect.stringContaining("kuba") });
    expect(result).toMatchObject({ error: expect.stringMatching(/no access to this board/i) });
  });

  it("tells a viewer apart from a stranger, since the board's own roster already names them", async () => {
    canBeAssignedMock.mockResolvedValue(false);
    readersMock.mockImplementation(async (ids) => ids);

    const result = await updateTask(db, "p1", "t1", { assignee: "kuba" }, "actor");

    expect(result).toMatchObject({ status: 400, error: expect.stringMatching(/@kuba's role on this board cannot be given work/) });
  });

  it("writes nothing at all when it refuses", async () => {
    canBeAssignedMock.mockResolvedValue(false);

    await updateTask(db, "p1", "t1", { assignee: "kuba" }, "actor");

    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  // The control. Without it, a refusal caused by a mis-wired fixture reads exactly like the rule
  // working — every assertion above would pass against a task-service that refused everything.
  it("still assigns somebody the rule accepts", async () => {
    canBeAssignedMock.mockResolvedValue(true);

    const result = await updateTask(db, "p1", "t1", { assignee: "kuba" }, "actor");

    expect(result.ok).toBe(true);
    expect(findOneAndUpdate).toHaveBeenCalled();
  });

  it("asks about the board the task is on", async () => {
    await updateTask(db, "p1", "t1", { assignee: "kuba" }, "actor");

    expect(canBeAssignedMock).toHaveBeenCalledWith(db, "u2", "p1");
  });

  /**
   * Taking work away from somebody who cannot reach the board is the repair, not the mistake — and
   * refusing it would leave such a task permanently stuck with them on it.
   */
  it("never refuses an unassignment", async () => {
    canBeAssignedMock.mockResolvedValue(false);

    const result = await updateTask(db, "p1", "t1", { assignee: null }, "actor");

    expect(result.ok).toBe(true);
  });

  /**
   * Only a MOVE is judged. A REST or MCP client that GETs a task, edits one field and PUTs the
   * whole object back sends the assignee too — so judging every incoming value would make a task
   * assigned before that person lost access refuse every unrelated edit made to it since.
   */
  it("lets the stored assignee be echoed back even once they have lost access", async () => {
    canBeAssignedMock.mockResolvedValue(false);
    userFindOne.mockResolvedValue({ _id: "u1", username: "owner" });

    const result = await updateTask(db, "p1", "t1", { assignee: "owner", title: "renamed" }, "actor");

    expect(result.ok).toBe(true);
    expect(canBeAssignedMock).not.toHaveBeenCalled();
  });

  it("lets the stored assignee be echoed back even once they are deactivated, and writes no assignee", async () => {
    canBeAssignedMock.mockResolvedValue(false);
    userFindOne.mockResolvedValue({ _id: "u1", username: "owner", deactivatedAt: new Date() });

    const result = await updateTask(db, "p1", "t1", { assignee: "owner", title: "renamed" }, "actor");

    expect(result.ok).toBe(true);
    expect(canBeAssignedMock).not.toHaveBeenCalled();
    expect(JSON.stringify(findOneAndUpdate.mock.calls[0][1])).toContain("renamed");
    expect(JSON.stringify(findOneAndUpdate.mock.calls[0][1])).not.toContain('"assignee"');
  });

  it("never calls an active person deactivated, whatever they hold on this board", async () => {
    canBeAssignedMock.mockResolvedValue(false);
    taskExists.mockResolvedValueOnce({ _id: "t9" });

    const result = await updateTask(db, "p1", "t1", { assignee: "kuba" }, "actor");

    expect(result).toMatchObject({ ok: false, status: 400, error: noAccessToAssign("kuba") });
    taskExists.mockReset();
  });

  describe("and the same answer on the way in", () => {
    beforeEach(() => {
      taskCreate.mockClear();
      projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
      projectFindOneAndUpdate.mockResolvedValue({
        _id: "p1",
        taskCounter: 1,
        key: "BP",
        ...customBoard,
      });
      taskCreate.mockResolvedValue({ _id: "new" });
      taskFindById.mockReturnValue({ populate: () => ({ lean: async () => ({ _id: "new" }) }) });
      userFindOne.mockReturnValue({ _id: "u2", username: "kuba" });
    });

    it("refuses to create a task already assigned to somebody without access", async () => {
      canBeAssignedMock.mockResolvedValue(false);

      const result = await createTask(db, "p1", "actor", { title: "x", assignee: "kuba" });

      expect(result.ok).toBe(false);
      expect(result).toMatchObject({ status: 400 });
      expect(taskCreate).not.toHaveBeenCalled();
    });

    it("says why when a task on this board already names a deactivated account", async () => {
      canBeAssignedMock.mockResolvedValue(false);
      userFindOne.mockReturnValue({ _id: "u2", username: "kuba", deactivatedAt: new Date() });
      taskExists.mockResolvedValueOnce({ _id: "t9" });

      const result = await createTask(db, "p1", "actor", { title: "x", assignee: "kuba" });

      expect(result).toMatchObject({ ok: false, status: 400, error: "kuba is deactivated" });
      expect(taskCreate).not.toHaveBeenCalled();
    });

    // BP-513, and the same words updateTask uses
    it("answers a stranger, a barred account and a deactivated one identically", async () => {
      canBeAssignedMock.mockResolvedValue(false);
      const barred = await createTask(db, "p1", "actor", { title: "x", assignee: "kuba" });

      userFindOne.mockReturnValue(null);
      const stranger = await createTask(db, "p1", "actor", { title: "x", assignee: "KuBa " });

      userFindOne.mockReturnValue({ _id: "u2", username: "kuba", deactivatedAt: new Date() });
      const deactivated = await createTask(db, "p1", "actor", { title: "x", assignee: "kuba" });

      expect(barred).toEqual({ ok: false, status: 400, error: noAccessToAssign("kuba") });
      expect(stranger).toEqual(barred);
      expect(deactivated).toEqual(barred);
      expect(taskCreate).not.toHaveBeenCalled();
    });

    it("creates it for somebody the rule accepts", async () => {
      canBeAssignedMock.mockResolvedValue(true);

      const result = await createTask(db, "p1", "actor", { title: "x", assignee: "kuba" });

      expect(result.ok).toBe(true);
      expect(taskCreate.mock.calls[0][0].assignee).toBe("u2");
    });

    it("asks nothing when the new task starts unassigned", async () => {
      await createTask(db, "p1", "actor", { title: "x" });

      expect(canBeAssignedMock).not.toHaveBeenCalled();
    });
  });
});

/**
 * BP-511. The read side refuses a username nobody holds (BP-502); both writers did the opposite,
 * and one of them destroyed data — an unknown name resolved to `null`, so `updateTask` cleared
 * whoever held the task and answered 200, and `createTask` answered 201 with the task unassigned.
 */
describe("an assignee username nobody holds", () => {
  const board = { categories: [{ name: "bug" }], ...customBoard };

  beforeEach(() => {
    vi.clearAllMocks();
    canBeAssignedMock.mockResolvedValue(true);
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board) });
    const task = {
      _id: "t1",
      taskNumber: 1,
      status: "doing",
      title: "x",
      assignee: { _id: "u1", username: "owner", fullName: "Owner" },
      assignedBy: "u9",
    };
    findOne.mockReturnValue({
      lean: () => Promise.resolve(task),
      populate: () => ({ lean: () => Promise.resolve(task) }),
    });
    findOneAndUpdate.mockReturnValue({
      populate: () => Promise.resolve({ _id: "t1", taskNumber: 1, title: "x", execution: {} }),
    });
    projectFindOneAndUpdate.mockResolvedValue({ _id: "p1", taskCounter: 12, key: "BP", ...board });
    taskCreate.mockResolvedValue({ _id: "new" });
    taskFindById.mockReturnValue({ populate: () => ({ lean: async () => ({ _id: "new" }) }) });
    // Nobody holds it. The one fixture the whole block turns on.
    userFindOne.mockResolvedValue(null);
  });

  const held = (username: string) => userFindOne.mockResolvedValue({ _id: "u2", username });

  it("is refused by updateTask, naming the name that resolved to nobody", async () => {
    const result = await updateTask(db, "p1", "t1", { assignee: "rafa" }, "actor");

    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(result).toMatchObject({ error: expect.stringContaining("rafa") });
  });

  // The data destruction, which is the whole ticket: the refusal is worth nothing if the write
  // still goes out with `assignee: null` in it.
  it("leaves the assignee the task already had, rather than clearing it", async () => {
    await updateTask(db, "p1", "t1", { assignee: "rafa" }, "actor");

    expect(findOneAndUpdate, "an unknown username still reached the write").not.toHaveBeenCalled();
  });

  // BP-513. The name is the only thing that differs, so the writer cannot say whether "@kuba" exists
  it("answers a stranger, a barred account and a deactivated one identically", async () => {
    canBeAssignedMock.mockResolvedValue(false);
    userFindOne.mockResolvedValue(null);
    const stranger = await updateTask(db, "p1", "t1", { assignee: "KuBa" }, "actor");

    held("kuba");
    const barred = await updateTask(db, "p1", "t1", { assignee: "kuba " }, "actor");

    userFindOne.mockResolvedValue({ _id: "u2", username: "kuba", deactivatedAt: new Date() });
    const deactivated = await updateTask(db, "p1", "t1", { assignee: "kuba" }, "actor");

    expect(stranger).toEqual({ ok: false, status: 400, error: noAccessToAssign("kuba") });
    expect(barred).toEqual(stranger);
    expect(deactivated).toEqual(stranger);
  });

  // The control. Every assertion above would hold for a writer that refused every assignment.
  it("still assigns a username somebody holds", async () => {
    held("kuba");

    const result = await updateTask(db, "p1", "t1", { assignee: "kuba" }, "actor");

    expect(result.ok).toBe(true);
    expect(setStage(findOneAndUpdate.mock.calls[0][1]).assignee).toBe("u2");
  });

  // Unassigning is not an assignment to nobody-in-particular: null names no account, so there is
  // nothing to resolve and nothing to refuse.
  it("still unassigns on an explicit null", async () => {
    const result = await updateTask(db, "p1", "t1", { assignee: null }, "actor");

    expect(result.ok).toBe(true);
    expect(setStage(findOneAndUpdate.mock.calls[0][1]).assignee).toBeNull();
  });

  /**
   * "" is what a cleared picker sends, and the assignee is an ObjectId ref, so it cannot hold one
   * — it reached the cast and left the route a 500. Normalised to null the way `sprint` and
   * `agent` already are, so "unassign" has one meaning rather than three.
   */
  it("reads an empty string as unassigning, not as a username to look up", async () => {
    const result = await updateTask(db, "p1", "t1", { assignee: "" }, "actor");

    expect(result.ok).toBe(true);
    expect(setStage(findOneAndUpdate.mock.calls[0][1]).assignee).toBeNull();
    expect(userFindOne, "an empty string was looked up as a username").not.toHaveBeenCalled();
  });

  it("is refused by createTask too, before a task number is spent on it", async () => {
    const result = await createTask(db, "p1", "actor", { title: "Ordinary title", assignee: "rafa" });

    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(result).toMatchObject({ error: expect.stringContaining("rafa") });
    expect(taskCreate, "the task was created unassigned").not.toHaveBeenCalled();
    expect(projectFindOneAndUpdate, "a refused create still spent a task number").not.toHaveBeenCalled();
  });

  it("still creates one for a username somebody holds", async () => {
    held("kuba");

    const result = await createTask(db, "p1", "actor", { title: "Ordinary title", assignee: "kuba" });

    expect(result.ok).toBe(true);
    expect(taskCreate.mock.calls[0][0].assignee).toBe("u2");
  });

  /**
   * The lookup normalises, and after this change that is a refusal path rather than a silent
   * no-op: without it `@OWNER` is a 400 naming an account that plainly exists. The schema normalises
   * a query too (`username` is `lowercase`+`trim`), so the property survives either way and the
   * e2e cannot tell them apart — what this pins is that the writer does not lean on that.
   */
  it("looks the name up normalised, so case and stray spaces are not a refusal", async () => {
    held("kuba");

    const result = await updateTask(db, "p1", "t1", { assignee: "  KUBA " }, "actor");

    expect(result.ok).toBe(true);
    expect(userFindOne).toHaveBeenCalledWith({ username: "kuba", organisation: DEFAULT_ORGANISATION_ID });
  });

  // The message reaches a model as a tool result, so it is not a place to echo an unbounded
  // parameter back
  it("does not echo an unbounded username back into the refusal", async () => {
    const result = await updateTask(db, "p1", "t1", { assignee: "x".repeat(5000) }, "actor");

    expect(result.ok).toBe(false);
    expect((result as { error: string }).error.length).toBeLessThan(500);
  });

  /**
   * The two writers disagreed about everything that was not a plain username. `createTask` coerced
   * with `String()`, so a populated assignee — the shape a GET answers with, and what a client that
   * PUTs the whole object back sends — became `@[object Object]`; `updateTask` let the same value
   * past a `typeof` check and into the cast, where it left the route a **500**.
   */
  describe.each([
    ["an object, which is what a populated assignee is", { _id: "u2", username: "kuba" }],
    ["a number", 7],
    ["an array", ["kuba"]],
  ])("an assignee given as %s", (_label, value) => {
    // Resolvable on purpose: a writer that coerced the value would find this account and answer
    // 200, so the refusal below can only come from the type. Against the block's default fixture —
    // nobody holds anything — a coercing writer refuses too, for the wrong reason, and the test
    // could not tell the two apart.
    it("is refused by updateTask, rather than reaching the cast", async () => {
      held("kuba");

      const result = await updateTask(db, "p1", "t1", { assignee: value }, "actor");

      expect(result).toMatchObject({ ok: false, status: 400 });
      expect(findOneAndUpdate).not.toHaveBeenCalled();
    });

    it("is refused by createTask in the same words, before a task number is spent", async () => {
      held("kuba");

      const result = await createTask(db, "p1", "actor", { title: "Ordinary title", assignee: value });

      expect(result).toMatchObject({ ok: false, status: 400 });
      expect(projectFindOneAndUpdate).not.toHaveBeenCalled();
    });
  });
});

describe("createTask stamps who assigned it", () => {
  beforeEach(() => {
    taskCreate.mockClear();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    projectFindOneAndUpdate.mockResolvedValue({
      _id: "p1",
      taskCounter: 1,
      key: "BP",
      ...customBoard,
    });
    taskCreate.mockResolvedValue({ _id: "new" });
    taskFindById.mockReturnValue({ populate: () => ({ lean: async () => ({ _id: "new" }) }) });
    userFindOne.mockReturnValue({ _id: "u2", username: "kuba" });
  });

  it("stamps the actor when a new task is created already assigned", async () => {
    await createTask(db, "p1", "actor", { title: "x", assignee: "kuba" });

    expect(taskCreate.mock.calls[0][0].assignedBy).toBe("actor");
  });

  it("leaves it null when a new task starts unassigned", async () => {
    await createTask(db, "p1", "actor", { title: "x" });

    expect(taskCreate.mock.calls[0][0].assignedBy).toBeNull();
  });
});

/**
 * A machine takes its owner's work and nothing else. Before BP-358 the filter keyed on one
 * nominated user per project, so every approved machine raced for that person's tasks and a
 * colleague's work could land on your Mac.
 *
 * The approval path for work somebody else assigned you is a separate change, so until it exists
 * the filter also requires that the owner did the assigning — failing closed rather than running
 * another person's choice unattended.
 */
describe("a machine claims its owner's work", () => {
  const OWNER = "6a732075133f935b19154cd2";

  // Not inherited from any describe above: this block sets its own board so it means the same
  // thing regardless of which test happened to run immediately before it.
  beforeEach(() => {
    findOneAndUpdate.mockReset();
    projectFindOne.mockReset();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(claimableBoard) });
  });

  async function claimFilterFor(ownerId: string | null) {
    findOneAndUpdate.mockClear();
    await claimNextTask(db, "p1", "w1", "r1", ownerId);
    return findOneAndUpdate.mock.calls[0]?.[0];
  }

  it("leaves a task an agent session holds, until the session has been silent for two hours (BP-1246)", async () => {
    const matches = sift(await claimFilterFor(OWNER));
    const own = (renewedAt: Date) => task({ assignee: OWNER, assignedBy: OWNER, hold: { renewedAt } });

    expect(matches(own(new Date()))).toBe(false);
    expect(matches(own(new Date(Date.now() - 90 * 60 * 1000)))).toBe(false);
    expect(matches(own(new Date(Date.now() - 121 * 60 * 1000)))).toBe(true);
  });

  it("asks only for tasks its owner assigned to themselves, on an instance with no PM", async () => {
    const matches = sift(await claimFilterFor(OWNER));

    expect((await claimFilterFor(OWNER)).assignee).toBe(OWNER);
    expect(matches(task({ assignee: OWNER, assignedBy: OWNER }))).toBe(true);
    expect(matches(task({ assignee: OWNER, assignedBy: "6a732075133f935b19154cf1" }))).toBe(false);
  });

  /**
   * BP-419. The PM is a first-party actor, and its assignment is a real hand-over — before this,
   * every task it assigned failed this filter for ever, silently, because a non-match and an empty
   * queue are the same answer.
   *
   * Judged by running the filter over documents rather than by reading the clause: what matters is
   * which tasks MongoDB would return, and `$in` containing an id proves nothing on its own about
   * the assignee it is paired with.
   */
  describe("and the PM's assignment is one of them", () => {
    const PM = "6a732075133f935b19154cf0";
    const THIRD = "6a732075133f935b19154cf1";

    beforeEach(() => {
      pmUserIdMock.mockResolvedValue(PM);
    });

    it("takes a task the PM assigned to its owner, on the owner's own instruction", async () => {
      const matches = sift(await claimFilterFor(OWNER));

      expect(matches(task({ assignee: OWNER, assignedBy: PM, pmAssignedFor: OWNER }))).toBe(true);
    });

    /**
     * The escalation this pairing exists to stop. The PM chat is reachable by every project member
     * (`check(user, projectId, "pm.chat")`), and `assign_task` does not require the assignee to be
     * the person asking — so without `pmAssignedFor` a member could write a task, put a global
     * agent on it, ask the PM to assign it to a colleague, and have their own text run on that
     * colleague's machine with that colleague's credentials. The old filter refused every PM
     * assignment, so this path did not exist before BP-419 and must not be opened by it.
     */
    it("refuses a task the PM assigned on somebody else's instruction", async () => {
      const matches = sift(await claimFilterFor(OWNER));

      expect(matches(task({ assignee: OWNER, assignedBy: PM, pmAssignedFor: THIRD }))).toBe(false);
    });

    // An unattended turn — a board review, a needs-human-review trigger — records nobody
    it("refuses a task the PM assigned with nobody driving the turn", async () => {
      const matches = sift(await claimFilterFor(OWNER));

      expect(matches(task({ assignee: OWNER, assignedBy: PM, pmAssignedFor: null }))).toBe(false);
    });

    it("still takes a task the owner assigned to themselves, with no PM record at all", async () => {
      const matches = sift(await claimFilterFor(OWNER));

      expect(matches(task({ assignee: OWNER, assignedBy: OWNER }))).toBe(true);
    });

    // The control, and the whole reason this is narrow rather than "the consent model was dropped":
    // a PERSON assigning you work is still a proposal, and nothing runs it unattended.
    it("refuses a task another person assigned to its owner", async () => {
      const matches = sift(await claimFilterFor(OWNER));

      expect(matches(task({ assignee: OWNER, assignedBy: THIRD }))).toBe(false);
    });

    // The PM widening who may hand work over must not widen whose machine receives it
    it("refuses a task the PM assigned to somebody else", async () => {
      const matches = sift(await claimFilterFor(OWNER));

      expect(matches(task({ assignee: THIRD, assignedBy: PM }))).toBe(false);
    });
  });

  // The alternative that used to sit beside it. A task assigned to the worker's own `worker-<id>`
  // account matched with no assignedBy check at all, so anyone able to reach the API could hand a
  // machine unattended work by naming its account — the shape of BP-345.
  it("offers no alternative that skips the assigner check", async () => {
    const filter = await claimFilterFor(OWNER);

    expect(filter.$or).toEqual([
      { "execution.attempts": { $exists: false } },
      { "execution.attempts": { $lt: 3 } },
    ]);
  });

  /**
   * Judged by running the filter over an unassigned document rather than by reading the field:
   * `expect(filter.assignee).not.toBeNull()` passed for the wrong reason — deleting the clause it
   * names leaves the field `undefined`, and `undefined !== null`, so it could not fail.
   */
  it("never asks for an unassigned task, which belongs to nobody", async () => {
    const filter = await claimFilterFor(OWNER);

    // Built for THIS block's owner rather than reusing the module fixture's, so the pair differs
    // only in the hand-over
    const handed = task({ assignee: OWNER, assignedBy: OWNER });
    expect(sift(filter)(handed)).toBe(true);
    expect(sift(filter)({ ...handed, assignee: null, assignedBy: null })).toBe(false);
  });

  it("asks for a task that names an agent, because that is the hand-over", async () => {
    const filter = await claimFilterFor(OWNER);

    expect(filter.agent).toEqual({ $ne: null });
  });

  it("claims nothing at all for a machine with no owner", async () => {
    expect(await claimNextTask(db, "p1", "w1", "r1", null)).toBeNull();
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });
});

/**
 * BP-345 held the agent picker to instance admins because choosing an agent could arm a machine
 * belonging to somebody else. BP-358 took that bar down, and the whole of the argument for taking
 * it down is that this filter now holds the boundary instead — so it is asserted here, against the
 * filter, rather than against a permission check that no longer exists.
 *
 * Run through sift rather than read off the filter: `expect(filter.assignedBy).toBe(ME)` passes for
 * the wrong reason once the clause is gone, because `undefined` is not `SOMEBODY_ELSE` either.
 * Each case asserts BOTH polarities, so a filter that matched nothing at all would fail too.
 */
describe("what a member can and cannot arm by choosing an agent", () => {
  // The member doing the choosing, who also owns a machine on this project
  const ME = "6a732075133f935b19154cd2";
  const SOMEBODY_ELSE = "6a732075133f935b19154cd3";

  beforeEach(() => {
    findOneAndUpdate.mockReset();
    projectFindOne.mockReset();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(claimableBoard) });
    find.mockReset();
    find.mockReturnValue({ lean: () => Promise.resolve([]) });
  });

  async function whatMyMachineAsksFor() {
    await claimNextTask(db, "p1", "w1", "r1", ME);
    return findOneAndUpdate.mock.calls[0][0];
  }

  // Every document below already carries an agent, because that is the gesture under test: the
  // member has picked one. What decides is the hand-over, and nothing else.
  it("cannot arm my machine with a task assigned to somebody else", async () => {
    const filter = await whatMyMachineAsksFor();

    expect(matches(filter, task({ assignee: SOMEBODY_ELSE, assignedBy: SOMEBODY_ELSE }))).toBe(false);
    // Nor by being the one who put it in their hands
    expect(matches(filter, task({ assignee: SOMEBODY_ELSE, assignedBy: ME }))).toBe(false);
    expect(matches(filter, task({ assignee: ME, assignedBy: ME }))).toBe(true);
  });

  // The other half, and the reason `assignedBy` exists at all: being handed work is a proposal, and
  // accepting one is a gesture the product does not have yet
  it("cannot arm my machine with a task somebody else assigned to me", async () => {
    const filter = await whatMyMachineAsksFor();

    expect(matches(filter, task({ assignee: ME, assignedBy: SOMEBODY_ELSE }))).toBe(false);
    expect(matches(filter, task({ assignee: ME, assignedBy: ME }))).toBe(true);
  });

  // The forgery the two above would be worth nothing against. `assignedBy` is kept off updateTask's
  // whitelist, so a body naming it is dropped — pinned in full by "ignores an assignedBy the caller
  // supplied", and named here because it is the other leg this decision stands on.
  it("has no writer that lets a caller name the assigner", async () => {
    findOneAndUpdate.mockReset();
    findOneAndUpdate.mockReturnValue({
      populate: () => Promise.resolve({ _id: "t1", taskNumber: 1, title: "x", execution: {} }),
    });
    const stored = { _id: "t1", taskNumber: 1, status: "ready", title: "x", assignee: { _id: ME } };
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored),
      populate: () => ({ lean: () => Promise.resolve(stored) }),
    });

    await updateTask(db, "p1", "t1", { title: "x", assignedBy: ME }, SOMEBODY_ELSE);

    expect(setStage(findOneAndUpdate.mock.calls[0][1])).not.toHaveProperty("assignedBy");
  });
});

/**
 * The sentence the whole lowering rests on: choosing an agent can set work running only on the
 * chooser's own machine — or, on somebody else's, only an agent the project itself sanctioned.
 *
 * Neither half of the system proves that alone. `updateTask` decides what may be written; the claim
 * filter decides whose machine ever reads it. So each shape below is written through the real
 * writer and the result is then offered to the real filter of a machine belonging to each person in
 * turn. The document handed to the filter is the stored one with the writer's OWN `$set` over it —
 * nothing here asserts an assignee this code did not produce.
 */
describe("whose machine choosing an agent can reach", () => {
  // Parseable ObjectIds, because the claim filter casts the owner before writing it
  const ME = "6a732075133f935b19154cd2";
  const MATE = "6a732075133f935b19154cd3";
  const AGENT_ID = "69a52e3b399b27d3cbb2c5a5";
  const COMPOSED = { implementation: [{ key: "write-the-change" }] };

  beforeEach(() => {
    projectFindOne.mockReset();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(claimableBoard) });
    find.mockReset();
    find.mockReturnValue({ lean: () => Promise.resolve([]) });
    findOne.mockReset();
    findOneAndUpdate.mockReset();
  });

  /** What a machine belonging to this person actually asks the database for */
  async function machineOf(owner: string) {
    findOneAndUpdate.mockReset();
    await claimNextTask(db, "p1", "w1", "r1", owner);
    return findOneAndUpdate.mock.calls[0][0];
  }

  interface Shape {
    agent: Record<string, unknown>;
    assignee: string | null;
    /** Who did the assigning; the same person unless a shape is about being handed work */
    assigner?: string | null;
    actor: string;
  }

  async function choose({ agent, assignee, assigner = assignee, actor }: Shape) {
    agentInTheCatalog({ _id: AGENT_ID, name: "An agent", composition: COMPOSED, ...agent });
    const stored = {
      _id: "t1",
      taskNumber: 1,
      status: "ready",
      title: "x",
      agent: null,
      assignee: assignee ? { _id: assignee, username: "whoever" } : null,
      assignedBy: assigner,
    };
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored),
      populate: () => ({ lean: () => Promise.resolve(stored) }),
    });
    findOneAndUpdate.mockReset();
    findOneAndUpdate.mockReturnValue({
      populate: () => Promise.resolve({ _id: "t1", taskNumber: 1, title: "x", execution: {} }),
    });

    const result = await updateTask(db, "p1", "t1", { agent: AGENT_ID }, actor);

    const written = findOneAndUpdate.mock.calls.length
      ? setStage(findOneAndUpdate.mock.calls[0][1])
      : {};
    const document = {
      organisation: DEFAULT_ORGANISATION_ID,
      project: "p1",
      status: "ready",
      assignee,
      assignedBy: assigner,
      agent: null,
      blockedBy: [],
      execution: { attempts: 0 },
      ...written,
    };
    return { result, document };
  }

  it("my own task, my own personal agent: runs, and on my machine alone", async () => {
    const { result, document } = await choose({
      agent: { scope: "user", owner: ME },
      assignee: ME,
      actor: ME,
    });

    expect(result.ok).toBe(true);
    expect(document.agent).toBe(AGENT_ID);
    expect(matches(await machineOf(ME), document)).toBe(true);
    expect(matches(await machineOf(MATE), document)).toBe(false);
  });

  it("my own task, one of the project's agents: the same", async () => {
    const { result, document } = await choose({
      agent: { scope: "project", project: "p1" },
      assignee: ME,
      actor: ME,
    });

    expect(result.ok).toBe(true);
    expect(matches(await machineOf(ME), document)).toBe(true);
    expect(matches(await machineOf(MATE), document)).toBe(false);
  });

  // The shape this change exists for. Refused at the writer, so there is no document for any
  // machine to read — asserted at both ends, because a refusal that still wrote would be worse
  // than one that never fired.
  it("a colleague's self-assigned task, my personal agent: refused, and nothing is stored", async () => {
    const { result, document } = await choose({
      agent: { scope: "user", owner: ME },
      assignee: MATE,
      actor: ME,
    });

    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(document.agent).toBeNull();
    expect(matches(await machineOf(MATE), document)).toBe(false);
    expect(matches(await machineOf(ME), document)).toBe(false);
  });

  /**
   * Allowed, and it really does run on the colleague's machine — which is the residue owner's own
   * decision text describes and accepts. What bounds it is that a project agent takes project-admin
   * to author (`POST /api/agents`), so the composition reaching that machine is the board's own.
   */
  it("a colleague's self-assigned task, one of the project's agents: runs, on their machine", async () => {
    const { result, document } = await choose({
      agent: { scope: "project", project: "p1" },
      assignee: MATE,
      actor: ME,
    });

    expect(result.ok).toBe(true);
    expect(matches(await machineOf(MATE), document)).toBe(true);
    expect(matches(await machineOf(ME), document)).toBe(false);
  });

  // Being handed work is a proposal. The write is fine — it is my task and my agent — and no
  // machine takes it, because nobody assigned it to themselves.
  it("a task somebody else assigned to me: written, and no machine takes it", async () => {
    const { result, document } = await choose({
      agent: { scope: "user", owner: ME },
      assignee: ME,
      assigner: MATE,
      actor: ME,
    });

    expect(result.ok).toBe(true);
    expect(document.agent).toBe(AGENT_ID);
    expect(matches(await machineOf(ME), document)).toBe(false);
    expect(matches(await machineOf(MATE), document)).toBe(false);
  });
});

/**
 * BP-358 final round. `agentUsableOnProject` runs on the writer of `agent`, so a write naming only
 * `assignee` never asks — and the agent rode the hand-over it was chosen for into somebody else's
 * hands. The claim's other half hid it for one gesture (the write stamps the OLD holder as the
 * assigner) and stopped hiding it on the next: the new assignee unassigns and re-assigns to
 * themselves, restoring `assignee === assignedBy`, and their machine runs a composition nobody
 * vetted. Reproduced end to end in e2e/claim-ownership.spec.ts.
 *
 * "An agent is the hand-over" is the design's own sentence, so handing the task to a different
 * person is a NEW hand-over and the old agent has no standing on it.
 *
 * Three ids throughout, varied one at a time. With the actor, the incoming assignee and the
 * agent's owner collapsed into one string, "the new assignee owns it" and "the actor owns it" are
 * the same assertion — and the clause reading the wrong one of the two would pass every case.
 */
describe("what a change of hands does to the agent already on the task", () => {
  const THIRD = "6a732075133f935b19154ce1";
  const HOLDER = "6a732075133f935b19154ce2";
  const INCOMING = "6a732075133f935b19154ce3";
  const AGENT_ID = "69a52e3b399b27d3cbb2c5a5";
  const PICKED = "69a52e3b399b27d3cbb2c5b8";
  const COMPOSED = { implementation: [{ key: "write-the-change" }] };

  beforeEach(() => {
    projectFindOne.mockReset();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(claimableBoard) });
    find.mockReset();
    find.mockReturnValue({ lean: () => Promise.resolve([]) });
    findOne.mockReset();
    findOneAndUpdate.mockReset();
    findOneAndUpdate.mockReturnValue({
      populate: () =>
        Promise.resolve({ _id: "t1", taskNumber: 1, title: "x", agent: null, execution: {} }),
    });
    agentFindOne.mockReset();
  });

  /**
   * Answers per id, honouring the projection the way MongoDB does. The shared fixture answers with
   * ONE agent whatever is asked for, which cannot tell the agent a write NAMES from the one the
   * task already carries — and that is the only difference the clause below turns on.
   */
  function catalogOf(docs: Record<string, Record<string, unknown>>) {
    agentFindOne.mockImplementation(({ _id: id }: { _id: unknown }, projection?: unknown) => {
      const doc = docs[String(id)];
      if (!doc) return { lean: () => Promise.resolve(null) };
      const named = String(projection ?? "").split(/\s+/).filter(Boolean);
      const visible = named.length
        ? Object.fromEntries(Object.entries(doc).filter(([k]) => k === "_id" || named.includes(k)))
        : doc;
      return { lean: () => Promise.resolve(visible) };
    });
  }

  /** What a machine belonging to this person actually asks the database for */
  async function machineOf(owner: string) {
    findOneAndUpdate.mockReset();
    await claimNextTask(db, "p1", "w1", "r1", owner);
    return findOneAndUpdate.mock.calls[0][0];
  }

  interface Held {
    /** The agent the task is ALREADY carrying, as the catalog answers for it */
    agent: Record<string, unknown> | null;
    /** Who holds the task before this write */
    holder?: string | null;
    /** A task stored before BP-358: the assignedBy KEY is absent, not null */
    legacy?: boolean;
    execution?: Record<string, unknown>;
  }

  function taskHolding({ agent, holder = HOLDER, legacy = false, execution = {} }: Held) {
    if (agent) {
      agentInTheCatalog({ _id: AGENT_ID, name: "An agent", composition: COMPOSED, ...agent });
    } else {
      agentInTheCatalog(null);
    }
    const stored = {
      _id: "t1",
      taskNumber: 1,
      status: "ready",
      title: "x",
      agent: agent ? AGENT_ID : null,
      assignee: holder ? { _id: holder, username: "whoever" } : null,
      ...(legacy ? {} : { assignedBy: holder }),
      execution,
    };
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored),
      populate: () => ({ lean: () => Promise.resolve(stored) }),
    });
  }

  // The answer a write that left the agent alone comes back with, populated as the real one is
  function keepsItsAgent() {
    findOneAndUpdate.mockReturnValue({
      populate: () =>
        Promise.resolve({ _id: "t1", taskNumber: 1, title: "x", agent: { _id: AGENT_ID, name: "An agent" }, execution: {} }),
    });
  }

  /** The write, and the document it leaves — stored, with its own $set over it */
  async function write(
    body: Record<string, unknown>,
    actor: string,
    resolves?: string | null,
    force = false
  ) {
    if (resolves !== undefined) {
      userFindOne.mockResolvedValue(resolves ? { _id: resolves, username: "whoever" } : null);
    }
    findOneAndUpdate.mockClear();
    const result = await updateTask(db, "p1", "t1", body, actor, force);
    const written = findOneAndUpdate.mock.calls.length
      ? setStage(findOneAndUpdate.mock.calls[0][1])
      : {};
    return {
      result,
      written,
      document: {
        organisation: DEFAULT_ORGANISATION_ID,
        project: "p1",
        status: "ready",
        assignee: HOLDER,
        assignedBy: HOLDER,
        agent: AGENT_ID,
        blockedBy: [],
        execution: { attempts: 0 },
        ...written,
      },
    };
  }

  // The headline. The agent is the holder's own composition; the task stops being theirs, so it
  // stops being a task that composition may run on — asserted at the machine too, because a
  // cleared field is only interesting if it is what keeps the run off somebody's computer.
  it("drops a personal agent when the task goes to somebody else", async () => {
    taskHolding({ agent: { scope: "user", owner: HOLDER } });

    const { result, written, document } = await write({ assignee: "incoming" }, HOLDER, INCOMING);

    expect(result.ok).toBe(true);
    expect(written.agent).toBeNull();
    expect(matches(await machineOf(INCOMING), document)).toBe(false);
  });

  /**
   * The three-id case, and the only one that separates "the new assignee owns it" from "the actor
   * owns it": the agent belongs to the person the task is going TO, and the person writing is
   * neither of them. An agent the incoming assignee could have chosen survives the move.
   */
  it("keeps a personal agent that belongs to the person receiving the task", async () => {
    taskHolding({ agent: { scope: "user", owner: INCOMING } });

    const { result, written } = await write({ assignee: "incoming" }, THIRD, INCOMING);

    expect(result.ok).toBe(true);
    expect(written).not.toHaveProperty("agent");
  });

  // …and it is still a hand-over their machine acts on, once they are the one who took it on. The
  // case above deliberately has a third party doing the assigning, which no machine acts on at
  // all — so on its own it could not tell "the agent survived" from "the agent stopped mattering".
  it("and that person's machine takes the task once they have taken it on themselves", async () => {
    taskHolding({ agent: { scope: "user", owner: INCOMING } });

    const { written, document } = await write({ assignee: "incoming" }, INCOMING, INCOMING);

    expect(written).not.toHaveProperty("agent");
    expect(document.agent).toBe(AGENT_ID);
    expect(matches(await machineOf(INCOMING), document)).toBe(true);
    expect(matches(await machineOf(HOLDER), document)).toBe(false);
  });

  // Sanctioned by the project rather than composed by a person: `POST /api/agents` refuses a
  // project agent to anyone but a project admin, so the incoming assignee could have chosen it and
  // clearing it would be a gratuitous loss on every ordinary reassignment.
  it("keeps a project agent, which the project sanctioned rather than any one person", async () => {
    taskHolding({ agent: { scope: "project", project: "p1" } });

    const { written } = await write({ assignee: "incoming" }, HOLDER, INCOMING);

    expect(written).not.toHaveProperty("agent");
  });

  it("keeps a global agent, which is shipped", async () => {
    taskHolding({ agent: { scope: "global" } });

    const { written } = await write({ assignee: "incoming" }, HOLDER, INCOMING);

    expect(written).not.toHaveProperty("agent");
  });

  // Nobody is not "assigned to you" either, and this is what a released task looks like: whoever
  // picks it up next would otherwise be the one running that composition
  it("drops a personal agent when the task is unassigned altogether", async () => {
    taskHolding({ agent: { scope: "user", owner: HOLDER } });

    const { written } = await write({ assignee: null }, HOLDER);

    expect(written.agent).toBeNull();
  });

  /**
   * The detail view's auto-save sends every edited field in one PUT, so this body is what picking
   * an agent and handing the task over in the same visit produces. That agent was judged against
   * the assignee this write LEAVES, one clause up — re-clearing it here would undo a choice that
   * was just made validly.
   */
  it("leaves an agent chosen in the same write alone", async () => {
    taskHolding({ agent: { scope: "user", owner: INCOMING } });

    const { result, written } = await write(
      { assignee: "incoming", agent: AGENT_ID },
      INCOMING,
      INCOMING
    );

    expect(result.ok).toBe(true);
    expect(written).not.toHaveProperty("agent");
  });

  /**
   * The same rule where the two agents are different documents, which is the only shape that can
   * tell "the agent this write names" from "the agent it is replacing": handing the task over and
   * picking one of the project's agents in the same PUT. Judging the STORED agent here overwrites
   * the freshly chosen one with null — the clause would undo the choice it was meant to protect.
   */
  it("does not clear the agent this write chose because of the one it replaces", async () => {
    taskHolding({ agent: { scope: "user", owner: HOLDER } });
    catalogOf({
      [AGENT_ID]: { _id: AGENT_ID, scope: "user", owner: HOLDER, name: "Mine", composition: COMPOSED },
      [PICKED]: { _id: PICKED, scope: "project", project: "p1", name: "The board's", composition: COMPOSED },
    });

    const { result, written } = await write({ assignee: "incoming", agent: PICKED }, HOLDER, INCOMING);

    expect(result.ok).toBe(true);
    expect(written.agent).toBe(PICKED);
  });

  /**
   * Keyed on the assignee MOVING, not on the pairing being wrong. A task already carrying an
   * invalid pairing — every one the reproduction left behind — must not have a field silently
   * dropped by an edit that had nothing to do with it, which is the shape of bug the round before
   * this one exists to stop. It also keeps an ordinary edit from paying for the lookup.
   */
  it("leaves the agent alone on an edit that does not move the assignee", async () => {
    taskHolding({ agent: { scope: "user", owner: THIRD } });
    keepsItsAgent();

    const { written } = await write({ title: "renamed" }, HOLDER);

    expect(written).not.toHaveProperty("agent");
    expect(agentFindOne).not.toHaveBeenCalled();
  });

  // The documented repair for a legacy task — assign it to yourself again — must not cost the
  // person their agent. Resending the assignee already stored is not a change of hands.
  it("leaves it alone when the body re-sends the assignee the task already has", async () => {
    taskHolding({ agent: { scope: "user", owner: HOLDER } });
    keepsItsAgent();

    const { written } = await write({ assignee: "whoever" }, HOLDER, HOLDER);

    expect(written).not.toHaveProperty("agent");
    expect(agentFindOne).not.toHaveBeenCalled();
  });

  /**
   * A forced status change that takes a task off a live run blanks the assignee in that same
   * write, without the body naming the field at all. The task ends up belonging to nobody, so it
   * is a change of hands like any other — and the pairing is read off what the update SENDS rather
   * than off what the body carried, which is the only place the two differ.
   */
  it("drops a personal agent in the write that releases the task from a run", async () => {
    taskHolding({
      agent: { scope: "user", owner: HOLDER },
      execution: { runId: "r9", workerId: "w9" },
    });

    const { written } = await write({ status: "doing" }, THIRD, undefined, true);

    expect(written.assignee).toBeNull();
    expect(written.agent).toBeNull();
  });

  /**
   * The other half of the same pair, and a shape the "assignee moved" rule alone walks past. A task
   * stored before BP-358 records no assigner, so no machine looks at it — and the repair the
   * product prints on the task itself, ASSIGN IT TO YOURSELF AGAIN, is what records one. The
   * assignee does not move, and that single gesture is what makes the task claimable for the first
   * time, carrying whatever agent it has been carrying all along.
   */
  it("drops a stranger's agent when a legacy task's assigner is recorded for the first time", async () => {
    taskHolding({ agent: { scope: "user", owner: THIRD }, legacy: true });

    const { written, document } = await write({ assignee: "whoever" }, HOLDER, HOLDER);

    expect(written.assignedBy).toBe(HOLDER);
    expect(written.agent).toBeNull();
    expect(matches(await machineOf(HOLDER), document)).toBe(false);
  });

  // …and the repair still does what it is for. Clearing here would take the agent off every legacy
  // task on the board, which is the gratuitous half of the same rule.
  it("leaves the repairing person's own agent alone, and their machine then takes it", async () => {
    taskHolding({ agent: { scope: "user", owner: HOLDER }, legacy: true });

    const { written, document } = await write({ assignee: "whoever" }, HOLDER, HOLDER);

    expect(written.assignedBy).toBe(HOLDER);
    expect(written).not.toHaveProperty("agent");
    expect(matches(await machineOf(HOLDER), document)).toBe(true);
  });

  // A field changed by a write nobody asked to change it must be answerable for afterwards. The
  // response carries the task itself; this is the other half.
  it("records the drop in the task\'s history", async () => {
    taskHolding({ agent: { scope: "user", owner: HOLDER } });
    findOneAndUpdate.mockReturnValue({
      populate: () =>
        Promise.resolve({ _id: "t1", taskNumber: 1, title: "x", agent: null, execution: {} }),
    });
    vi.mocked(logActivity).mockClear();

    await write({ assignee: "incoming" }, HOLDER, INCOMING);

    expect(vi.mocked(logActivity).mock.calls).toContainEqual([
      db,
      "p1",
      "t1",
      HOLDER,
      "updated",
      "agent",
      "An agent",
      "",
    ]);
  });

  // The populate added for the Agent row returns a DOCUMENT where the before-image holds an id, so
  // the history comparison has to read the id out of both. Without that every update to any field
  // logs an agent change that never happened.
  it("does not invent an agent change when the answer comes back populated", async () => {
    taskHolding({ agent: { scope: "user", owner: HOLDER } });
    findOneAndUpdate.mockReturnValue({
      populate: () =>
        Promise.resolve({
          _id: "t1",
          taskNumber: 1,
          title: "renamed",
          agent: { _id: AGENT_ID, name: "An agent" },
          execution: {},
        }),
    });
    vi.mocked(logActivity).mockClear();

    await write({ title: "renamed" }, HOLDER);

    expect(vi.mocked(logActivity).mock.calls.map((c) => c[5])).not.toContain("agent");
  });
});

// BP-369.
describe("personalAgentAlienTo", () => {
  beforeEach(() => agentFindOne.mockReset());

  // The mock resolves by projection alone and ignores which id it was asked for, so nothing above
  // this line would notice the two arguments swapped — `agent` looked up instead of `assigneeAfter`
  // compared, or vice versa. Asserted here once, directly, rather than trusted to a return-value
  // check that would pass either way.
  it("looks up the agent argument, not the assignee", async () => {
    agentInTheCatalog({ scope: "user", owner: "u1" });
    await personalAgentAlienTo(db, "the-agent-id", "u1");
    expect(agentFindOne).toHaveBeenCalledWith({ _id: "the-agent-id", organisation: DEFAULT_ORGANISATION_ID }, "scope owner");
  });

  it("is not alien when the personal agent's owner is the assignee", async () => {
    agentInTheCatalog({ scope: "user", owner: "u1" });
    expect(await personalAgentAlienTo(db, "a1", "u1")).toBe(false);
  });

  it("is alien when the personal agent belongs to somebody else", async () => {
    agentInTheCatalog({ scope: "user", owner: "u1" });
    expect(await personalAgentAlienTo(db, "a1", "u2")).toBe(true);
  });

  // Nobody chose it: an unassigned task cannot be the reason a personal agent is still there
  it("is alien on an unassigned task", async () => {
    agentInTheCatalog({ scope: "user", owner: "u1" });
    expect(await personalAgentAlienTo(db, "a1", null)).toBe(true);
  });

  // A project or global agent is nobody's personal choice to begin with
  it("is never alien for a project-scoped agent", async () => {
    agentInTheCatalog({ scope: "project", owner: null });
    expect(await personalAgentAlienTo(db, "a1", "somebody-else")).toBe(false);
  });

  // Covers a dangling reference and a missing agent alike — neither branches before the lookup
  it("is not alien when the agent cannot be found — missing id or dangling reference alike", async () => {
    agentInTheCatalog(null);
    expect(await personalAgentAlienTo(db, "gone", "u1")).toBe(false);
    expect(await personalAgentAlienTo(db, null, "u1")).toBe(false);
  });
});

/**
 * BP-358 review: `assignedBy` is what says whether a machine may act on a task, and the Agent row
 * reads it to name whoever handed the task over. Left unpopulated it serialises as a bare ObjectId,
 * so "Krzysiek assigned it" degrades to "Somebody else assigned it" — and nothing fails anywhere,
 * because the component's own tests are handed an already-populated fixture.
 *
 * This was three copies of the list (here and both task routes) until the same review; it is one
 * now, and this is where its contents are pinned.
 */
describe("what a task is populated with before it is answered", () => {
  const path = (name: string) => taskPopulateFields.find((f) => f.path === name);

  it("names the assigner, not just the assignee", () => {
    expect(path("assignedBy")).toEqual({ path: "assignedBy", select: "username fullName" });
  });

  // The same two fields the assignee is asked for, because the Agent row falls back from one to
  // the other and an id would satisfy neither
  it("asks the assigner for a display name and a username", () => {
    expect(path("assignedBy")?.select).toBe(path("assignee")?.select);
  });

  // `/api/agents` answers only with agents the reader may CHOOSE, so a personal agent belonging to
  // somebody else never reaches the browser through that route. Without the name here the picker
  // cannot resolve the id and falls back to its empty state — "No agent" printed over the one
  // field that decides what executes on a machine.
  it("names the agent the task carries, which no other route will tell the reader", () => {
    expect(path("agent")).toEqual({ path: "agent", select: "name" });
  });

  it("asks a related task whether it is archived, so the page can dim an archived child", () => {
    expect(path("relations.task")?.select).toMatch(/\barchivedAt\b/);
  });

  it("names a related task's assignee, so a Children row can say who has it", () => {
    const relations = path("relations.task") as { select?: string; populate?: unknown } | undefined;
    expect(relations?.select).toMatch(/\bassignee\b/);
    expect(relations?.populate).toEqual({ path: "assignee", select: "username fullName" });
  });

  it("names a blocker's assignee, so a Blocked by row can say who has it", () => {
    const blockers = path("blockedBy") as { select?: string; populate?: unknown } | undefined;
    expect(blockers?.select).toMatch(/\bassignee\b/);
    expect(blockers?.populate).toEqual({ path: "assignee", select: "username fullName" });
  });

  it("asks every linked task for its category, so a Linked work row can name its type", () => {
    expect(path("blockedBy")?.select).toMatch(/\bcategory\b/);
    expect(path("relations.task")?.select).toMatch(/\bcategory\b/);
  });

  it("still names everyone else a task detail renders", () => {
    expect(taskPopulateFields.map((f) => f.path)).toEqual([
      "assignee",
      "assignedBy",
      "createdBy",
      "agent",
      "blockedBy",
      "relations.task",
    ]);
  });
});

// Handing work over by creating the task — how the MCP, the PM agent and a worker all do it —
// used to tell the assignee nothing. Only reassigning an existing task did.
//
// The other two audiences a created task reaches are here for a different reason: the tests that
// came with the mails assert how one RENDERS, which is only reachable once something sent it. That
// left the sending itself unheld — delete either dispatch below and the whole suite stays green.
describe("createTask handing the task to somebody", () => {
  const ASSIGNEE = "507f1f77bcf86cd799439041";

  beforeEach(() => {
    vi.clearAllMocks();
    sprintExists.mockResolvedValue(null);
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    projectFindOneAndUpdate.mockResolvedValue({
      _id: "p1",
      taskCounter: 7,
      key: "BP",
      name: "Board Planner",
      ...customBoard,
    });
    taskCreate.mockImplementation(async (doc: Record<string, unknown>) => ({ ...doc, _id: "new" }));
    taskFindById.mockReturnValue({ populate: () => ({ lean: async () => ({ _id: "new" }) }) });
    userFindOne.mockResolvedValue({ _id: ASSIGNEE, username: "owner" });
  });

  it("tells the assignee, with the column's label and a link", async () => {
    await createTask(db, "p1", "actor", { title: "Session cookie survives a change", assignee: "owner" });

    const [, notification] = createNotificationsMock.mock.calls.at(-1) ?? [];
    expect(notification.type).toBe("task_assigned");
    expect(notification.recipientIds).toEqual([ASSIGNEE]);
    expect(notification.title).toBe("BP-7 assigned to you");
    expect(notification.digestTitle).toBe("assigned to you");
    expect(notification.email.taskPills[0]).toEqual({ label: "Ready", tone: "todo" });
    expect(notification.email.projectRef).toBe("BP");
    expect(notification.email.taskNumber).toBe(7);
  });

  it("stays quiet when the task is created for nobody", async () => {
    await createTask(db, "p1", "actor", { title: "x" });

    expect(createNotificationsMock).not.toHaveBeenCalled();
  });

  // The personal counterpart of the shared team channel: the people who ticked "every task created
  // on this board" hear about it here and nowhere else. board-feed.test.ts proves the fan-out;
  // that createTask reaches it, and what mail it hands over, was pinned by nothing.
  it("announces it to the board's own subscribers, with the mail it would send", async () => {
    await createTask(db, "p1", "actor", { title: "Session cookie survives a change" });

    const [, feed] = notifyBoardFeedMock.mock.calls.at(-1) ?? [];
    expect(feed.projectId).toBe("p1");
    expect(feed.title).toBe("New task BP-7 in Board Planner");
    expect(feed.body).toBe("Session cookie survives a change");
    // The builder is a function so an unsubscribed board never pays for the actor lookup, which
    // means nothing runs it unless a test does
    expect(await feed.email()).toMatchObject({
      kicker: "New on the board",
      taskKey: "BP-7",
      taskPills: [
        { label: "Ready", tone: "todo" },
        { label: "Medium", tone: "neutral" },
      ],
      taskMeta: "Board Planner · created by Ada Actor",
      projectRef: "BP",
      taskNumber: 7,
    });
  });

  // BP-725. The digest labels the row with its key already; the title it reads beside that key
  // must not name the task a second time.
  it("gives the digest a phrasing that does not repeat the task's own key", async () => {
    await createTask(db, "p1", "actor", { title: "Session cookie survives a change" });

    const [, feed] = notifyBoardFeedMock.mock.calls.at(-1) ?? [];
    expect(feed.digestTitle).toBe("New task in Board Planner");
  });

  // A different audience and a different switch from the one above: a room nobody subscribed to
  // individually. The webhook beside it is asserted; this dispatch was not.
  it("tells the project's shared chat channel", async () => {
    await createTask(db, "p1", "actor", { title: "Session cookie survives a change" });

    expect(dispatchNotifications).toHaveBeenCalledWith(db, "p1", "task_created", {
      project: { key: "BP", name: "Board Planner" },
      task: { taskKey: "BP-7", title: "Session cookie survives a change", status: "ready" },
    });
  });
});

// One comment used to raise two notifications for the same person: the watcher list and the
// mention list overlap, and each one sent its own mail carrying the identical excerpt.
describe("a comment mentioning a watcher", () => {
  const WATCHER = "507f1f77bcf86cd799439031";
  const MENTIONED_WATCHER = "507f1f77bcf86cd799439032";
  const board = {
    key: "TP",
    name: "Test Project",
    columns: [{ id: "doing", label: "Doing", role: "active", order: 1 }],
  };

  function setup(mentions: string[], watchers: string[]) {
    vi.clearAllMocks();
    findOne.mockReturnValue({ _id: "t1", taskNumber: 7, title: "x", status: "doing" });
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board) });
    collectRecipientsMock.mockReturnValue(watchers);
    resolveMentionsMock.mockResolvedValue(mentions.map((id) => ({ id, username: "bob", fullName: "Bob Builder" })));
    commentAuthor.populated = { _id: "c1" };
    onBoardMock.mockImplementation(async (ids: string[]) => new Set(ids));
  }

  const notificationsByType = (): Record<string, Record<string, unknown>> =>
    Object.fromEntries(createNotificationsMock.mock.calls.map(([, n]) => [n.type, n]));

  it("tells the watchers of a worker's comment and nobody as mentioned, whoever it names (BP-1341)", async () => {
    setup(["w1", "outsider"], ["w1", "w2"]);
    await actingThrough({ source: "worker", detail: "a-mac" }, () => addComment(db, "p1", "t1", "Opened a pull request.\n\nAsk @bob", { id: "actor", username: "owner" }));

    expect(Object.keys(notificationsByType())).toEqual(["comment_added"]);
    expect(notificationsByType().comment_added).toMatchObject({ recipientIds: ["w1", "w2"], body: expect.stringContaining("Ask @bob") });
  });

  it("records the comment under the project it was made in", async () => {
    setup([], []);
    await addComment(db, "p1", "t1", "a plain comment", { id: "actor", username: "owner" });

    expect(logActivity).toHaveBeenCalledWith(db, "p1", "t1", "actor", "comment_added");
  });

  it("writes to a mentioned watcher once, as a mention", async () => {
    setup([MENTIONED_WATCHER], [MENTIONED_WATCHER]);
    await addComment(db, "p1", "t1", "@bob look at this", { id: "actor", username: "owner" });

    const byType = notificationsByType();
    expect(byType.comment_added, "the same person got both mails").toBeUndefined();
    expect(byType.mentioned.recipientIds).toEqual([MENTIONED_WATCHER]);
  });

  describe("that repeats a question its machine asks (BP-1285)", () => {
    const repeated = (by?: string) => addComment(db, "p1", "t1", "the agent needs an answer", { id: "actor", username: "worker" }, { repeatsQuestionOf: by });
    const asked = (workerId: string, state = "open") => ({ state, askedBy: { workerId } });
    function on(task: object, columns: object[] = [...board.columns, { id: "checking", label: "Checking", role: "review", order: 2, triggersPmReview: true }]) {
      setup([], [WATCHER]);
      findOne.mockReturnValue({ _id: "t1", taskNumber: 7, title: "x", status: "doing", ...task });
      projectFindOne.mockReturnValue({ lean: () => Promise.resolve({ ...board, columns }) });
    }

    it("reads the question, which a plain read leaves out", async () => {
      on({});
      await repeated("w1");
      expect(findOne.mock.calls[0][1]).toBe("+question");
    });

    it.each([
      ["its run holds the task", { execution: { runId: "r1", workerId: "w1" } }],
      ["its question is kept and the run is over", { execution: { workerId: "w1" }, question: asked("w1") }],
      ["its question is answered already", { question: asked("w1", "answered") }],
      ["another machine holds the task by now", { execution: { runId: "r2", workerId: "w2" }, question: asked("w1", "answered") }],
    ])("leaves the personal notification to the question when %s, and still tells the project's channels", async (_name, task) => {
      on(task);
      await repeated("w1");
      expect(notificationsByType().comment_added).toBeUndefined();
      expect((dispatchWebhooks as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[2])).toContain("comment_added");
    });

    it.each([
      ["nobody holds the task and nothing was asked", "w1", { execution: {} }],
      ["the run is over and left no question", "w1", { execution: { workerId: "w1" } }],
      ["another machine holds the task", "w1", { execution: { runId: "r1", workerId: "w2" } }],
      ["another machine asked", "w1", { question: asked("w2") }],
      ["the comment does not say so", undefined, { execution: { runId: "r1", workerId: "w1" }, question: asked("w1") }],
    ])("tells the watchers when %s", async (_name, by, task) => {
      on(task);
      await repeated(by);
      expect(notificationsByType().comment_added.recipientIds).toEqual([WATCHER]);
    });

    it("tells the watchers where the board has no column for the question to go to", async () => {
      on({ execution: { runId: "r1", workerId: "w1" } }, board.columns);
      await repeated("w1");
      expect(notificationsByType().comment_added.recipientIds).toEqual([WATCHER]);
    });
  });

  it("still tells the watchers who were not mentioned", async () => {
    setup([MENTIONED_WATCHER], [WATCHER, MENTIONED_WATCHER]);
    await addComment(db, "p1", "t1", "@bob look at this", { id: "actor", username: "owner" });

    const byType = notificationsByType();
    expect(byType.comment_added.recipientIds).toEqual([WATCHER]);
    expect(byType.mentioned.recipientIds).toEqual([MENTIONED_WATCHER]);
  });

  // BP-725. The digest labels each row with its key, so a phrasing that ends on it would print
  // it twice, and one cut before it ends mid-sentence
  it("gives the digest whole sentences that do not name the task", async () => {
    setup([MENTIONED_WATCHER], [WATCHER, MENTIONED_WATCHER]);
    await addComment(db, "p1", "t1", "@bob look at this", { id: "actor", username: "owner" });

    const byType = notificationsByType();
    expect(byType.comment_added).toMatchObject({
      title: "New comment on TP-7",
      digestTitle: "New comment",
    });
    expect(byType.mentioned).toMatchObject({
      title: "owner mentioned you in TP-7",
      digestTitle: "owner mentioned you",
    });
  });

  // BP-1113. The bell, the mail and the digest read the excerpt and the title as text, where the
  // comment's pill is not there to turn a handle into a name
  it("names the author and whoever the comment mentions, and keeps the username in the webhook", async () => {
    setup([MENTIONED_WATCHER], [WATCHER, MENTIONED_WATCHER]);
    commentAuthor.populated = { _id: "c1", author: { username: "owner", fullName: "Olga Owner" } };
    await addComment(db, "p1", "t1", "@bob look at this, and @stranger too", { id: "actor", username: "owner" });

    const byType = notificationsByType();
    expect(byType.mentioned).toMatchObject({
      title: "Olga Owner mentioned you in TP-7",
      digestTitle: "Olga Owner mentioned you",
      body: "@Bob Builder look at this, and @stranger too",
    });
    expect(byType.comment_added.body).toBe("@Bob Builder look at this, and @stranger too");
    expect((byType.mentioned.email as { quote: { who: string } }).quote.who).toBe("Olga Owner");
    const webhook = (dispatchWebhooks as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[2] === "comment_added");
    expect(webhook?.[3].data).toMatchObject({ commentBody: "@bob look at this, and @stranger too", author: "owner" });
  });

  // BP-1317: a worker's comment holds an agent's words in a block, whose marks say nothing in a line
  it("quotes the words of a block and not its marks in the mail, the bell and the chat", async () => {
    setup([], [WATCHER]);
    await addComment(db, "p1", "t1", "It stopped.\n\n````question\nWhich ``` one?\n````\n\nKept.", { id: "actor", username: "owner" });

    const quoted = "It stopped.\n\nWhich ``` one?\n\nKept.";
    expect(notificationsByType().comment_added.body).toBe(quoted);
    const webhook = (dispatchWebhooks as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[2] === "comment_added");
    expect(webhook?.[3].data.commentBody).toBe(quoted);
  });

  it("leaves the handle of a mentioned person the board does not know, as the comment's pill does", async () => {
    setup([MENTIONED_WATCHER], [WATCHER, MENTIONED_WATCHER]);
    onBoardMock.mockResolvedValue(new Set());
    await addComment(db, "p1", "t1", "@bob look at this", { id: "actor", username: "owner" });

    const byType = notificationsByType();
    expect(byType.mentioned.body).toBe("@bob look at this");
    expect(byType.comment_added.body).toBe("@bob look at this");
    expect(byType.mentioned.recipientIds).toEqual([MENTIONED_WATCHER]);
  });

  // BP-942: the PM's comment reaches people in their mail, their bell and their team chat, where nothing
  // else says an AI wrote it, and "pm" reads like a colleague's handle
  it("names the PM as an AI wherever its comment is sent, and a person plainly", async () => {
    setup([MENTIONED_WATCHER], [WATCHER, MENTIONED_WATCHER]);
    commentAuthor.populated = { _id: "c1", author: { username: "pm", fullName: "PM Agent" } };
    await addComment(db, "p1", "t1", "@bob look at this", { id: "pm-id", username: "pm" });

    const byType = notificationsByType();
    expect(byType.mentioned).toMatchObject({
      title: "PM Agent (AI) mentioned you in TP-7",
      digestTitle: "PM Agent (AI) mentioned you",
    });
    expect((byType.comment_added.email as { quote: { who: string } }).quote.who).toBe("PM Agent (AI)");
    expect((byType.mentioned.email as { quote: { who: string } }).quote.who).toBe("PM Agent (AI)");

    // The signed webhook is a contract on the username; the team chat marks it where it is rendered
    const webhook = (dispatchWebhooks as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[2] === "comment_added");
    expect(webhook?.[3].data.author).toBe("pm");
    expect(webhook?.[3]).toMatchObject({
      project: { key: "TP", name: "Test Project" },
      task: { taskKey: "TP-7", title: "x" },
    });

    setup([MENTIONED_WATCHER], [WATCHER, MENTIONED_WATCHER]);
    await addComment(db, "p1", "t1", "@bob look at this", { id: "actor", username: "owner" });
    expect((notificationsByType().comment_added.email as { quote: { who: string } }).quote.who).toBe("owner");
  });

  // BP-323
  it("refuses a comment past the length cap and stores nothing", async () => {
    setup([], [WATCHER]);

    const result = await addComment(db, "p1", "t1", "c".repeat(COMMENT_BODY_MAX_LENGTH + 1), { id: "actor", username: "owner" });

    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(commentCreate).not.toHaveBeenCalled();
  });

  it("gives the mail the column's label and a link, not the raw status id", async () => {
    setup([], [WATCHER]);
    await addComment(db, "p1", "t1", "no mentions here", { id: "actor", username: "owner" });

    const email = notificationsByType().comment_added.email as Record<string, unknown>;
    expect(email.taskPills).toEqual([{ label: "Doing", tone: "progress" }]);
    expect(email.projectRef).toBe("TP");
    expect(email.taskNumber).toBe(7);
    expect(email.quote).toEqual({ who: "owner", text: "no mentions here" });
  });
});

/**
 * The three paths where this branch's control flow and main's notifications meet.
 *
 * `updateTask` was rewritten here — the assignee is resolved earlier, the agent is judged against
 * the assignee the write LEAVES, and two guards return before the write. Main added a notification
 * after that write. Nothing in either side's suite fired it, so the one arrangement that matters —
 * guard refuses BEFORE the write and says nothing, write succeeds and the assignee is told — was
 * held up by no test at all, on either branch.
 */
describe("what a rewritten updateTask still tells the assignee", () => {
  const board = {
    key: "TP",
    name: "Test Project",
    columns: [
      { id: "ready", label: "Ready", role: "approved", order: 1 },
      { id: "doing", label: "Doing", role: "active", order: 2 },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board) });
    const stored = {
      _id: "t1",
      taskNumber: 4,
      status: "doing",
      title: "Session cookie survives a change",
      assignee: { _id: "u1", username: "owner" },
      assignedBy: "u9",
    };
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored),
      populate: () => ({ lean: () => Promise.resolve(stored) }),
    });
    findOneAndUpdate.mockReturnValue({
      populate: () =>
        Promise.resolve({
          _id: "t1",
          taskNumber: 4,
          status: "doing",
          title: "Session cookie survives a change",
          priority: "high",
          assignee: { _id: "u2", username: "kuba" },
          execution: {},
        }),
    });
    userFindOne.mockResolvedValue({ _id: "u2", username: "kuba" });
    // Auto-watch on assign runs in the same Promise.all as the activity writes
    findByIdAndUpdate.mockReturnValue(Promise.resolve(null));
  });

  // Main's notification sits after the write. The branch moved the assignee resolution above it
  // and added two early returns, so "still reached" is the whole question.
  it("tells the new assignee, with the column's label and the assigner's name", async () => {
    await updateTask(db, "p1", "t1", { assignee: "kuba" }, "actor");

    const [, notification] = createNotificationsMock.mock.calls.at(-1) ?? [];
    expect(notification.type).toBe("task_assigned");
    expect(notification.recipientIds).toEqual(["u2"]);
    expect(notification.title).toBe("TP-4 assigned to you");
    expect(notification.digestTitle).toBe("assigned to you");
    // The column's label, not the raw id, and the priority beside it
    expect(notification.email.taskPills).toEqual([
      { label: "Doing", tone: "progress" },
      { label: "High", tone: "neutral" },
    ]);
    expect(notification.email.taskMeta).toBe("Test Project · assigned by Ada Actor");
    expect(notification.email.projectRef).toBe("TP");
    expect(notification.email.taskNumber).toBe(4);
  });

  // BP-420. A task carrying an agent runs on the assignee's machine once they accept it, so that is
  // what the message asks for — and the plain wording stays for work with no agent on it
  it("asks the new assignee to accept a task that carries an agent", async () => {
    findOneAndUpdate.mockReturnValue({
      populate: () =>
        Promise.resolve({
          _id: "t1",
          taskNumber: 4,
          status: "doing",
          title: "Session cookie survives a change",
          priority: "high",
          assignee: { _id: "u2", username: "kuba" },
          agent: { _id: "a1", name: "Default" },
          execution: {},
        }),
    });

    await updateTask(db, "p1", "t1", { assignee: "kuba" }, "actor");

    const [, notification] = createNotificationsMock.mock.calls.at(-1) ?? [];
    expect(notification.title).toBe("TP-4 handed to you; accept it to run it on your machine");
    expect(notification.digestTitle).toBe("handed to you, waiting for you to accept it");
    expect(notification.email.kicker).toBe("Handed to you");
    expect(notification.email.taskMeta).toBe(
      "Test Project · assigned by Ada Actor · accept it on the task to run it on your machine"
    );
  });

  // BP-420 review: assignee first, agent second is the order the rail lays them out in, and the
  // second write is when the hand-over comes into being
  describe("when the agent arrives after the assignee", () => {
    const AGENT_ID = "69a52e3b399b27d3cbb2c5a9";
    function agentLands(assignedBy: unknown) {
      const stored = { _id: "t1", taskNumber: 4, status: "doing", title: "T", assignee: { _id: "u2", username: "kuba" }, assignedBy, agent: null };
      findOne.mockReturnValue({ lean: () => Promise.resolve(stored), populate: () => ({ lean: () => Promise.resolve(stored) }) });
      findOneAndUpdate.mockReturnValue({
        populate: () => Promise.resolve({ ...stored, agent: { _id: "a1", name: "Default" }, execution: {} }),
      });
      agentInTheCatalog({ _id: AGENT_ID, scope: "project", project: "p1", name: "Default", composition: { implementation: [{ key: "write-the-change" }] } });
      pmUserIdMock.mockResolvedValue("pm-id");
    }

    it("asks the assignee to accept work somebody else handed over", async () => {
      agentLands("actor");

      const result = await updateTask(db, "p1", "t1", { agent: AGENT_ID }, "actor");
      expect(result).toMatchObject({ ok: true });

      const [, notification] = createNotificationsMock.mock.calls.at(-1) ?? [];
      expect(notification.recipientIds).toEqual(["u2"]);
      expect(notification.title).toBe("TP-4 handed to you; accept it to run it on your machine");
      // Whoever chose the agent did not necessarily make the assignment
      expect(notification.email.taskMeta).toBe(
        "Test Project · agent chosen by Ada Actor · accept it on the task to run it on your machine"
      );
    });

    it("says nothing when the assignee handed it to themselves", async () => {
      agentLands("u2");

      expect(await updateTask(db, "p1", "t1", { agent: AGENT_ID }, "actor")).toMatchObject({ ok: true });

      expect(createNotificationsMock).not.toHaveBeenCalled();
    });

    it("says nothing when the assignee chooses the agent themselves", async () => {
      agentLands("actor");

      expect(await updateTask(db, "p1", "t1", { agent: AGENT_ID }, "u2")).toMatchObject({ ok: true });

      expect(createNotificationsMock).not.toHaveBeenCalled();
    });
  });

  it("does not ask the PM's hand-over made on the assignee's own instruction to be accepted", async () => {
    findOneAndUpdate.mockReturnValue({
      populate: () =>
        Promise.resolve({
          _id: "t1",
          taskNumber: 4,
          status: "doing",
          title: "Session cookie survives a change",
          assignee: { _id: "u2", username: "kuba" },
          agent: { _id: "a1", name: "Default" },
          execution: {},
        }),
    });

    await updateTask(db, "p1", "t1", { assignee: "kuba" }, "pm-id", false, "u2");

    const [, notification] = createNotificationsMock.mock.calls.at(-1) ?? [];
    expect(notification.title).toBe("TP-4 assigned to you");
  });

  // The other half of the same arrangement: a guard that refuses must refuse BEFORE the write, so
  // there is nothing to announce. A guard moved below the notification would still return 400 and
  // still leave this mail sent.
  it("says nothing when the agent guard refuses the write", async () => {
    agentInTheCatalog({
      _id: "a1",
      scope: "user",
      owner: "someone-else",
      name: "Mine",
      composition: { implementation: ["write-the-change"] },
    });

    const result = await updateTask(
      db,
      "p1",
      "t1",
      { assignee: "kuba", agent: "507f1f77bcf86cd799439011" },
      "actor"
    );

    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(createNotificationsMock).not.toHaveBeenCalled();
  });

  function resendsTheHolder(execution: Record<string, unknown> = {}) {
    const stored = {
      _id: "t1",
      taskNumber: 4,
      status: "doing",
      title: "Session cookie survives a change",
      assignee: { _id: "u1", username: "owner" },
      assignedBy: "u9",
      execution,
    };
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored),
      populate: () => ({ lean: () => Promise.resolve(stored) }),
    });
    findOneAndUpdate.mockReturnValue({
      populate: () => Promise.resolve({ ...stored, title: "Renamed", status: "ready", execution: {} }),
    });
    userFindOne.mockResolvedValue({ _id: "u1", username: "owner" });
  }

  const assignedNotices = () =>
    createNotificationsMock.mock.calls.filter(([, n]) => n.type === "task_assigned");
  const watcherWrites = () =>
    findByIdAndUpdate.mock.calls.filter(([, update]) => update?.$addToSet?.watchers !== undefined);

  it("neither tells nor re-watches the holder an edit merely resends", async () => {
    resendsTheHolder();

    const result = await updateTask(db, "p1", "t1", { assignee: "owner", title: "Renamed" }, "actor");

    expect(result.ok).toBe(true);
    expect(assignedNotices()).toHaveLength(0);
    expect(watcherWrites()).toHaveLength(0);
  });

  it("still writes the resent holder, so leaving a run's column keeps them", async () => {
    resendsTheHolder({ runId: "r1", workerId: "w1" });

    const result = await updateTask(db, "p1", "t1", { assignee: "owner", status: "ready" }, "actor", true);

    expect(result.ok).toBe(true);
    expect(String(findOneAndUpdate.mock.calls[0][1].$set.assignee)).toBe("u1");
    expect(assignedNotices()).toHaveLength(0);
    expect(watcherWrites()).toHaveLength(0);
  });

  it("tells and watches whoever a real hand-over gives it to", async () => {
    await updateTask(db, "p1", "t1", { assignee: "kuba" }, "actor");

    expect(assignedNotices()).toHaveLength(1);
    expect(watcherWrites().map(([, update]) => update)).toEqual([{ $addToSet: { watchers: "u2" } }]);
  });
});

// The status-change mail, which no test on either side fired. The title and the pills both read
// the project's own column labels, so a board that renamed its columns is the case that separates
// "reads the label" from "prints the id".
describe("what a status change tells a watcher", () => {
  const board = {
    key: "TP",
    name: "Test Project",
    columns: [
      { id: "doing", label: "Doing", role: "active", order: 2 },
      { id: "checking", label: "Under review", role: "review", order: 3 },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board) });
    const stored = { _id: "t1", taskNumber: 9, status: "doing", title: "x" };
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored),
      populate: () => ({ lean: () => Promise.resolve(stored) }),
    });
    findOneAndUpdate.mockReturnValue({
      populate: () => Promise.resolve({ _id: "t1", taskNumber: 9, status: "checking", title: "x" }),
    });
    updateMany.mockResolvedValue({ modifiedCount: 0 });
    collectRecipientsMock.mockReturnValue(["u1"]);
  });

  it("names the column the board calls it, in the title and in both pills", async () => {
    await changeStatus(db, "p1", "t1", "checking", "actor");

    const [, notification] = createNotificationsMock.mock.calls.at(-1) ?? [];
    expect(notification.type).toBe("status_changed");
    expect(notification.title).toBe("TP-9 moved to Under review");
    expect(notification.digestTitle).toBe("moved to Under review");
    expect(notification.email.taskPills).toEqual([
      { label: "Doing", tone: "progress" },
      "arrow",
      { label: "Under review", tone: "review" },
    ]);
    expect(notification.email.taskMeta).toBe("Test Project · moved by Ada Actor");
    expect(notification.email.projectRef).toBe("TP");
  });
});

/** BP-440's inputs, built rather than pasted: a character that paints nothing paints nothing here. */
function codePoints(...codes: number[]): string {
  return codes.map((code) => String.fromCodePoint(code)).join("");
}

/**
 * BP-437. `title` is `required` on the schema, so a blank one was refused by Mongoose's
 * updateValidators rather than by either writer — and a ValidationError nobody catches leaves the
 * route as a 500. Found by clearing the title on the task screen, which is what a person does on
 * the way to typing a new one: the screen saves on every keystroke, so the empty value is sent.
 *
 * Both writers are covered because both reached the schema, and `createTask` had the sharper
 * consequence: it spends a task number with `$inc` before it writes, so a refusal past that point
 * leaves a permanent hole in the board's numbering.
 *
 * BP-440 widened the same block rather than starting another: a title of zero-width spaces and a
 * title of a megabyte are refused by the same guard, in the same two writers, for the same reason.
 */

describe("a title neither writer will store", () => {
  const WHO = "u-actor";

  // Every mock this block reads is given an implementation here, including the ones only the
  // control needs. Borrowing them from an earlier describe is what an unqualified `mockClear` gets
  // you: the refusals return before any mock is touched and pass either way, while the control
  // — the one assertion telling "refuses blanks" apart from "refuses everything" — passed only
  // because a block two thousand lines above happened to run first. Alone, or under `-t`, or after
  // a reorder, it died on `Cannot read properties of undefined (reading 'populate')`, and under a
  // mutation it died of that rather than of the mutation.
  beforeEach(() => {
    vi.clearAllMocks();
    const stored = { _id: "t1", taskNumber: 9, status: "doing", title: "Before the edit" };
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored),
      populate: () => ({ lean: () => Promise.resolve(stored) }),
    });
    findOneAndUpdate.mockReturnValue({
      populate: () => Promise.resolve({ ...stored, title: "Renamed by hand" }),
    });
    // Task.findById, not Project.findById — createTask re-reads what it wrote
    taskFindById.mockReturnValue({ populate: () => Promise.resolve({ _id: "new", title: "Brand new" }) });
    projectFindOneAndUpdate.mockResolvedValue({ _id: "p1", key: "TP", taskCounter: 8, ...customBoard });
    taskCreate.mockImplementation(async (doc: Record<string, unknown>) => ({ ...doc, _id: "new" }));
  });

  describe.each([
    ["an empty string", ""],
    ["only whitespace", "   "],
    ["a newline and nothing else", "\n"],
    ["a number", 7],
    ["null", null],
    // BP-440: the titles `trim()` does not empty. Written as code points because a pasted one
    // would be invisible here too — which is the whole complaint.
    ["a zero-width space", codePoints(0x200b)],
    ["a word joiner", codePoints(0x2060)],
    ["a Hangul filler", codePoints(0x3164)],
    ["invisible characters padded with spaces", ` ${codePoints(0x200b, 0xfeff)} `],
    // Not blank: this one renders, and renders as a lie about the order of what follows it
    ["a bidi override beside ordinary text", `Approve${codePoints(0x202e)}the payout`],
    ["one character past the length cap", "a".repeat(TASK_TITLE_MAX_LENGTH + 1)],
  ])("%s", (_label, title) => {
    it("is refused by updateTask with a 400, and nothing is written", async () => {
      const result = await updateTask(db, "p1", "t1", { title } as never, WHO);

      expect(result).toMatchObject({ ok: false, status: 400 });
      expect(findOneAndUpdate, "the update reached the model anyway").not.toHaveBeenCalled();
    });

    it("is refused by createTask before the task number is spent", async () => {
      const result = await createTask(db, "p1", WHO, { title } as never);

      expect(result).toMatchObject({ ok: false, status: 400 });
      expect(taskCreate).not.toHaveBeenCalled();
      // The counter is minted by this call, so a refusal after it burns a number on nothing
      expect(projectFindOneAndUpdate, "a refused create still spent a task number").not.toHaveBeenCalled();
    });
  });

  // The control both halves rest on. Without it, "nothing was written" is equally true of a guard
  // that refuses every title, and the surrounding padding proves the value is normalised rather
  // than merely accepted — the schema trims, so an untrimmed write would disagree with it.
  it("stores an ordinary title, trimmed the way the schema would", async () => {
    const updated = await updateTask(db, "p1", "t1", { title: "  Renamed by hand  " }, WHO);
    expect(updated.ok).toBe(true);
    expect(setStage(findOneAndUpdate.mock.calls[0][1])).toMatchObject({ title: "Renamed by hand" });

    const created = await createTask(db, "p1", WHO, { title: "  Brand new  " });
    expect(created.ok).toBe(true);
    expect(taskCreate.mock.calls[0][0]).toMatchObject({ title: "Brand new" });
  });

  // The cap's own control, at the boundary: a guard off by one refuses a title that fits, and
  // looks from the refusals above exactly like a guard that works.
  it("stores a title of exactly the length cap", async () => {
    const atTheCap = "a".repeat(TASK_TITLE_MAX_LENGTH);
    const updated = await updateTask(db, "p1", "t1", { title: atTheCap }, WHO);

    expect(updated.ok).toBe(true);
    expect(setStage(findOneAndUpdate.mock.calls[0][1])).toMatchObject({ title: atTheCap });
  });
});

/**
 * The same mine one section lower on the same screen. `checklist[].text` is `required` too, and the
 * raw array comes straight off the request body — so clearing an acceptance criterion sent
 * `text: ""` and got the identical escaped ValidationError.
 *
 * The `acceptanceCriteria` string path was deliberately not covered: parseChecklistString drops
 * blank lines before anything reaches the schema, so it never had *that* bug. BP-440 is one it does
 * have — a line of zero-width spaces is not a blank line — so it now shares the same guard, and the
 * two tests at the foot of this block are what says so in both directions.
 */
describe("an acceptance criterion neither writer will store", () => {
  const WHO = "u-actor";
  const GOOD = { text: "Ships with a test", done: false };

  beforeEach(() => {
    vi.clearAllMocks();
    const stored = { _id: "t1", taskNumber: 9, status: "doing", title: "Before the edit" };
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored),
      populate: () => ({ lean: () => Promise.resolve(stored) }),
    });
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve(stored) });
    taskFindById.mockReturnValue({ populate: () => Promise.resolve({ _id: "new" }) });
    projectFindOneAndUpdate.mockResolvedValue({ _id: "p1", key: "TP", taskCounter: 8, ...customBoard });
    taskCreate.mockImplementation(async (doc: Record<string, unknown>) => ({ ...doc, _id: "new" }));
  });

  describe.each([
    ["an emptied criterion", [{ _id: "c1", text: "", done: false }]],
    ["one of whitespace", [{ _id: "c1", text: "   ", done: false }]],
    ["a criterion with no text at all", [{ _id: "c1", done: false }]],
    ["a good one beside a blank one", [GOOD, { text: "", done: false }]],
    // BP-440, the same field family: blank to a reader without being empty to `trim()`
    ["one of zero-width spaces", [{ _id: "c1", text: codePoints(0x200b, 0x200b), done: false }]],
    ["one carrying a bidi override", [{ text: `Approve${codePoints(0x202e)}the payout`, done: false }]],
    ["one past the length cap", [{ text: "a".repeat(CRITERION_TEXT_MAX_LENGTH + 1), done: false }]],
    // BP-323
    ["one criterion past the count cap", Array.from({ length: MAX_CHECKLIST_ITEMS + 1 }, (_, i) => ({ text: `c${i}` }))],
  ])("%s", (_label, checklist) => {
    it("is refused by updateTask, and nothing is written", async () => {
      const result = await updateTask(db, "p1", "t1", { checklist } as never, WHO);

      expect(result).toMatchObject({ ok: false, status: 400 });
      expect(findOneAndUpdate, "the update reached the model anyway").not.toHaveBeenCalled();
    });

    it("is refused by createTask before the task number is spent", async () => {
      const result = await createTask(db, "p1", WHO, { title: "New", checklist } as never);

      expect(result).toMatchObject({ ok: false, status: 400 });
      expect(taskCreate).not.toHaveBeenCalled();
      expect(projectFindOneAndUpdate, "a refused create still spent a task number").not.toHaveBeenCalled();
    });
  });

  // The control. Adding a criterion is the gesture this must never break, and the padding proves
  // the text is normalised rather than merely waved through.
  /**
   * A real ObjectId, because `_id` is one. This row used to read `_id: "c1"` — a value the schema
   * cannot store, which reached `Task.create` through the spread and 500'd there (BP-499). The
   * fixture was the shape of the bug.
   */
  const A_ROW_ID = "507f1f77bcf86cd799439011";

  it("accepts exactly as many criteria as the cap allows", async () => {
    const checklist = Array.from({ length: MAX_CHECKLIST_ITEMS }, (_, i) => ({ text: `c${i}` }));

    const result = await updateTask(db, "p1", "t1", { checklist } as never, WHO);

    expect(result.ok).toBe(true);
  });

  // BP-323: every board load returns tasks whole
  it("refuses a description past the cap, on update and before create spends a number", async () => {
    const description = "d".repeat(TASK_DESCRIPTION_MAX_LENGTH + 1);

    expect(await updateTask(db, "p1", "t1", { description } as never, WHO)).toMatchObject({ ok: false, status: 400 });
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(await createTask(db, "p1", WHO, { title: "New", description } as never)).toMatchObject({ ok: false, status: 400 });
    expect(projectFindOneAndUpdate).not.toHaveBeenCalled();

    const atCap = await updateTask(db, "p1", "t1", { description: "d".repeat(TASK_DESCRIPTION_MAX_LENGTH) } as never, WHO);
    expect(atCap.ok).toBe(true);
  });

  it("stores ordinary criteria, trimmed, keeping the row's own id and done flag", async () => {
    const result = await updateTask(
      db,
      "p1",
      "t1",
      { checklist: [{ _id: A_ROW_ID, text: "  Ships with a test  ", done: true }] } as never,
      WHO
    );

    expect(result.ok).toBe(true);
    expect(setStage(findOneAndUpdate.mock.calls[0][1]).checklist).toEqual([
      { _id: A_ROW_ID, text: "Ships with a test", done: true },
    ]);
  });

  /**
   * The keys the row is allowed to carry, and the two shapes that used to ride uncast into the
   * write. `done` and `_id` are judged by the same caster the write will use; everything else the
   * body invented is dropped rather than forwarded.
   */
  const REFUSED_ROWS: [string, Record<string, unknown>][] = [
    ["a done flag that is an object", { text: "a", done: {} }],
    ["a done flag that is a list", { text: "a", done: ["x"] }],
    ["a done flag that is not a word the cast knows", { text: "a", done: "maybe" }],
    ["an id that is not one", { text: "a", _id: "nope" }],
    ["an id that is an object", { text: "a", _id: {} }],
  ];

  describe.each(REFUSED_ROWS)("%s", (_label, row) => {
    it("is refused with a 400, and nothing is written", async () => {
      const result = await updateTask(db, "p1", "t1", { checklist: [row] } as never, WHO);

      expect(result).toMatchObject({ ok: false, status: 400 });
      expect(findOneAndUpdate, "the update reached the model anyway").not.toHaveBeenCalled();
    });
  });

  it("takes the flags the cast takes, and drops the keys the row invented", async () => {
    const result = await updateTask(
      db,
      "p1",
      "t1",
      {
        checklist: [
          // "yes" and 1 are both booleans to Mongoose, so a guard stricter than the cast would
          // refuse a row the schema would have stored
          { text: "a", done: "yes", mischief: "dropped", createdBy: "someone else" },
          { text: "b", done: 1 },
          { text: "c", _id: "" },
          // `done: null` is dropped too, so the row falls to the schema default rather than
          // storing a null where every reader expects a boolean
          { text: "d", done: null },
        ],
      } as never,
      WHO
    );

    expect(result.ok).toBe(true);
    expect(setStage(findOneAndUpdate.mock.calls[0][1]).checklist).toEqual([
      { text: "a", done: "yes" },
      { text: "b", done: 1 },
      // A blank id is a row that has none yet — the key is dropped so Mongoose mints one
      { text: "c" },
      { text: "d" },
    ]);
  });

  // BP-440. The string form is where MCP and the AI generator arrive, and parseChecklistString
  // keeps a line of zero-width spaces because it is not a blank line.
  it("refuses an invisible criterion arriving as an acceptanceCriteria string", async () => {
    const result = await updateTask(
      db,
      "p1",
      "t1",
      { acceptanceCriteria: `- [ ] ${codePoints(0x200b)}` },
      WHO
    );

    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(findOneAndUpdate, "the update reached the model anyway").not.toHaveBeenCalled();
  });

  it("refuses it on create too, before the task number is spent", async () => {
    const result = await createTask(db, "p1", WHO, {
      title: "New",
      acceptanceCriteria: `- [ ] ${codePoints(0x3164)}`,
    });

    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(taskCreate).not.toHaveBeenCalled();
    expect(projectFindOneAndUpdate, "a refused create still spent a task number").not.toHaveBeenCalled();
  });

  // The control for the two above, and for the guard the string path did not need: ordinary
  // criteria still parse, and blank lines are still dropped rather than refused.
  it("still stores an ordinary acceptanceCriteria string", async () => {
    const result = await updateTask(
      db,
      "p1",
      "t1",
      { acceptanceCriteria: "- [ ] one\n\n- [x] two\n   \n" },
      WHO
    );

    expect(result.ok).toBe(true);
    expect(setStage(findOneAndUpdate.mock.calls[0][1]).checklist).toEqual([
      { text: "one", done: false },
      { text: "two", done: true },
    ]);
  });
});

/**
 * BP-438. BP-437 moved ONE refusal in front of the `$inc` that mints the task number; the other
 * four stayed behind it, so an unknown category, an unknown status, an assignee without access and
 * anything the schema throws on each spent a number on a task that never existed — a permanent
 * hole in the board's numbering.
 *
 * The `priority` arm is the sharpest and the reachable one: MCP's `create_task` declares it as a
 * free-form string and forwards it unchecked, so a model writing "critical" got a 500 *and* burnt
 * a number.
 *
 * `projectFindOneAndUpdate` is the assertion in every case, because it IS the counter: it is the
 * only call that increments it, and a create that reaches it and then refuses cannot give the
 * number back.
 */
describe("nothing a create is refused for costs a task number", () => {
  const board = {
    categories: [{ name: "bug" }, { name: "user-story" }],
    ...customBoard,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board) });
    projectFindOneAndUpdate.mockResolvedValue({
      _id: "p1",
      taskCounter: 12,
      key: "BP",
      name: "Board Planner",
      ...board,
    });
    taskCreate.mockImplementation(async (doc: Record<string, unknown>) => ({ ...doc, _id: "new" }));
    taskFindById.mockReturnValue({ populate: () => ({ lean: async () => ({ _id: "new" }) }) });
    userFindOne.mockResolvedValue({ _id: "u2", username: "kuba" });
    sprintExists.mockResolvedValue(null);
  });

  const REFUSED: [string, Record<string, unknown>][] = [
    ["a category the project does not have", { category: "chore" }],
    ["a column the board does not have", { status: "in_progress" }],
    // The one MCP hands over unchecked
    ["a priority the schema will not store", { priority: "critical" }],
    ["a priority cleared to an empty string", { priority: "" }],
    ["a due date that is not a date", { dueDate: "next thursday" }],
    ["a due date that is not even a string", { dueDate: { when: "soon" } }],
    ["a recurrence with no frequency", { recurrence: { interval: 2 } }],
    ["a recurrence the schema does not know", { recurrence: { frequency: "hourly", interval: 1 } }],
    ["a recurrence interval below the minimum", { recurrence: { frequency: "weekly", interval: 0 } }],
    ["a recurrence interval that is not a number", { recurrence: { frequency: "weekly", interval: "often" } }],
    // The two BP-438 never named, and both landed past the `$inc`
    ["an order the cast will not take", { order: "abc" }],
    ["an order given as an array", { order: [] }],
    ["a description that is not text", { description: {} }],
    ["a description given as an array", { description: ["a"] }],
    // BP-499: a checklist row's other keys rode uncast into the write — on create, past the `$inc`
    ["a criterion whose done flag is an object", { checklist: [{ text: "a", done: {} }] }],
    ["a criterion whose id is not one", { checklist: [{ text: "a", _id: "nope" }] }],
  ];

  describe.each(REFUSED)("%s", (_label, over) => {
    it("is refused with a 400, before the counter moves", async () => {
      const result = await createTask(db, "p1", "actor", { title: "Ordinary title", ...over });

      expect(result).toMatchObject({ ok: false, status: 400 });
      expect(taskCreate).not.toHaveBeenCalled();
      expect(projectFindOneAndUpdate, "a refused create still spent a task number").not.toHaveBeenCalled();
    });
  });

  // Not table-driven with the rest: this one is refused by an answer rather than by the body, so
  // it needs the grant rule turned against it.
  it("refuses an assignee with no access to the board before the counter moves", async () => {
    canBeAssignedMock.mockResolvedValue(false);

    const result = await createTask(db, "p1", "actor", { title: "Ordinary title", assignee: "kuba" });

    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(taskCreate).not.toHaveBeenCalled();
    expect(projectFindOneAndUpdate, "a refused create still spent a task number").not.toHaveBeenCalled();
  });

  /**
   * A board with no categories at all skips the name check, and the cast is what would then throw
   * — past the `$inc`. Not reachable through the API today (the delete route refuses to remove the
   * last category), so this closes the case and removes the need to know that.
   */
  it("refuses a category that is not text even when the board has no categories", async () => {
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve({ ...board, categories: [] }) });

    const refused = await createTask(db, "p1", "actor", { title: "Ordinary title", category: {} });
    expect(refused).toMatchObject({ ok: false, status: 400 });
    expect(projectFindOneAndUpdate, "a refused create still spent a task number").not.toHaveBeenCalled();

    // The control: with no categories to check against, any ordinary string is still accepted
    const created = await createTask(db, "p1", "actor", { title: "Ordinary title", category: "chore" });
    expect(created.ok).toBe(true);
  });

  // The control the whole block rests on: "the counter did not move" is equally true of a create
  // that refuses everything, and a task number nobody mints is a bug of its own.
  it("mints the number and writes the task when the body is answerable", async () => {
    const result = await createTask(db, "p1", "actor", {
      title: "Ordinary title",
      category: "bug",
      status: "doing",
      priority: "urgent",
      dueDate: "2026-08-25",
      recurrence: { frequency: "weekly", interval: 2 },
    });

    expect(result.ok).toBe(true);
    expect(projectFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(taskCreate.mock.calls[0][0]).toMatchObject({
      taskNumber: 12,
      category: "bug",
      status: "doing",
      priority: "urgent",
      recurrence: { frequency: "weekly", interval: 2 },
    });
  });

  /**
   * The other half of BP-445's claim, and the half a refusal cannot make: the guard has to be
   * exactly as lenient as the cast it stands in for. Mongoose reads "2" as 2 and `true` as 1, so
   * a guard written as "must already be a number" would refuse a body the schema takes — and the
   * value has to reach the write cast, not raw.
   */
  it("takes what the cast takes, and writes what the cast would write", async () => {
    const result = await createTask(db, "p1", "actor", {
      title: "Ordinary title",
      order: "2",
      description: "plain text",
    });

    expect(result.ok).toBe(true);
    expect(taskCreate.mock.calls[0][0]).toMatchObject({ order: "2", description: "plain text" });
  });

  // The default arms of the same values: a body naming none of them still writes, so the guard
  // cannot be refusing absence.
  it("still creates a task that names none of them", async () => {
    const result = await createTask(db, "p1", "actor", { title: "Ordinary title" });

    expect(result.ok).toBe(true);
    expect(taskCreate.mock.calls[0][0]).toMatchObject({
      priority: "medium",
      dueDate: null,
      recurrence: null,
    });
  });
});

/**
 * The same three values on the update path, where they escaped as 500s too — `priority` is an
 * enum, `dueDate` a Date cast and `recurrence.interval` required, and all three are on updateTask's
 * whitelist. The family BP-437 closed for `title` and `checklist[].text`, closed for the rest.
 */
describe("a value the schema will not store is refused by updateTask too", () => {
  const WHO = "u-actor";

  beforeEach(() => {
    vi.clearAllMocks();
    const stored = { _id: "t1", taskNumber: 9, status: "doing", title: "Before the edit" };
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored),
      populate: () => ({ lean: () => Promise.resolve(stored) }),
    });
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve(stored) });
  });

  const REFUSED: [string, Record<string, unknown>][] = [
    ["a priority the schema will not store", { priority: "critical" }],
    ["a priority cleared to an empty string", { priority: "" }],
    ["a priority cleared to null", { priority: null }],
    ["a due date that is not a date", { dueDate: "next thursday" }],
    ["a recurrence with no frequency", { recurrence: { interval: 2 } }],
    ["a recurrence interval below the minimum", { recurrence: { frequency: "daily", interval: 0 } }],
    ["a recurrence that is not an object at all", { recurrence: "weekly" }],
    ["an order the cast will not take", { order: "abc" }],
    ["an order given as an array", { order: [] }],
    ["a description that is not text", { description: {} }],
    ["a description given as an array", { description: ["a"] }],
    // BP-499: a checklist row's other keys rode uncast into the write — on create, past the `$inc`
    ["a criterion whose done flag is an object", { checklist: [{ text: "a", done: {} }] }],
    ["a criterion whose id is not one", { checklist: [{ text: "a", _id: "nope" }] }],
  ];

  describe.each(REFUSED)("%s", (_label, body) => {
    it("is refused with a 400, and nothing is written", async () => {
      const result = await updateTask(db, "p1", "t1", body, WHO);

      expect(result).toMatchObject({ ok: false, status: 400 });
      expect(findOneAndUpdate, "the update reached the model anyway").not.toHaveBeenCalled();
    });
  });

  // The control, and the two clearing gestures the schema DOES accept: a date input emptied to ""
  // and an explicit null both mean "no due date", and Mongoose's own cast stores null for each.
  it("stores the values the schema accepts, clearings included", async () => {
    const result = await updateTask(
      db,
      "p1",
      "t1",
      { priority: "high", dueDate: "2026-08-25", recurrence: { frequency: "monthly", interval: 3 } },
      WHO
    );

    expect(result.ok).toBe(true);
    expect(setStage(findOneAndUpdate.mock.calls[0][1])).toMatchObject({
      priority: "high",
      dueDate: "2026-08-25",
      recurrence: { frequency: "monthly", interval: 3 },
    });

    expect((await updateTask(db, "p1", "t1", { dueDate: "" }, WHO)).ok).toBe(true);
    expect((await updateTask(db, "p1", "t1", { dueDate: null, recurrence: null }, WHO)).ok).toBe(true);

    // BP-445's lenient arm on this path. A board reorder is the only gesture that ever sends
    // `order`, so a guard stricter than the cast would refuse every drag.
    const reordered = await updateTask(db, "p1", "t1", { order: "7", description: "text" }, WHO);
    expect(reordered.ok).toBe(true);
    expect(setStage(findOneAndUpdate.mock.calls.at(-1)![1])).toMatchObject({
      order: "7",
      description: "text",
    });
  });
});


// BP-461. `setMonth` does not clamp: 31 January + 1 month is 3 March, so a monthly series skipped
// February and then kept drifting, because the occurrence after that was computed from the 3rd.


/**
 * BP-337. The delete route asks this rather than composing a fourth wording for the refusal three
 * other writers already give. Its own test because the route's mocks it out entirely, and the e2e
 * asserts the dialog the client composes — so nothing was reading what this actually returns.
 */
describe("heldRunRefusal", () => {
  const held = { execution: { runId: "r1", workerId: "w1", phase: "agent" }, taskNumber: 42 };

  it("says nothing about a task no run holds", async () => {
    expect(await heldRunRefusal(db, { execution: {}, taskNumber: 42 }, "TP")).toBeNull();
  });

  it("names the task, the worker and the phase", async () => {
    workerFindOne.mockReturnValue({ lean: () => Promise.resolve({ name: "mac-mini" }) });

    const refusal = await heldRunRefusal(db, held, "TP");

    expect(refusal?.status).toBe(409);
    expect(refusal?.error).toContain("TP-42");
    expect(refusal?.error).toContain("mac-mini");
    expect(refusal?.error).toContain("phase agent");
    expect(refusal?.runConflict).toMatchObject({ workerId: "w1", workerName: "mac-mini" });
  });

  // The refusal is advice, and advice about the wrong act is worse than none
  it("names the act the caller was attempting, not always a move", async () => {
    workerFindOne.mockReturnValue({ lean: () => Promise.resolve({ name: "mac-mini" }) });

    expect((await heldRunRefusal(db, held, "TP", "delete"))?.error).toContain("delete it anyway");
    expect((await heldRunRefusal(db, held, "TP"))?.error).toContain("move it anyway");
  });

  // A project whose key could not be read still has to produce a name a person recognises
  it("falls back to a bare number when the project key is missing", async () => {
    workerFindOne.mockReturnValue({ lean: () => Promise.resolve({ name: "mac-mini" }) });

    expect((await heldRunRefusal(db, held, undefined))?.error).toContain("42");
  });

  it("still refuses when the worker has no name to give", async () => {
    workerFindOne.mockReturnValue({ lean: () => Promise.resolve(null) });

    const refusal = await heldRunRefusal(db, held, "TP");

    expect(refusal?.status).toBe(409);
    expect(refusal?.error).toContain("w1");
  });
});

describe("updateTask writing a description change to the history", () => {
  function stored(description: string) {
    return { _id: "t1", taskNumber: 7, status: "doing", title: "x", description };
  }

  function setup(before: string, after: string) {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored(before)),
      populate: () => ({ lean: () => Promise.resolve(stored(before)) }),
    });
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve(stored(after)) });
  }

  const descriptionRows = () =>
    (logActivity as ReturnType<typeof vi.fn>).mock.calls.filter((call) => call[5] === "description");

  it("records what the description said before and what it says now", async () => {
    setup("the old words", "the new words");

    await updateTask(db, "p1", "t1", { description: "the new words" }, "actor");

    expect(descriptionRows()).toEqual([[db, "p1", "t1", "actor", "updated", "description", "the old words", "the new words"]]);
  });

  it("records nothing about a description the update left alone", async () => {
    setup("unchanged", "unchanged");

    await updateTask(db, "p1", "t1", { title: "y" }, "actor");

    expect(descriptionRows()).toHaveLength(0);
  });
});

describe("updateTask writing an agent change to the history", () => {
  const DEFAULT = "6ab0f94eadb2609f98d84da1";
  const MERGES = "6ab0f94eadb2609f98d84da2";
  const catalog: Record<string, { name: string }> = {
    [DEFAULT]: { name: "Default" },
    [MERGES]: { name: "Merges its own work" },
  };

  function setup(before: string | null, after: { _id: string; name: string } | null) {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    agentFindOne.mockImplementation(({ _id: id }: { _id: string }) => ({
      lean: () =>
        Promise.resolve(
          catalog[id]
            ? { _id: id, scope: "global", composition: { implementation: [{ key: "write-the-change" }] }, ...catalog[id] }
            : null
        ),
    }));
    const stored = { _id: "t1", taskNumber: 7, status: "doing", title: "x", agent: before };
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored),
      populate: () => ({ lean: () => Promise.resolve(stored) }),
    });
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve({ ...stored, agent: after }) });
  }

  const agentRows = () => vi.mocked(logActivity).mock.calls.filter((call) => call[5] === "agent");

  it("names both agents rather than their ids", async () => {
    setup(DEFAULT, { _id: MERGES, name: "Merges its own work" });

    await updateTask(db, "p1", "t1", { agent: MERGES }, "actor");

    expect(agentRows()).toEqual([[db, "p1", "t1", "actor", "updated", "agent", "Default", "Merges its own work"]]);
  });

  it("leaves the side with no agent empty", async () => {
    setup(null, { _id: MERGES, name: "Merges its own work" });

    await updateTask(db, "p1", "t1", { agent: MERGES }, "actor");

    expect(agentRows()).toEqual([[db, "p1", "t1", "actor", "updated", "agent", "", "Merges its own work"]]);
  });

  it("keeps the id of an agent it cannot find, for the read side to resolve", async () => {
    const GONE = "6ab0f94eadb2609f98d84da9";
    setup(GONE, null);

    await updateTask(db, "p1", "t1", { agent: "" }, "actor");

    expect(agentRows()).toEqual([[db, "p1", "t1", "actor", "updated", "agent", GONE, ""]]);
  });
});

describe("updateTask writing acceptance criteria changes to the history", () => {
  const item = (_id: string, text: string, done = false) => ({ _id, text, done });

  function setup(before: ReturnType<typeof item>[], after: ReturnType<typeof item>[]) {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    const stored = (checklist: ReturnType<typeof item>[]) => ({ _id: "t1", taskNumber: 7, status: "doing", title: "x", checklist });
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored(before)),
      populate: () => ({ lean: () => Promise.resolve(stored(before)) }),
    });
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve(stored(after)) });
  }

  const criterionRows = () =>
    vi.mocked(logActivities).mock.calls.flatMap(([, rows]) => rows).filter((row) => row.action.startsWith("criterion_"));

  it("writes one row per criterion that changed, by the criterion's id", async () => {
    setup(
      [item("a", "Loads"), item("b", "Saves"), item("c", "Old")],
      [item("a", "Loads", true), item("b", "Saves quickly"), item("n", "New")]
    );

    await updateTask(db, "p1", "t1", { checklist: [] }, "actor");

    const row = (action: string, field: string, oldValue: string, newValue: string) =>
      ({ projectId: "p1", taskId: "t1", userId: "actor", action, field, oldValue, newValue });
    expect(criterionRows()).toEqual([
      row("criterion_removed", "c", "Old", ""),
      row("criterion_checked", "a", "", "Loads"),
      row("criterion_edited", "b", "Saves", "Saves quickly"),
      row("criterion_added", "n", "", "New"),
    ]);
  });

  it("covers the acceptanceCriteria text that MCP and the AI send", async () => {
    setup([item("a", "Loads")], [item("x", "Loads", true)]);

    await updateTask(db, "p1", "t1", { acceptanceCriteria: "- [x] Loads" }, "actor");

    expect(criterionRows()).toEqual([
      expect.objectContaining({ action: "criterion_checked", field: "x", newValue: "Loads" }),
    ]);
  });

  // What another writer changed between the read and this write is not this actor's doing
  it("writes nothing about criteria an update left alone", async () => {
    setup([item("a", "Loads")], [item("a", "Loads", true)]);

    await updateTask(db, "p1", "t1", { title: "y" }, "actor");

    expect(criterionRows()).toEqual([]);
  });
});

describe("updateTask rewriting many criteria at once", () => {
  it("writes one row that counts them rather than a row each", async () => {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    const stored = (checklist: unknown[]) => ({ _id: "t1", taskNumber: 7, status: "doing", title: "x", checklist });
    const many = (prefix: string) =>
      Array.from({ length: CRITERION_ROWS_PER_WRITE }, (_, i) => ({ _id: `${prefix}${i}`, text: `${prefix} ${i}`, done: false }));
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored(many("old"))),
      populate: () => ({ lean: () => Promise.resolve(stored(many("old"))) }),
    });
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve(stored(many("new"))) });

    await updateTask(db, "p1", "t1", { acceptanceCriteria: "- rewritten" }, "actor");

    expect(logActivity).toHaveBeenCalledWith(db, "p1", "t1", "actor", "updated", "checklist", "", String(CRITERION_ROWS_PER_WRITE * 2));
    expect(vi.mocked(logActivities).mock.calls.flatMap(([, rows]) => rows).filter((row) => row.action.startsWith("criterion_"))).toEqual([]);
  });

  it("still writes a row each at the limit", async () => {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    const stored = (checklist: unknown[]) => ({ _id: "t1", taskNumber: 7, status: "doing", title: "x", checklist });
    const added = Array.from({ length: CRITERION_ROWS_PER_WRITE }, (_, i) => ({ _id: `n${i}`, text: `new ${i}`, done: false }));
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored([])),
      populate: () => ({ lean: () => Promise.resolve(stored([])) }),
    });
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve(stored(added)) });

    await updateTask(db, "p1", "t1", { checklist: [] }, "actor");

    expect(vi.mocked(logActivities).mock.calls.flatMap(([, rows]) => rows)).toHaveLength(CRITERION_ROWS_PER_WRITE);
  });
});

describe("updateTask when the agent's name cannot be read", () => {
  afterEach(() => agentFindOne.mockReset());

  it("still answers the write it already made, and keeps the id", async () => {
    vi.clearAllMocks();
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(customBoard) });
    const stored = { _id: "t1", taskNumber: 7, status: "doing", title: "x", agent: "6ab0f94eadb2609f98d84da1" };
    findOne.mockReturnValue({
      lean: () => Promise.resolve(stored),
      populate: () => ({ lean: () => Promise.resolve(stored) }),
    });
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve({ ...stored, agent: null }) });
    agentFindOne.mockImplementation(() => ({ lean: () => Promise.reject(new Error("db down")) }));

    const result = await updateTask(db, "p1", "t1", { agent: "" }, "actor");

    expect(result.ok).toBe(true);
    expect(vi.mocked(logActivity).mock.calls.filter((c) => c[5] === "agent")).toEqual([
      [db, "p1", "t1", "actor", "updated", "agent", "6ab0f94eadb2609f98d84da1", ""],
    ]);
  });
});

describe("updateTask writing a project field's change", () => {
  it("marks it as the project's own field, so it is never read as the task's description", async () => {
    vi.clearAllMocks();
    const board = { ...customBoard, customFields: [{ _id: "f1", name: "description", fieldType: "text" }] };
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board) });
    const task = (value: string) => ({ _id: "t1", taskNumber: 7, status: "doing", title: "x", customFieldValues: { f1: value } });
    findOne.mockReturnValue({
      lean: () => Promise.resolve(task("a")),
      populate: () => ({ lean: () => Promise.resolve(task("a")) }),
    });
    findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve(task("b")) });

    await updateTask(db, "p1", "t1", { customFieldValues: { f1: "b" } }, "actor");

    expect(logActivities).toHaveBeenCalledWith(db, [
      expect.objectContaining({ projectId: "p1", field: "description", oldValue: "a", newValue: "b", customField: true }),
    ]);
    expect(logActivity).not.toHaveBeenCalledWith(db, "p1", "t1", "actor", "updated", "description", "a", "b");
  });
});

// BP-871: a board with triage on queues each new task on the task itself, and nothing about triage
// may delay or fail the create
describe("createTask and triage", () => {
  const FIELD = "507f1f77bcf86cd799439099";
  const board = (triageMode: string) => ({
    ...customBoard,
    triageMode,
    categories: [{ name: "bug" }, { name: "user-story" }],
    customFields: [{ _id: FIELD, name: "Size", fieldType: "dropdown", options: [{ id: "s", value: "S" }], archived: false, required: false }],
  });
  const flush = () => new Promise((r) => setTimeout(r, 0));

  beforeEach(() => {
    drainTriage.mockReset();
    projectFindOneAndUpdate.mockResolvedValue({ _id: "p1", taskCounter: 1, key: "BP", ...customBoard });
    taskCreate.mockImplementation(async (doc: Record<string, unknown>) => ({ ...doc, _id: "new" }));
    taskFindById.mockReturnValue({ populate: () => ({ lean: async () => ({ _id: "new" }) }) });
  });

  it("queues a new task, naming what its creator chose so triage leaves it alone", async () => {
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board("suggest")) });
    await createTask(db, "p1", "actor", { title: "x", category: "bug", customFieldValues: { [FIELD]: "s" } });
    expect(taskCreate.mock.calls.at(-1)?.[0].triage).toMatchObject({ state: "pending", mode: "suggest", explicit: ["category", `custom:${FIELD}`], attempts: 0 });
    await flush();
    expect(drainTriage).toHaveBeenCalledWith(db, { taskId: "new", limit: 1 });
  });

  it("queues nothing on a board with triage off", async () => {
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board("off")) });
    await createTask(db, "p1", "actor", { title: "x" });
    expect(taskCreate.mock.calls.at(-1)?.[0].triage).toBeUndefined();
    await flush();
    expect(drainTriage).not.toHaveBeenCalled();
  });

  it("answers before triage has run, and is not failed by it", async () => {
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(board("auto")) });
    drainTriage.mockImplementation(() => new Promise((_resolve, reject) => setTimeout(() => reject(new Error("model down")), 5)));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await createTask(db, "p1", "actor", { title: "x" });
    expect(result.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(errors).toHaveBeenCalledWith("Triage could not start:", expect.any(Error));
    errors.mockRestore();
  });
});

describe("a new task from somebody who may not place or assign it (BP-1184)", () => {
  const boardWithBacklog = {
    columns: [
      { id: "inbox", label: "Inbox", role: "backlog", order: 0 },
      { id: "ready", label: "Ready", role: "approved", order: 1 },
      { id: "doing", label: "Doing", role: "active", order: 2 },
    ],
  };
  const reporter = { _id: "r1", role: "member" } as never;
  const created = () => taskCreate.mock.calls.at(-1)?.[0];

  beforeEach(() => {
    vi.clearAllMocks();
    sprintExists.mockResolvedValue(null);
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve(boardWithBacklog) });
    projectFindOneAndUpdate.mockResolvedValue({ _id: "p1", taskCounter: 1, key: "BP", ...boardWithBacklog });
    taskCreate.mockImplementation(async (doc: Record<string, unknown>) => ({ ...doc, _id: "new" }));
    taskFindById.mockReturnValue({ populate: () => ({ lean: async () => ({ _id: "new" }) }) });
  });

  it("puts a reporter's task in the backlog column, whatever status was sent", async () => {
    permissionsInMock.mockResolvedValue(["project.read", "task.create", "task.comment"]);

    const result = await createTask(db, "p1", "r1", { title: "Login is broken", status: "doing" }, null, reporter);

    expect(result.ok).toBe(true);
    expect(created()?.status).toBe("inbox");
    expect(permissionsInMock).toHaveBeenCalledWith(reporter, "p1");
  });

  it("lets somebody who may edit their own tasks choose the column", async () => {
    permissionsInMock.mockResolvedValue(["project.read", "task.create", "task.edit.own"]);

    await createTask(db, "p1", "r1", { title: "Login is broken", status: "doing" }, null, reporter);

    expect(created()?.status).toBe("doing");
  });

  it("lets somebody who may move tasks choose the column", async () => {
    permissionsInMock.mockResolvedValue(["project.read", "task.create", "task.move"]);

    await createTask(db, "p1", "r1", { title: "Login is broken", status: "doing" }, null, reporter);

    expect(created()?.status).toBe("doing");
  });

  it("refuses an assignee from somebody who may not edit tasks, and spends no task number", async () => {
    permissionsInMock.mockResolvedValue(["project.read", "task.create", "task.move"]);

    const result = await createTask(db, "p1", "r1", { title: "Login is broken", assignee: "alice" }, null, reporter);

    expect(result.ok === false && result.status).toBe(403);
    expect(result.ok === false && result.error).toMatch(/does not let you assign tasks/);
    expect(projectFindOneAndUpdate).not.toHaveBeenCalled();
    expect(taskCreate).not.toHaveBeenCalled();
  });

  it("takes an empty assignee from the same person as no assignee", async () => {
    permissionsInMock.mockResolvedValue(["project.read", "task.create"]);

    const result = await createTask(db, "p1", "r1", { title: "Login is broken", assignee: "" }, null, reporter);

    expect(result.ok).toBe(true);
  });

  it("asks nothing of a caller that names no creator, as the PM's own tools do", async () => {
    await createTask(db, "p1", "pm", { title: "From the PM", status: "doing" });

    expect(created()?.status).toBe("doing");
    expect(permissionsInMock).not.toHaveBeenCalled();
  });
});
