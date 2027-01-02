import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sift from "sift";
import { Types } from "mongoose";

type Doc = Record<string, unknown>;

const store = vi.hoisted(() => ({ tasks: [] as Record<string, unknown>[], logs: [] as Record<string, unknown>[], beforeWrite: null as null | (() => void) }));

const MAYA = new Types.ObjectId();
const OLA = new Types.ObjectId();
const PEOPLE = [
  { _id: MAYA, username: "maya", fullName: "Maya Stone" },
  { _id: OLA, username: "ola", fullName: "Ola Reed" },
];
const FIELDS = [new Types.ObjectId(), new Types.ObjectId()].map((_id, order) => ({ _id, name: ["Size", "Team"][order], fieldType: "text", options: [], order }));
const COLUMNS = [
  { id: "backlog", label: "Backlog", role: "backlog", order: 0 },
  { id: "todo", label: "To Do", role: "approved", order: 1 },
  { id: "doing", label: "Doing", role: "active", order: 2 },
  { id: "pairing", label: "Pairing", role: "active", order: 3 },
  { id: "review", label: "Review", role: "review", order: 4 },
  { id: "done", label: "Done", role: "done", order: 5 },
];

function evaluate(expr: unknown, doc: Doc): unknown {
  if (typeof expr === "string" && expr.startsWith("$")) return expr.slice(1).split(".").reduce<unknown>((at, key) => (at as Doc)?.[key], doc);
  if (!expr || typeof expr !== "object" || Array.isArray(expr) || expr instanceof Date || expr instanceof Types.ObjectId) return expr;
  const [op, args] = Object.entries(expr as Doc)[0];
  if (op === "$literal") return args;
  const list = (Array.isArray(args) ? args : [args]).map((a) => evaluate(a, doc));
  const truthy = (v: unknown) => !(v === false || v === null || v === undefined || v === 0);
  if (op === "$cond") return truthy(list[0]) ? list[1] : list[2];
  if (op === "$ifNull") return list[0] ?? list[1];
  if (op === "$ne") return list[0] !== list[1];
  if (op === "$eq") return list[0] === list[1];
  if (op === "$and") return list.every(truthy);
  throw new Error(`no ${op}`);
}

function put(doc: Doc, path: string, value: unknown) {
  const keys = path.split(".");
  const last = keys.pop()!;
  const at = keys.reduce<Doc>((d, key) => (d[key] ??= {}) as Doc, doc);
  if (value === undefined) delete at[last];
  else at[last] = value;
}

function applied(doc: Doc, update: unknown): void {
  const stages = Array.isArray(update) ? update : [update];
  for (const stage of stages as Record<string, unknown>[]) {
    const set = Object.entries((stage.$set ?? {}) as Doc).map(([k, v]) => [k, Array.isArray(update) ? evaluate(v, doc) : v] as const);
    for (const [k, v] of set) put(doc, k, v);
    for (const k of Array.isArray(stage.$unset) ? (stage.$unset as string[]) : Object.keys((stage.$unset ?? {}) as Doc)) put(doc, k, undefined);
    for (const [k, { $each, $slice }] of Object.entries((stage.$push ?? {}) as Record<string, { $each: unknown[]; $slice: number }>)) put(doc, k, [...((doc[k] as unknown[]) ?? []), ...$each].slice($slice));
  }
}

// What the schema hides, so an answer that carries the hold or its keys would show here
function shown(doc: Doc, projection?: string) {
  const copy = structuredClone(JSON.parse(JSON.stringify(doc))) as Doc;
  const dates = (hold: Doc) => ({ ...hold, takenAt: new Date(hold.takenAt as string), renewedAt: new Date(hold.renewedAt as string) });
  const back = copy.holdTakenBack as Doc | undefined;
  if (!projection?.includes("holdTakenBack")) delete copy.holdTakenBack;
  else if (back) copy.holdTakenBack = { ...back, at: new Date(back.at as string) };
  if (!projection?.includes("hold")) delete copy.hold;
  else if (copy.hold) copy.hold = dates(copy.hold as Doc);
  return { ...copy, toObject: () => copy };
}

const query = (read: (projection?: string) => Doc | null, projection?: string) => {
  let asked = projection;
  const promise = Promise.resolve().then(() => read(asked));
  const chain = { populate: () => chain, lean: () => promise, select: (fields: string) => { asked = fields; return chain; }, then: promise.then.bind(promise), catch: promise.catch.bind(promise) };
  return chain;
};

// Filters compare ids as text, the way Mongo's casting makes them equal
const plain = (value: unknown): unknown => {
  if (value instanceof Types.ObjectId) return String(value);
  if (value instanceof Date || value === null || typeof value !== "object") return value;
  return Array.isArray(value) ? value.map(plain) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
};
const find = (filter: Doc) => store.tasks.find((t) => sift(plain(filter) as never)(plain(t) as never));

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/board-version", () => ({ raiseBoardVersion: vi.fn() }));
vi.mock("@/models/task", async () => ({
  Task: {
    schema: (await vi.importActual<typeof import("@/models/task")>("@/models/task")).Task.schema,
    findOne: (filter: Doc, projection?: string) => query((asked) => { const t = find(filter); return t ? shown(t, asked) : null; }, projection),
    findOneAndUpdate: (filter: Doc, update: unknown) =>
      query(() => {
        const happens = store.beforeWrite;
        store.beforeWrite = null;
        happens?.();
        const t = find(filter);
        if (!t) return null;
        applied(t, update);
        return shown(t);
      }),
    updateOne: vi.fn(async (filter: Doc, update: unknown, _options?: unknown) => {
      const t = find(filter);
      if (t) applied(t, update);
      return { matchedCount: t ? 1 : 0, modifiedCount: t ? 1 : 0 };
    }),
    updateMany: vi.fn(async (filter: Doc, update: unknown) => {
      for (const t of store.tasks.filter((t) => sift(plain(filter) as never)(plain(t) as never))) applied(t, update);
    }),
    find: (filter: Doc) => {
      const matching = async () => store.tasks.filter((t) => sift(plain(filter) as never)(plain(t) as never)).map((t) => shown(t, "hold"));
      return { lean: matching, select: () => ({ lean: matching }) };
    },
    exists: vi.fn(async () => null),
  },
}));
vi.mock("@/models/project", () => ({ Project: { findOne: () => query(() => ({ _id: "p1", key: "BP", name: "Board", columns: COLUMNS, customFields: FIELDS })) } }));
vi.mock("@/models/user", () => ({
  User: {
    findOne: (filter: { _id?: unknown; username?: string }) => {
      const person = PEOPLE.find((p) => String(p._id) === String(filter._id) || p.username === filter.username) ?? null;
      return query(() => person as Doc | null);
    },
    exists: vi.fn(async () => ({ _id: "x" })),
  },
}));
vi.mock("@/models/agent", () => ({ Agent: { findOne: () => ({ lean: async () => ({ name: "Coder", scope: "global", composition: { implementation: [{ key: "write-the-change" }] } }) }) } }));
vi.mock("@/models/worker", () => ({ Worker: { findOne: () => ({ lean: async () => ({ name: "mac" }) }) } }));
vi.mock("@/lib/grants", async (original) => ({ ...(await original<typeof import("@/lib/grants")>()), check: async () => true, canBeAssigned: vi.fn(async () => true), permissionsIn: vi.fn(async () => ["project.read", "task.move"]) }));
vi.mock("@/lib/activity", () => ({
  logActivity: vi.fn(async (_db, _p, _t, user, action, field, oldValue, newValue) => void store.logs.push({ user: String(user), action, field, oldValue, newValue })),
  logActivities: vi.fn(),
}));
const getAuthUser = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({ getAuthUser }));
const planStanding = vi.hoisted(() => vi.fn());
vi.mock("@/lib/task-plan", async (original) => ({ ...(await original<object>()), planStanding }));
vi.mock("@/lib/webhooks", () => ({ dispatchWebhooks: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ dispatchNotifications: vi.fn() }));
vi.mock("@/lib/in-app-notifications", async (original) => ({
  ...(await original<object>()),
  createNotifications: vi.fn(),
  collectRecipients: vi.fn(() => []),
}));

const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const { DEFAULT_ORGANISATION_ID } = await import("@/lib/organisation-field");
const { canBeAssigned, permissionsIn } = await import("@/lib/grants");
const { dispatchWebhooks } = await import("@/lib/webhooks");
const { createNotifications } = await import("@/lib/in-app-notifications");
const { logActivities } = await import("@/lib/activity");
const { holdOnPage, releaseHold, takeTask } = await import("./task-hold-service");
const { raiseBoardVersion } = await import("./board-version");
const { HOLD_LEASE_MS, OR_ANOTHER, PERSON, UNATTENDED, renewHolds } = await import("./task-hold");
const { changeStatus, updateTask } = await import("./task-service");
const { archiveTask } = await import("./task-archive-service");
const { askPerson, questionOf } = await import("./session-questions");
const { answerQuestion } = await import("./task-questions");
const { ALREADY_ANSWERED, SESSION_GONE } = await import("./task-question-record");

const { PATCH } = await import("@/app/api/projects/[projectId]/tasks/[taskId]/status/route");

const db = scopedToDefaultOrganisation();
const T = "64b7f0000000000000000001";
const P = "p1";

const agent = (session: string | null, over: Partial<{ user: string; credential: string; client: string; overMcp: boolean }> = {}) =>
  ({ kind: "connection" as const, user: String(MAYA), credential: "maya-credential", session, client: "Claude Code", overMcp: true, ...over });
const first = agent("session-1");
const second = agent("session-2");
const olas = agent("session-ola", { user: String(OLA), credential: "ola-credential", client: "Codex" });

const task = () => store.tasks[0];
const hold = () => task().hold as (Doc & { from: Doc }) | undefined;
const age = (ms: number) => { hold()!.renewedAt = new Date(Date.now() - ms); };
const takenBy = (who: typeof first) => {
  const now = new Date();
  Object.assign(task(), {
    status: "doing",
    assignee: new Types.ObjectId(who.user),
    assignedBy: new Types.ObjectId(who.user),
    hold: { user: new Types.ObjectId(who.user), client: who.client, sessionHash: who.session, credentialHash: who.credential, takenAt: now, renewedAt: now, from: { status: "todo", assignee: OLA, assignedBy: OLA, pmAssignedFor: null } },
  });
};
const actions = () => store.logs.map((l) => [l.action, l.oldValue, l.newValue]);
const take = (who = first, options = {}) => takeTask(db, P, T, who, options);
const free = (who: Parameters<typeof releaseHold>[4] = first, id = String(MAYA), seen?: Date) => releaseHold(db, P, T, id, who, seen);

let warned: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  store.logs = [];
  store.beforeWrite = null;
  store.tasks = [
    { _id: T, organisation: DEFAULT_ORGANISATION_ID, project: P, taskNumber: 7, title: "a", description: "", status: "todo", assignee: OLA, assignedBy: OLA, pmAssignedFor: null, agent: null, watchers: [], execution: { runId: "" }, archivedAt: null },
  ];
  warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(canBeAssigned).mockResolvedValue(true);
});

describe("taking a task", () => {
  it("sets the hold, the active column and the assignee, and says so in the history", async () => {
    const result = await take();
    expect(result).toMatchObject({ ok: true, hold: { client: "Claude Code", user: { username: "maya" } } });
    expect(task()).toMatchObject({ status: "doing" });
    expect(String(task().assignee)).toBe(String(MAYA));
    expect(String(task().assignedBy)).toBe(String(MAYA));
    expect(hold()).toMatchObject({ sessionHash: "session-1", from: { status: "todo", assignee: OLA, assignedBy: OLA } });
    expect(actions()).toEqual([["hold_taken", "", ""], ["updated", "ola", "maya"], ["status_changed", "todo", "doing"]]);
  });

  it("gives a task two sessions of one connection ask for at once to exactly one, and tells the other who has it", async () => {
    const results = await Promise.all([take(first), take(second)]);
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
    const refused = results.find((r) => !r.ok)!;
    expect(refused).toMatchObject({ status: 409, holdConflict: { client: "Claude Code", user: { username: "maya", fullName: "Maya Stone" } } });
    expect(!refused.ok && refused.error).toMatch(/^BP-7 is held by Maya Stone \(@maya\) through Claude Code since \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \(UTC\), so it was not taken\. .*compare that time with the latest hold\.since you were given.*Later than that, or you never had one: another agent has it now, so stop working on it, .*The same time: .*resume: true/);
    expect(store.logs.filter((l) => l.action === "hold_taken")).toHaveLength(1);
    expect(warned).toHaveBeenCalledWith(expect.stringMatching(/^BP-7 not taken by Claude Code/));
  });

  it("does not offer resume to somebody else's connection", async () => {
    await take();
    const refused = await take(olas);
    expect(!refused.ok && refused.error).not.toMatch(/resume/);
  });

  it("never names a session key, in an answer or in the log", async () => {
    const answers = [await take(), await take(second), await take(olas), await changeStatus(db, P, T, "review", String(OLA), { holdActor: olas })];
    expect(JSON.stringify(answers) + JSON.stringify(warned.mock.calls)).not.toMatch(/session-|-credential|Hash/);
  });

  it("is safe to repeat: the same session keeps its hold, renewed, with one row in the history", async () => {
    expect(await take()).not.toHaveProperty("alreadyHeld");
    const taken = hold()!.takenAt;
    age(60 * 60 * 1000);
    expect(await take()).toMatchObject({ ok: true, alreadyHeld: true });
    expect(hold()!.takenAt).toEqual(taken);
    expect(Date.now() - (hold()!.renewedAt as Date).getTime()).toBeLessThan(5000);
    expect(store.logs.filter((l) => l.field === "hold")).toHaveLength(1);
  });

  it("refuses a second take where no session id tells two agents apart, unless it resumes", async () => {
    const nameless = agent(null);
    await take(nameless);
    expect(await take(nameless)).toMatchObject({ ok: false, status: 409 });
    expect(await take(nameless, { resume: true })).toMatchObject({ ok: true });
  });

  it("lets two takes without a session id through only once, when they race", async () => {
    const results = await Promise.all([take(agent(null)), take(agent(null))]);
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
  });

  it("stays in the active column the task is already in", async () => {
    task().status = "pairing";
    await take();
    expect(task().status).toBe("pairing");
  });

  it.each([
    ["names an agent", () => { task().agent = new Types.ObjectId(); }, /names an agent/],
    ["a worker runs", () => { task().execution = { runId: "r1", workerId: "w1" }; }, /worker machine/],
    ["is archived", () => { task().archivedAt = new Date(); }, /archived/],
    ["is done", () => { task().status = "done"; }, /in a done column/],
  ])("refuses a task that %s", async (_name, arrange, said) => {
    arrange();
    const result = await take();
    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(!result.ok && result.error).toMatch(said);
    expect(!result.ok && result.error).toContain(OR_ANOTHER);
    expect(hold()).toBeUndefined();
    expect(warned).toHaveBeenCalledOnce();
  });

  it.each([
    ["another connection", olas, OR_ANOTHER],
    ["another session of its own", second, "another agent has it now, so stop working on it, and if you were asked for this one, say so; if you were picking, take another."],
  ])("sends %s to another task only when it was picking", async (_who, actor, said) => {
    await take();
    const refused = await take(actor);
    expect(!refused.ok && refused.error).toContain(said);
    expect(!refused.ok && refused.error).not.toMatch(/another task/);
  });

  it("says itself not to swap one task for another", () => {
    expect(OR_ANOTHER).toBe("If you were asked for this one, say so and stop; if you were picking, take another.");
  });

  it.each([
    ["a worker claims it", () => { task().execution = { runId: "r1", workerId: "w1" }; }],
    ["somebody gives it an agent", () => { task().agent = new Types.ObjectId(); }],
    ["somebody archives it", () => { task().archivedAt = new Date(); }],
    ["a person finishes it", () => { task().status = "done"; }],
  ])("loses to %s between the read and the write", async (_name, happens) => {
    store.beforeWrite = happens;
    expect(await take()).toMatchObject({ ok: false, status: 409 });
    expect(hold()).toBeUndefined();
  });

  it("refuses somebody the board does not let hold work", async () => {
    vi.mocked(canBeAssigned).mockResolvedValue(false);
    expect(await take()).toMatchObject({ ok: false, status: 403 });
  });
});

describe("the two hours", () => {
  it.each([
    ["hands it to somebody else", () => updateTask(db, P, T, { assignee: "ola" }, String(OLA), false, null, { holdActor: PERSON })],
    ["names an agent", () => updateTask(db, P, T, { agent: String(new Types.ObjectId()) }, String(OLA), false, null, { holdActor: olas })],
    ["moves it to another active column", () => changeStatus(db, P, T, "pairing", String(OLA), { holdActor: PERSON })],
    ["moves it there from the edit form", () => updateTask(db, P, T, { status: "pairing" }, String(OLA), false, null, { holdActor: PERSON })],
  ])("a hold that ran out is gone once somebody %s, so a late call of its session revives nothing", async (_name, write) => {
    await take();
    age(HOLD_LEASE_MS + 1000);
    expect(await write()).toMatchObject({ ok: true });
    await renewHolds(db, { agentSession: "session-1" } as never);
    expect(hold()).toBeUndefined();
  });

  it("leaves the assignee alone when a person drags the card long after the session went quiet", async () => {
    await take();
    age(3 * 24 * HOLD_LEASE_MS);
    await changeStatus(db, P, T, "todo", String(OLA), { holdActor: PERSON });
    expect(task().status).toBe("todo");
    expect(String(task().assignee)).toBe(String(MAYA));
    expect(hold()).toBeUndefined();
  });

  it("calls it a takeover, not carrying on, when another session of the same connection has it next", async () => {
    await take();
    age(HOLD_LEASE_MS + 1000);
    await take(second);
    expect(store.logs.filter((l) => l.field === "hold").map((l) => [l.action, l.oldValue])).toEqual([["hold_taken", ""], ["hold_taken_over", "maya"]]);
  });

  it("calls it carrying on when the same session starts it again by a move", async () => {
    await take();
    age(HOLD_LEASE_MS + 1000);
    await changeStatus(db, P, T, "doing", String(MAYA), { holdActor: first });
    expect(store.logs.at(-1)).toMatchObject({ action: "hold_resumed" });
  });

  it("is renewed for somebody whose role lets them move only what they created", async () => {
    Object.assign(task(), { createdBy: MAYA, assignee: null });
    await changeStatus(db, P, T, "doing", String(MAYA), { holdActor: first });
    age(60 * 60 * 1000);
    vi.mocked(permissionsIn).mockResolvedValueOnce(["project.read", "task.edit.own"]);
    await renewHolds(db, { _id: MAYA, agentSession: "session-1" } as never);
    expect(Date.now() - (hold()!.renewedAt as Date).getTime()).toBeLessThan(5000);
  });

  it.each([["an agent", olas], ["a sync", UNATTENDED]])("gives the work back to whoever had it when %s returns it to the queue after the hold ran out", async (_name, holdActor) => {
    await take();
    age(HOLD_LEASE_MS + 1000);
    await changeStatus(db, P, T, "todo", String(OLA), { holdActor });
    expect(task().status).toBe("todo");
    expect(String(task().assignee)).toBe(String(OLA));
  });

  it("is left to the session that takes the task over while a person writes on what had run out", async () => {
    await take();
    age(HOLD_LEASE_MS + 1000);
    store.beforeWrite = () => takenBy(olas);
    await updateTask(db, P, T, { agent: String(new Types.ObjectId()) }, String(MAYA), false, null, { holdActor: PERSON });
    expect(task().agent).toBeTruthy();
    expect(hold()).toMatchObject({ sessionHash: "session-ola" });
  });

  it("is not renewed on a board its holder was taken off", async () => {
    await take();
    age(60 * 60 * 1000);
    vi.mocked(permissionsIn).mockResolvedValueOnce(["project.read"]);
    await renewHolds(db, { agentSession: "session-1" } as never);
    expect(Date.now() - (hold()!.renewedAt as Date).getTime()).toBeGreaterThan(59 * 60 * 1000);
  });

  it("keeps a task through 90 minutes of silence and lets it go after 2 hours", async () => {
    await take();
    age(90 * 60 * 1000);
    expect(await take(olas)).toMatchObject({ ok: false, status: 409 });
    age(HOLD_LEASE_MS + 1000);
    expect(await take(olas)).toMatchObject({ ok: true, hold: { client: "Codex" } });
    expect(store.logs.find((l) => l.action === "hold_taken_over")).toMatchObject({ oldValue: "maya", user: String(OLA) });

    const late = await changeStatus(db, P, T, "review", String(MAYA), { holdActor: first });
    expect(late).toMatchObject({ ok: false, status: 409, holdConflict: { client: "Codex", user: { username: "ola" } } });
    expect(!late.ok && late.error).toMatch(/Ola Reed \(@ola\) through Codex.*so stop\.$/);
    expect(task().status).toBe("doing");
  });

  it("gives back what was there before the first of two holders", async () => {
    await take();
    age(HOLD_LEASE_MS + 1000);
    await take(olas);
    await free(olas, String(OLA));
    expect(task().status).toBe("todo");
    expect(String(task().assignee)).toBe(String(OLA));
    expect(String(task().assignedBy)).toBe(String(OLA));
  });

  it("is renewed by any call of the session, and by nobody else's", async () => {
    await take();
    age(60 * 60 * 1000);
    const asked = async (agentSession?: string) => {
      await renewHolds(db, { agentSession } as never);
      return Date.now() - (hold()!.renewedAt as Date).getTime() < 5000;
    };
    expect(await asked()).toBe(false);
    expect(await asked("session-2")).toBe(false);
    expect(await asked("session-1")).toBe(true);
    const { Task } = await import("@/models/task");
    expect(vi.mocked(Task.updateOne).mock.lastCall![2]).toEqual({ timestamps: false });
  });

  it("tells an open board when a session gone quiet is heard again, and not at every renewal (BP-1248)", async () => {
    await take();
    vi.mocked(raiseBoardVersion).mockClear();
    const heard = () => renewHolds(db, { agentSession: "session-1" } as never);
    age(29 * 60 * 1000);
    await heard();
    expect(raiseBoardVersion).not.toHaveBeenCalled();
    age(31 * 60 * 1000);
    await Promise.all([heard(), heard()]);
    await heard();
    expect(vi.mocked(raiseBoardVersion).mock.calls).toEqual([[db, P]]);
  });
});

describe("a session that lost its id", () => {
  it("takes its own task over with resume, and the old session is refused from then on", async () => {
    await take();
    expect(await take(second, { resume: true })).toMatchObject({ ok: true });
    expect(hold()).toMatchObject({ sessionHash: "session-2", from: { status: "todo" } });
    expect(String(hold()!.from.assignee)).toBe(String(OLA));
    expect(store.logs.at(-1)).toMatchObject({ action: "hold_resumed" });
    expect(await changeStatus(db, P, T, "review", String(MAYA), { holdActor: first })).toMatchObject({ ok: false, status: 409 });
  });

  it("cannot resume what another person or another connection of the same person holds", async () => {
    await take();
    expect(await take(olas, { resume: true })).toMatchObject({ ok: false, status: 409 });
    expect(await take(agent("session-3", { credential: "another-token" }), { resume: true })).toMatchObject({ ok: false, status: 409 });
  });

  it.each([[true], [false]])("carries on with a task that came to name an agent, and may give it back (resumed first: %s)", async (resumed) => {
    await take();
    task().agent = new Types.ObjectId();
    const who = resumed ? second : first;
    expect(await take(who, { resume: resumed })).toMatchObject({ ok: true });
    expect(await free(who)).toMatchObject({ ok: true });
    expect(task()).toMatchObject({ status: "todo", assignedBy: null });
  });

  it("loses to somebody who takes the task over between the read and the write of its resume", async () => {
    await take();
    store.beforeWrite = () => takenBy(olas);
    expect(await take(second, { resume: true })).toMatchObject({ ok: false, status: 409, holdConflict: { client: "Codex" } });
    expect(hold()).toMatchObject({ sessionHash: "session-ola" });
  });

  it("is taken over by one of two that resume at once", async () => {
    await take();
    const results = await Promise.all([take(second, { resume: true }), take(agent("session-3"), { resume: true })]);
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
  });
});

describe("giving a task back", () => {
  it("returns the column, the assignee and who assigned it", async () => {
    await take();
    store.logs = [];
    expect(await free()).toMatchObject({ ok: true, hold: null });
    expect(task()).toMatchObject({ status: "todo" });
    expect(hold()).toBeUndefined();
    expect(String(task().assignee)).toBe(String(OLA));
    expect(String(task().assignedBy)).toBe(String(OLA));
    expect(actions()).toEqual([["hold_released", "", ""], ["updated", "maya", "ola"], ["status_changed", "doing", "todo"]]);
  });

  it("does not give back what another session took between the read and the write", async () => {
    await take();
    store.beforeWrite = () => takenBy(second);
    expect(await free()).toMatchObject({ ok: false, status: 409, holdConflict: { client: "Claude Code" } });
    expect(task().status).toBe("doing");
    expect(hold()).toMatchObject({ sessionHash: "session-2" });
  });

  it("does not start the holder's machine when the task came to name an agent", async () => {
    Object.assign(task(), { assignee: MAYA, assignedBy: MAYA });
    await take();
    task().agent = new Types.ObjectId();
    await free();
    expect(task()).toMatchObject({ status: "todo", assignedBy: null, pmAssignedFor: null });
  });

  it("leaves an assignee somebody chose meanwhile", async () => {
    task().assignee = null;
    await take();
    Object.assign(task(), { assignee: OLA, assignedBy: OLA });
    await free();
    expect(String(task().assignee)).toBe(String(OLA));
  });

  it("returns a task that was already active to the approved column", async () => {
    task().status = "doing";
    await take();
    await free();
    expect(task().status).toBe("todo");
  });

  it.each([["active", "doing"], ["done", "done"]])("goes to the approved column when the one it came from is %s by now", async (_role, from) => {
    await take();
    hold()!.from.status = from;
    expect(await holdOnPage(db, P, task() as never)).toMatchObject({ back: { column: "To Do", assignee: { username: "ola", fullName: "Ola Reed" } } });
    await free();
    expect(task().status).toBe("todo");
  });

  it.each([[119, false], [121, true]])("says on the page whether another session may take it (%i minutes silent)", async (minutes, over) => {
    await take();
    age(minutes * 60_000);
    expect(await holdOnPage(db, P, task() as never)).toMatchObject({ quiet: true, over });
  });

  it("does not touch a worker's run, should a task ever carry both", async () => {
    await take();
    Object.assign(task(), { execution: { runId: "r1", phase: "agent" } });
    expect(await free(PERSON, String(OLA))).toMatchObject({ ok: false, status: 409, error: "A worker machine is running BP-7, so the hold on it was not ended. Take the task off the machine first." });
    expect(await free()).toMatchObject({ ok: false, status: 409, error: "A worker machine is running BP-7, so the hold on it was not ended." });
    expect(task()).toMatchObject({ status: "doing", execution: { runId: "r1", phase: "agent" } });
  });

  it("is not done to a hold the person never saw", async () => {
    await take();
    const seen = hold()!.takenAt as Date;
    takenBy(olas);
    hold()!.takenAt = new Date(seen.getTime() + 1);
    const refused = await free(PERSON, String(OLA), seen);
    expect(refused).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/^BP-7 was not taken back: .* Ola Reed \(@ola\) has held it through Codex since/), holdConflict: { client: "Codex" } });
    expect(hold()).toMatchObject({ sessionHash: "session-ola" });
    expect(actions().map(([a]) => a)).not.toContain("hold_taken_back");
    expect(await free(PERSON, String(OLA), hold()!.takenAt as Date)).toMatchObject({ ok: true });
  });

  it("is not done to a hold somebody takes between the read and the write", async () => {
    await take();
    const seen = hold()!.takenAt as Date;
    store.beforeWrite = () => { takenBy(olas); hold()!.takenAt = new Date(seen.getTime() + 1); };
    expect(await free(PERSON, String(OLA), seen)).toMatchObject({ ok: false, status: 409, holdConflict: { client: "Codex" } });
    expect(hold()).toMatchObject({ sessionHash: "session-ola" });
  });

  it("is not done to the same session's next hold, taken between the read and the write", async () => {
    await take();
    const seen = hold()!.takenAt as Date;
    store.beforeWrite = () => { hold()!.takenAt = new Date(seen.getTime() + 1); };
    expect(await free(PERSON, String(OLA), seen)).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/^BP-7 was not taken back/) });
    expect(hold()).toMatchObject({ sessionHash: "session-1" });
  });

  it("is refused to another session and to the PM, and done by a person in the app", async () => {
    await take();
    expect(await free(second)).toMatchObject({ ok: false, status: 409 });
    expect(await free(UNATTENDED)).toMatchObject({ ok: false, status: 409 });
    expect(await free(PERSON, String(OLA))).toMatchObject({ ok: true });
    expect(store.logs.find((l) => l.action === "hold_taken_back")).toMatchObject({ user: String(OLA), oldValue: "maya" });
  });

  it("says so when nobody holds the task", async () => {
    expect(await free()).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("nothing to give back") });
    expect(await free(PERSON, String(OLA))).toMatchObject({ ok: false, status: 409, error: "No agent session holds BP-7 any more." });
  });
});

describe("the other writers", () => {
  beforeEach(async () => {
    await take();
    store.logs = [];
  });

  it.each([
    ["another session", second],
    ["another person's agent", olas],
    ["the PM agent, a sync or a worker", undefined],
  ])("%s cannot move, reassign, hand over or archive a held task", async (_name, holdActor) => {
    const refused = { ok: false, status: 409, holdConflict: { client: "Claude Code" } };
    expect(await changeStatus(db, P, T, "review", "x", { holdActor })).toMatchObject(refused);
    expect(await changeStatus(db, P, T, "review", "x", { holdActor, force: true })).toMatchObject(refused);
    expect(await updateTask(db, P, T, { status: "review" }, "x", false, null, { holdActor })).toMatchObject(refused);
    expect(await updateTask(db, P, T, { assignee: "ola" }, "x", false, null, { holdActor })).toMatchObject(refused);
    expect(await archiveTask(db, P, T, "x", false, holdActor)).toMatchObject(refused);
    expect(task()).toMatchObject({ status: "doing", archivedAt: null });
    expect(store.logs).toEqual([]);
  });

  it("anybody may still change what the hold does not cover, or echo what is stored", async () => {
    expect(await updateTask(db, P, T, { title: "b", assignee: "maya" }, "x", false, null, { holdActor: agent("session-9", { overMcp: false }) })).toMatchObject({ ok: true });
    expect(task().title).toBe("b");
    expect(hold()).toBeDefined();
  });

  it.each([["changeStatus"], ["updateTask"]])("a person in the app is never blocked, and the hold ends when the task leaves the active column (%s)", async (how) => {
    const moved = how === "changeStatus"
      ? await changeStatus(db, P, T, "review", String(OLA), { holdActor: PERSON })
      : await updateTask(db, P, T, { status: "review" }, String(OLA), false, null, { holdActor: PERSON });
    expect(moved).toMatchObject({ ok: true });
    expect(task().status).toBe("review");
    expect(hold()).toBeUndefined();
    expect(String(task().assignee)).toBe(String(MAYA));
  });

  it.each([["changeStatus"], ["updateTask"]])("the previous assignee comes back when the task goes back to the queue (%s)", async (how) => {
    if (how === "changeStatus") await changeStatus(db, P, T, "todo", String(MAYA), { holdActor: first });
    else await updateTask(db, P, T, { status: "todo" }, String(MAYA), false, null, { holdActor: first });
    expect(task().status).toBe("todo");
    expect(String(task().assignee)).toBe(String(OLA));
    expect(store.logs).toContainEqual(expect.objectContaining({ field: "assignee", oldValue: "maya", newValue: "ola" }));
  });

  it.each([
    ["changeStatus", () => changeStatus(db, P, T, "review", String(MAYA), { holdActor: first })],
    ["updateTask", () => updateTask(db, P, T, { assignee: "ola" }, String(MAYA), false, null, { holdActor: first })],
  ])("the write itself is refused when another session takes the task over after the read (%s)", async (_how, write) => {
    store.beforeWrite = () => Object.assign(hold()!, { sessionHash: "session-ola", credentialHash: "ola-credential", user: OLA, client: "Codex" });
    expect(await write()).toMatchObject({ ok: false, status: 409, holdConflict: { client: "Codex" } });
    expect(task().status).toBe("doing");
    expect(String(task().assignee)).toBe(String(MAYA));
  });

  it("says in the history who it went back to when the edit form sends the whole task, and says it once", async () => {
    await updateTask(db, P, T, { title: "a", assignee: "maya", status: "todo" }, String(OLA), false, null, { holdActor: PERSON });
    expect(String(task().assignee)).toBe(String(OLA));
    expect(store.logs.filter((l) => l.field === "assignee")).toEqual([expect.objectContaining({ oldValue: "maya", newValue: "ola" })]);
  });

  it("an assignee named in the move back to the queue wins over the one from before the hold", async () => {
    const KUBA = { _id: new Types.ObjectId(), username: "kuba", fullName: "Kuba" };
    PEOPLE.push(KUBA);
    await updateTask(db, P, T, { status: "todo", assignee: "kuba" }, String(OLA), false, null, { holdActor: PERSON });
    PEOPLE.pop();
    expect(task().status).toBe("todo");
    expect(String(task().assignee)).toBe(String(KUBA._id));
  });

  it("gives the work back to nobody when the board no longer lets its last assignee hold any", async () => {
    vi.mocked(canBeAssigned).mockResolvedValue(false);
    await changeStatus(db, P, T, "todo", String(MAYA), { holdActor: first });
    expect(task()).toMatchObject({ status: "todo", assignee: null, assignedBy: null });
  });

  it.each([
    ["the holder gives it to somebody else", first, "ola"],
    ["a person gives it to somebody else", PERSON, "ola"],
    ["a person takes it off everybody", PERSON, ""],
  ])("the hold ends when %s, and the next agent is not held up", async (_name, holdActor, assignee) => {
    expect(await updateTask(db, P, T, { assignee }, String(MAYA), false, null, { holdActor })).toMatchObject({ ok: true });
    expect(hold()).toBeUndefined();
    expect(await changeStatus(db, P, T, "review", String(OLA), { holdActor: olas })).toMatchObject({ ok: true });
  });

  it("the hold stays when the task is given to the one who holds it", async () => {
    task().assignee = OLA;
    await updateTask(db, P, T, { assignee: "maya" }, String(OLA), false, null, { holdActor: PERSON });
    expect(hold()).toBeDefined();
  });

  it("archiving loses to a session that takes the task over between its read and its write", async () => {
    store.beforeWrite = () => takenBy(olas);
    expect(await archiveTask(db, P, T, String(MAYA), false, first)).toMatchObject({ ok: false, status: 409, holdConflict: { client: "Codex" } });
    expect(task().archivedAt).toBeNull();
  });

  it("the hold stays when the task moves between two active columns", async () => {
    await changeStatus(db, P, T, "pairing", String(OLA), { holdActor: PERSON });
    expect(hold()).toBeDefined();
  });

  it("the holder moves its own task and the hold ends", async () => {
    expect(await changeStatus(db, P, T, "review", String(MAYA), { holdActor: first })).toMatchObject({ ok: true });
    expect(hold()).toBeUndefined();
  });

  it("archiving by the holder ends the hold", async () => {
    expect(await archiveTask(db, P, T, String(MAYA), false, first)).toMatchObject({ ok: true });
    expect(hold()).toBeUndefined();
  });
});

describe("a value sent back unchanged while a session takes the task", () => {
  beforeEach(() => {
    store.beforeWrite = () => takenBy(first);
    vi.mocked(dispatchWebhooks).mockClear();
    vi.mocked(createNotifications).mockClear();
  });
  const untouched = () => {
    expect(task().status).toBe("doing");
    expect(String(task().assignee)).toBe(String(MAYA));
    expect(hold()).toMatchObject({ sessionHash: "session-1" });
  };

  it.each([
    ["the PM agent", UNATTENDED],
    ["an MCP session", olas],
    ["an API token", agent(null, { overMcp: false, credential: "token" })],
  ])("%s does not move it back, and is told who has it", async (_name, holdActor) => {
    expect(await changeStatus(db, P, T, "todo", "x", { holdActor })).toMatchObject({ ok: false, status: 409, holdConflict: { client: "Claude Code" } });
    untouched();
  });

  it("a person does not either, and sees where it is", async () => {
    expect(await changeStatus(db, P, T, "todo", String(OLA), { holdActor: PERSON })).toMatchObject({ ok: true, data: { status: "doing" } });
    untouched();
  });

  it.each([
    ["the PM agent", UNATTENDED],
    ["an MCP session", olas],
    ["a person", PERSON],
  ])("%s edits the title without the rest of the form undoing the take", async (_name, holdActor) => {
    expect(await updateTask(db, P, T, { title: "b", status: "todo", assignee: "ola", agent: "" }, "x", false, null, { holdActor })).toMatchObject({ ok: true });
    expect(task().title).toBe("b");
    untouched();
    expect(store.logs.filter((l) => l.field !== "title")).toEqual([]);
    expect(dispatchWebhooks).not.toHaveBeenCalledWith(expect.anything(), P, "status_changed", expect.anything());
    expect(createNotifications).not.toHaveBeenCalled();
  });
});

describe("a person whose write loses to somebody else's", () => {
  const edit = (body: Doc) => updateTask(db, P, T, body, String(OLA), false, null, { holdActor: PERSON });

  it.each([["changeStatus"], ["updateTask"]])("has it decided again on what is there now (%s)", async (how) => {
    store.beforeWrite = () => takenBy(first);
    const result = how === "changeStatus" ? await changeStatus(db, P, T, "review", String(OLA), { holdActor: PERSON }) : await edit({ title: "b", status: "review" });
    expect(result).toMatchObject({ ok: true, data: { status: "review" } });
    expect(hold()).toBeUndefined();
    if (how === "updateTask") expect(task().title).toBe("b");
  });

  it("is the only one it is decided again for: an agent does not move a task on from where a person put it", async () => {
    store.beforeWrite = () => { task().status = "done"; };
    expect(await changeStatus(db, P, T, "review", "pm", { holdActor: UNATTENDED })).toMatchObject({ ok: true, data: { status: "done" } });
    expect(task().status).toBe("done");
  });

  it("does not write over the change what the form only sent back", async () => {
    store.beforeWrite = () => takenBy(first);
    await edit({ title: "b", status: "review", assignee: "ola" });
    expect(String(task().assignee)).toBe(String(MAYA));
  });

  it("keeps the rest of the edit when it loses twice, and shows where the task is", async () => {
    store.beforeWrite = () => {
      takenBy(first);
      store.beforeWrite = () => { task().status = "pairing"; };
    };
    expect(await edit({ title: "b", status: "review", order: 3 })).toMatchObject({ ok: true, data: { status: "pairing", title: "b" } });
    expect(task()).not.toHaveProperty("order");
    expect(store.logs.map((l) => l.field)).toEqual(["title"]);
  });

  it("is told where the task is when a move that loses twice was all there was", async () => {
    store.beforeWrite = () => {
      takenBy(first);
      store.beforeWrite = () => { task().status = "pairing"; };
    };
    expect(await changeStatus(db, P, T, "review", String(OLA), { holdActor: PERSON })).toMatchObject({ ok: true, data: { status: "pairing" } });
  });
});

describe("a person whose role moves only some tasks, when an agent takes the one they move", () => {
  const moveThroughTheRoute = (permissions: string[], meanwhile = () => takenBy(first)) => {
    vi.mocked(permissionsIn).mockResolvedValue(["project.read", ...permissions] as never);
    getAuthUser.mockResolvedValue({ _id: OLA, username: "ola", role: "member", organisation: DEFAULT_ORGANISATION_ID, viaMachineCredential: false });
    store.beforeWrite = meanwhile;
    const request = new Request(`https://app.example.com/api/projects/${P}/tasks/${T}/status`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "review" }) });
    return PATCH(request, { params: Promise.resolve({ projectId: P, taskId: T }) });
  };
  afterEach(() => void vi.mocked(permissionsIn).mockResolvedValue(["project.read", "task.move"]));

  it("is refused once the task is no longer theirs, and the agent keeps it", async () => {
    const response = await moveThroughTheRoute(["task.edit.assigned"]);
    expect([response.status, (await response.json()).error]).toEqual([403, "This task is no longer assigned to you, so it was not changed."]);
    expect(task().status).toBe("doing");
    expect(hold()).toMatchObject({ sessionHash: "session-1" });
  });

  it("is refused too when somebody only reassigned it", async () => {
    expect((await moveThroughTheRoute(["task.edit.assigned"], () => { task().assignee = MAYA; })).status).toBe(403);
    expect(task().status).toBe("todo");
  });

  it.each([["task.edit.own"], ["task.move"]])("still moves it with %s, which does not depend on the assignee", async (permission) => {
    task().createdBy = OLA;
    expect((await moveThroughTheRoute([permission])).status).toBe(200);
    expect(task().status).toBe("review");
    expect(hold()).toBeUndefined();
  });
});

describe("a person assigning a free task while an agent takes it", () => {
  const assign = (username: string) => updateTask(db, P, T, { assignee: username }, String(OLA), false, null, { holdActor: PERSON });
  beforeEach(() => {
    task().assignee = null;
    store.beforeWrite = () => takenBy(first);
  });

  it("leaves the hold of the one they assign it to", async () => {
    expect(await assign("maya")).toMatchObject({ ok: true });
    expect(hold()).toMatchObject({ sessionHash: "session-1" });
  });

  it("ends the hold when they give it to somebody else, as on any held task", async () => {
    expect(await assign("ola")).toMatchObject({ ok: true });
    expect(String(task().assignee)).toBe(String(OLA));
    expect(hold()).toBeUndefined();
  });
});

describe("a session whose task a person took back", () => {
  const takenBack = async () => {
    await take();
    expect(await free(PERSON as never, String(OLA))).toMatchObject({ ok: true });
  };
  const told = (result: unknown) =>
    expect(result).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/^Ola Reed \(@ola\) took BP-7 back from this session at .*Z \(UTC\), .* no longer yours/) });

  it.each([["changeStatus"], ["updateTask"]])("has its next move refused, and is told who did it (%s)", async (how) => {
    await takenBack();
    const move = (status: string) =>
      how === "changeStatus"
        ? changeStatus(db, P, T, status, String(MAYA), { holdActor: first })
        : updateTask(db, P, T, { status }, String(MAYA), false, null, { holdActor: first });
    told(await move("review"));
    told(await move("doing"));
    expect(task().status).toBe("todo");
  });

  it("is told too when it reassigns the task, gives it back or takes it, and may take it once it knows", async () => {
    await takenBack();
    told(await take());
    told(await updateTask(db, P, T, { assignee: "maya" }, String(MAYA), false, null, { holdActor: first }));
    told(await free());
    expect(await take()).toMatchObject({ ok: true });
    expect(await changeStatus(db, P, T, "review", String(MAYA), { holdActor: first })).toMatchObject({ ok: true });
    expect(await changeStatus(db, P, T, "done", String(MAYA), { holdActor: first })).toMatchObject({ ok: true });
  });

  it("is told when the person takes it between its read and its write", async () => {
    await take();
    store.beforeWrite = () => {
      const held = hold()!;
      Object.assign(task(), { status: "todo", holdTakenBack: { by: OLA, at: new Date(), sessionHash: held.sessionHash, credentialHash: held.credentialHash, told: false } });
      delete task().hold;
    };
    told(await changeStatus(db, P, T, "review", String(MAYA), { holdActor: first }));
  });

  it("is told when it only names another assignee as the person takes it", async () => {
    await take();
    store.beforeWrite = () => {
      const held = hold()!;
      task().holdTakenBack = { by: OLA, at: new Date(), sessionHash: held.sessionHash, credentialHash: held.credentialHash, told: false };
      delete task().hold;
    };
    told(await updateTask(db, P, T, { assignee: "ola" }, String(MAYA), false, null, { holdActor: first }));
    expect(String(task().assignee)).toBe(String(MAYA));
  });

  it("with no session id is known by its credential, so another person's nameless connection is not stopped", async () => {
    await take(agent(null));
    await free(PERSON as never, String(OLA));
    const olasNameless = agent(null, { user: String(OLA), credential: "ola-credential" });
    expect(await changeStatus(db, P, T, "review", String(OLA), { holdActor: olasNameless })).toMatchObject({ ok: true });
    Object.assign(task(), { status: "todo" });
    told(await changeStatus(db, P, T, "review", String(MAYA), { holdActor: agent(null) }));
    Object.assign(task(), { status: "todo", holdTakenBack: { ...(task().holdTakenBack as Doc), told: false } });
    expect(await take(olasNameless)).toMatchObject({ ok: true });
  });

  const toldOfAnother = (result: unknown) =>
    expect(result).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/^Ola Reed \(@ola\) took BP-7 back from another session of your connection .* If not, and you were asked for this task, send the same call again; if you were picking, take another\.$/) });

  it.each([["take_task"], ["a move"], ["an edit"]])("is told once after a reconnect too, whoever that new session is, and then %s goes through", async (how) => {
    await takenBack();
    const call = () =>
      how === "take_task" ? take(second)
      : how === "a move" ? changeStatus(db, P, T, "review", String(MAYA), { holdActor: second })
      : updateTask(db, P, T, { status: "review" }, String(MAYA), false, null, { holdActor: second });
    toldOfAnother(await call());
    expect(task().status).toBe("todo");
    expect(await call()).toMatchObject({ ok: true });
  });

  it("tells the next session as well when the one it was taken from knows already", async () => {
    await takenBack();
    told(await take());
    toldOfAnother(await take(second));
    expect(await take(second)).toMatchObject({ ok: true });
  });

  it("is still told itself when another session of its connection was told first", async () => {
    await takenBack();
    toldOfAnother(await take(second));
    told(await take());
    expect(await take()).toMatchObject({ ok: true });
  });

  it.each([["another session of its connection", second], ["another person's agent", olas]])("is still told when %s took the task and gave it back meanwhile", async (_who, actor) => {
    await takenBack();
    if (actor === second) toldOfAnother(await take(actor));
    expect(await take(actor)).toMatchObject({ ok: true });
    expect(await releaseHold(db, P, T, String(actor.user), actor)).toMatchObject({ ok: true });
    told(await changeStatus(db, P, T, "review", String(MAYA), { holdActor: first }));
    expect(await take()).toMatchObject({ ok: true });
    expect(task().holdTakenBack).toBeUndefined();
  });

  it("is not in another connection's way, nor a person's, nor in its own a day later", async () => {
    await takenBack();
    const back = { ...(task().holdTakenBack as Doc) };
    for (const actor of [olas, PERSON]) {
      Object.assign(task(), { status: "todo", holdTakenBack: back });
      delete task().hold;
      expect(await changeStatus(db, P, T, "review", "x", { holdActor: actor })).toMatchObject({ ok: true });
    }
    Object.assign(task(), { status: "todo", holdTakenBack: { ...back, at: new Date(Date.now() - 25 * 60 * 60 * 1000) } });
    expect(await changeStatus(db, P, T, "review", String(MAYA), { holdActor: first })).toMatchObject({ ok: true });
  });

  it.each([["itself", first], ["another session of its connection", second], ["a nameless one", agent(null)]])("is not told a day later (%s)", async (_who, actor) => {
    await takenBack();
    Object.assign(task().holdTakenBack as Doc, { at: new Date(Date.now() - 25 * 60 * 60 * 1000) });
    expect(task().holdTakenBack).toMatchObject({ told: false, toldAnother: false });
    expect(await take(actor)).toMatchObject({ ok: true });
  });

  it("is sent to a person, not from one tool to the other, when the task is done by now", async () => {
    await takenBack();
    task().status = "done";
    told(await take());
    const refused = await take();
    expect(refused).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("a person has to move it out of that column in the app") });
    expect((refused as { error: string }).error).not.toContain("change_task_status");
    expect(await take(olas)).toMatchObject({ ok: false, error: expect.stringContaining("change_task_status") });
  });

  it("is remembered with whose session it was, so erasing that account forgets it", async () => {
    await takenBack();
    expect(String((task().holdTakenBack as Doc).user)).toBe(String(MAYA));
  });

  it("is not made of a session that gave its task back itself", async () => {
    await take();
    await free();
    expect(task().holdTakenBack).toBeUndefined();
  });
});

describe("the history of an update", () => {
  it("leaves out what somebody else changed meanwhile and this one did not send", async () => {
    store.beforeWrite = () => Object.assign(task(), { title: "theirs", priority: "high", customFieldValues: { [String(FIELDS[1]._id)]: "theirs" } });
    await updateTask(db, P, T, { assignee: "maya", customFieldChanges: { [String(FIELDS[0]._id)]: { from: "", to: "L" } } }, String(OLA), false, null, { holdActor: PERSON });
    expect(store.logs.filter((l) => l.field !== "assignee")).toEqual([]);
    expect(vi.mocked(logActivities).mock.lastCall![1].map((l) => l.field)).toEqual(["Size"]);
  });
});

describe("a task that is somebody else's", () => {
  const LEAD = first;
  const move = (how: string, who = LEAD) =>
    how === "changeStatus"
      ? changeStatus(db, P, T, "doing", who.user, { holdActor: who })
      : updateTask(db, P, T, { status: "doing" }, who.user, false, null, { holdActor: who });

  it.each([["changeStatus"], ["updateTask"]])("is moved by another person's agent and not taken, and its own agent takes it (%s)", async (how) => {
    const moved = await move(how);
    expect(moved).toMatchObject({ ok: true, notice: expect.stringMatching(/^BP-7 is assigned to Ola Reed \(@ola\), so nothing holds it for this session\. If you moved it for them, nothing more is needed\. To work on it yourself, call take_task: assigning it to yourself does not hold it\.$/) });
    expect(moved).not.toHaveProperty("hold");
    expect(task().status).toBe("doing");
    expect(String(task().assignee)).toBe(String(OLA));
    expect(hold()).toBeUndefined();
    expect(await move(how, olas)).toMatchObject({ ok: true, hold: { client: "Codex" } });
  });

  it("is still taken on purpose with take_task", async () => {
    expect(await take(LEAD)).toMatchObject({ ok: true });
  });

  it.each([["changeStatus"], ["updateTask"]])("is not taken when it becomes so between the read and the write (%s)", async (how) => {
    task().assignee = null;
    store.beforeWrite = () => { task().assignee = OLA; };
    expect(await move(how)).toMatchObject({ ok: false, status: 409 });
    expect(hold()).toBeUndefined();
  });

  it.each([[true], [false]])("loses a hold of another once an agent names its assignee, unchanged or not (over MCP: %s)", async (overMcp) => {
    await take(LEAD);
    task().assignee = OLA;
    expect(await updateTask(db, P, T, { assignee: "ola" }, LEAD.user, false, null, { holdActor: agent("session-1", { overMcp }) })).toMatchObject({ ok: true });
    expect(!hold()).toBe(overMcp);
  });
});

describe("a skill from before take_task, which moves the task and then assigns it to its own person", () => {
  const nameless = agent(null);

  it.each([
    ["nobody's", "a session id", null, first, { client: "Claude Code", sessionHash: "session-1" }],
    ["nobody's", "no session id", null, nameless, { client: "Claude Code", sessionHash: null }],
    ["its person's own", "a session id", MAYA, first, { client: "Claude Code", sessionHash: "session-1" }],
    ["its person's own", "no session id", MAYA, nameless, { client: "Claude Code", sessionHash: null }],
    ["somebody else's", "a session id", OLA, first, undefined],
    ["somebody else's", "no session id", OLA, nameless, undefined],
  ])("on a task that is %s, by a client with %s, is refused nothing, and the hold is the move's or none", async (_whose, _client, assignee, who, held) => {
    task().assignee = assignee;
    const moved = await changeStatus(db, P, T, "doing", who.user, { holdActor: who });
    expect(moved).toMatchObject({ ok: true });
    const since = hold()?.takenAt;

    const assigned = await updateTask(db, P, T, { assignee: "maya" }, who.user, false, null, { holdActor: who });
    expect(assigned).toMatchObject({ ok: true });
    expect(assigned).not.toHaveProperty("hold");
    expect(String(task().assignee)).toBe(String(MAYA));
    if (held) expect(hold()).toMatchObject({ ...held, takenAt: since });
    else expect(hold()).toBeUndefined();

    expect(await takeTask(db, P, T, olas)).toMatchObject({ ok: !held });
    if (held) expect(await changeStatus(db, P, T, "review", who.user, { holdActor: who })).toMatchObject({ ok: true });
  });
});

describe("what a move or an edit over MCP does with the hold", () => {
  const nameless = agent(null);
  const edit = (body: Doc, who: typeof nameless = first) => updateTask(db, P, T, body, who.user, false, null, { holdActor: who });

  it("stores the new hold when its person's task moves between active columns over an expired one", async () => {
    await take(second);
    age(HOLD_LEASE_MS + 1000);
    const moved = await changeStatus(db, P, T, "pairing", String(MAYA), { holdActor: first });
    expect(hold()).toMatchObject({ sessionHash: "session-1" });
    expect(moved).toMatchObject({ ok: true, hold: { since: (hold()!.takenAt as Date).toISOString() } });
  });

  it("is refused naming an assignee again over an expired hold when another session takes the task meanwhile", async () => {
    await take(first);
    age(HOLD_LEASE_MS + 1000);
    task().assignee = OLA;
    store.beforeWrite = () => takenBy(olas);
    expect(await edit({ assignee: "ola" })).toMatchObject({ ok: false, status: 409 });
    expect(hold()).toMatchObject({ sessionHash: "session-ola" });
  });

  it("leaves a new hold alone when it only changes the title over an expired one", async () => {
    await take(first);
    age(HOLD_LEASE_MS + 1000);
    store.beforeWrite = () => takenBy(olas);
    expect(await edit({ title: "b" })).toMatchObject({ ok: true });
    expect(task().title).toBe("b");
    expect(hold()).toMatchObject({ sessionHash: "session-ola" });
  });

  it("does not answer with a hold the same edit ended by giving the task away", async () => {
    await take(first);
    const given = await edit({ status: "doing", assignee: "ola" });
    expect(given).toMatchObject({ ok: true });
    expect(given).not.toHaveProperty("hold");
    expect(hold()).toBeUndefined();
  });

  it("lets a client with no session id move its own task to another active column, and keeps its hold", async () => {
    await take(nameless);
    const { takenAt } = hold()!;
    expect(await changeStatus(db, P, T, "pairing", nameless.user, { holdActor: nameless })).toMatchObject({ ok: true });
    expect(hold()).toMatchObject({ sessionHash: null, takenAt });
  });

  it("holds nothing when the same edit takes the assignee off", async () => {
    expect(await edit({ status: "doing", assignee: "" })).toMatchObject({ ok: true, notice: expect.stringContaining("is assigned to nobody") });
    expect(task()).toMatchObject({ status: "doing", assignee: null });
    expect(hold()).toBeUndefined();
  });

  it("is not in the way of another session that sends back the assignee of a held task", async () => {
    await take(first);
    task().assignee = OLA;
    expect(await edit({ title: "b", assignee: "ola" }, olas)).toMatchObject({ ok: true });
    expect(hold()).toMatchObject({ sessionHash: "session-1" });
  });

  it("gives a started task two agents on one nameless connection start at once to the first", async () => {
    Object.assign(task(), { status: "doing", assignee: MAYA });
    let since: unknown;
    store.beforeWrite = () => { takenBy(nameless); since = hold()!.takenAt = new Date(Date.now() - 1000); };
    expect(await changeStatus(db, P, T, "doing", nameless.user, { holdActor: nameless })).toMatchObject({ ok: false, status: 409 });
    expect(hold()!.takenAt).toEqual(since);
  });

  it.each([["todo"], ["backlog"]])("gives the task back to whoever had it when its session moves it to %s", async (column) => {
    await take();
    expect(await changeStatus(db, P, T, column, String(MAYA), { holdActor: first })).toMatchObject({ ok: true });
    expect(String(task().assignee)).toBe(String(OLA));
    expect(hold()).toBeUndefined();
  });
});

describe("an agent sent back unchanged while somebody names another", () => {
  it("stays as it was named, and is nobody else's entry in the history", async () => {
    const named = new Types.ObjectId();
    store.beforeWrite = () => { task().agent = named; };
    await updateTask(db, P, T, { title: "b", agent: "" }, String(OLA), false, null, { holdActor: PERSON });
    expect(task().agent).toBe(named);
    expect(store.logs.map((l) => l.field)).toEqual(["title"]);
  });
});

describe("a skill that still starts a task by moving it", () => {
  beforeEach(() => { task().assignee = null; });

  it.each([["changeStatus"], ["updateTask"]])("is told when it took the task, in the words a refusal uses later (%s)", async (how) => {
    const started = await moveBy(first, how);
    const since = (hold()!.takenAt as Date).toISOString();
    expect(started).toMatchObject({ ok: true, hold: { since } });
    expect(await moveBy(first, how)).toMatchObject({ ok: true, hold: { since } });
    const refused = await moveBy(second, how);
    expect(!refused.ok && refused.error).toContain(`since ${since} (UTC)`);
  });

  it.each([["changeStatus"], ["updateTask"]])("is told so when a person moves its task away while it starts it again (%s)", async (how) => {
    await moveBy(first, how);
    store.beforeWrite = () => { task().status = "review"; };
    expect(await moveBy(first, how)).toMatchObject({ ok: false, status: 409 });
  });

  const moveBy = (who: typeof first, how: string, status = "doing") =>
    how === "changeStatus"
      ? changeStatus(db, P, T, status, who.user, { holdActor: who })
      : updateTask(db, P, T, { status }, who.user, false, null, { holdActor: who });

  it.each([["changeStatus"], ["updateTask"]])("takes the hold with the move, and the next one is refused (%s)", async (how) => {
    expect(await moveBy(first, how)).toMatchObject({ ok: true });
    expect(hold()).toMatchObject({ sessionHash: "session-1", client: "Claude Code", from: { status: "todo" } });
    expect(store.logs).toContainEqual(expect.objectContaining({ action: "hold_taken" }));
    expect(await moveBy(second, how)).toMatchObject({ ok: false, status: 409, holdConflict: { client: "Claude Code" } });
    expect(await moveBy(first, how)).toMatchObject({ ok: true });
  });

  it.each([["changeStatus"], ["updateTask"]])("loses when another session takes the task between its read and its write (%s)", async (how) => {
    store.beforeWrite = () => {
      const now = new Date();
      Object.assign(task(), { status: "doing", hold: { user: OLA, client: "Codex", sessionHash: "s", credentialHash: "c", takenAt: now, renewedAt: now, from: { status: "todo" } } });
    };
    expect(await moveBy(first, how)).toMatchObject({ ok: false, status: 409, holdConflict: { client: "Codex" } });
  });

  it.each([["changeStatus"], ["updateTask"]])("loses to a worker's claim between its read and its write (%s)", async (how) => {
    store.beforeWrite = () => { Object.assign(task(), { execution: { runId: "r1", workerId: "w1" } }); };
    expect(await moveBy(first, how)).toMatchObject({ ok: false, status: 409, runConflict: { workerName: "mac" } });
    expect(hold()).toBeUndefined();
  });

  it.each([
    ["changeStatus", "todo"],
    ["updateTask", "todo"],
    ["changeStatus", "doing"],
    ["updateTask", "doing"],
  ])("is told so when a person moves the task first (%s, from %s)", async (how, from) => {
    task().status = from;
    store.beforeWrite = () => { task().status = "review"; };
    const lost = await moveBy(first, how);
    expect(lost).toMatchObject({ ok: false, status: 409 });
    expect(!lost.ok && lost.error).toMatch(/^BP-7 was changed by somebody else at the same moment and is in Review now.*you do not have it/);
    expect(task().status).toBe("review");
    expect(hold()).toBeUndefined();
  });

  it("is told it may have the task already when its client sends no session id", async () => {
    await moveBy(agent(null), "changeStatus");
    const again = await moveBy(agent(null), "changeStatus");
    expect(!again.ok && again.error).toMatch(/Later than that, or you never had one: .*stop.*The same time: you have it already, so carry on; .*read the task now and then and, while its hold\.since is still that time, call take_task with resume: true/);
  });

  it("takes nothing for its own user when the same call gives the task to somebody else", async () => {
    task().assignee = null;
    await updateTask(db, P, T, { status: "doing", assignee: "ola" }, String(MAYA), false, null, { holdActor: first });
    expect(task().status).toBe("doing");
    expect(hold()).toBeUndefined();
  });

  it("takes none outside MCP, and none for a person", async () => {
    await changeStatus(db, P, T, "doing", String(MAYA), { holdActor: agent("s", { overMcp: false }) });
    expect(hold()).toBeUndefined();
    await changeStatus(db, P, T, "pairing", String(MAYA), { holdActor: PERSON });
    expect(hold()).toBeUndefined();
  });

  it("keeps the client's name as text in a pipeline write, whatever it says", async () => {
    await moveBy(agent("s", { client: "$title" }), "changeStatus");
    expect(hold()!.client).toBe("$title");
  });

  it("is refused on a task a worker runs", async () => {
    Object.assign(task(), { status: "doing", execution: { runId: "r1", workerId: "w1" } });
    expect(await moveBy(first, "changeStatus")).toMatchObject({ ok: false, status: 409, runConflict: { workerName: "mac" } });
    expect(await moveBy(first, "updateTask")).toMatchObject({ ok: false, status: 409, runConflict: { workerName: "mac" } });
  });
});

describe("a session that asks a person about the task it holds (BP-1270)", () => {
  const ASKED = { text: "Delete the old invoices?", reason: "It cannot be undone", options: ["Delete", "Keep"], recommended: "Keep" };
  const ask = (who = first, text = ASKED.text) => askPerson(db, { projectId: P, taskId: T }, who, { ...ASKED, text });
  const asked = async () => {
    await take();
    const result = await ask();
    if (!result.ok) throw new Error(result.error);
    store.logs = [];
    vi.mocked(createNotifications).mockClear();
    return String(result.question._id);
  };
  const reply = (question: string, given = { option: "Keep", text: "" }) =>
    answerQuestion(db, { projectId: P, taskId: T, questionId: question, actorId: String(OLA) }, given, { holdActor: PERSON });
  const read = (questionId?: string, who: Parameters<typeof questionOf>[2] = first) => questionOf(db, { projectId: P, taskId: T, questionId }, who);
  const DAYS = 3 * 24 * 60 * 60 * 1000;

  it("leaves the record and keeps the task where it is, held", async () => {
    await take();
    expect(await ask()).toMatchObject({ ok: true, question: { text: ASKED.text, state: "open", askedBy: { kind: "session" } } });
    expect(task()).toMatchObject({ status: "doing", question: { ...ASKED, state: "open", askedIn: "doing" } });
    expect(String(hold()!.question)).toBe(String((task().question as Doc)._id));
    expect((await read())?.question).toMatchObject({ state: "open" });
  });

  it("is read with how the newest plan stands now, and an older plan or a question without", async () => {
    const standing = { basis: "b", edited: true, finished: false, ranSince: true, agentPlans: true };
    planStanding.mockResolvedValue(standing);
    const kept = (_id: string, kind: string) => ({ _id, kind, state: "answered", askedBy: { kind: "worker" }, answer: { verdict: "approved" } });
    Object.assign(task(), { question: kept("q3", "question"), earlierQuestions: [kept("q1", "plan"), kept("q2", "plan")] });
    expect((await read("q2"))?.plan).toEqual(standing);
    expect((await read("q1"))?.plan).toBeUndefined();
    expect((await read())?.plan).toBeUndefined();
    expect(planStanding).toHaveBeenCalledTimes(1);
  });

  it("is told of like a worker's question, its own person included, whose account the agent acts under", async () => {
    await take();
    vi.mocked(createNotifications).mockClear();
    await ask();
    expect(createNotifications).toHaveBeenCalledTimes(1);
    const sent = vi.mocked(createNotifications).mock.calls[0][1];
    expect(sent).toMatchObject({ type: "agent_asks", title: "An agent needs an answer on BP-7", body: ASKED.text });
    expect(sent.actorId).toBeUndefined();
  });

  it("has one question open at a time, and is told which", async () => {
    const question = await asked();
    const again = await ask(first, "And the receipts?");
    expect(again).toMatchObject({ ok: false, status: 409, error: expect.stringContaining(`BP-7 has an open question already, ${question},`) });
    expect(task().question).toMatchObject({ text: ASKED.text });
    expect(createNotifications).not.toHaveBeenCalled();
  });

  it("asks once when it asks twice at once", async () => {
    await take();
    const both = await Promise.all([ask(first, "One?"), ask(first, "Two?")]);
    expect(both.map((r) => r.ok).sort()).toEqual([false, true]);
  });

  it.each([
    ["a task nobody holds", async () => {}, first, /^This session does not hold BP-7, so nothing was asked\. .*take_task/],
    ["a task another session holds", () => take(), second, /^BP-7 is held by Maya Stone .* so it was not asked about\./],
    ["a task whose hold ran out", async () => { await take(); age(HOLD_LEASE_MS + 1000); }, first, /^This session does not hold BP-7/],
    ["a task a person took back", async () => { await take(); await free(PERSON, String(OLA)); }, first, /^Ola Reed \(@ola\) took BP-7 back from this session/],
  ])("asks nothing about %s", async (_name, before, who, error) => {
    await before();
    expect(await ask(who)).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(error) });
    expect(task().question).toBeUndefined();
  });

  it("keeps the task through days of silence, from every other writer", async () => {
    await asked();
    age(DAYS);
    for (const who of [second, olas]) {
      expect(await take(who)).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("and waits for a person's answer, so it was not taken") });
      expect(await changeStatus(db, P, T, "review", "x", { holdActor: who })).toMatchObject({ ok: false, status: 409 });
    }
    const unattended = await changeStatus(db, P, T, "review", "x", { holdActor: UNATTENDED });
    expect(unattended).toMatchObject({ ok: false, error: expect.stringMatching(/It stays held until a person answers or takes it back in the app\.$/) });
    expect(await archiveTask(db, P, T, "x", false, UNATTENDED)).toMatchObject({ ok: false, status: 409 });
    expect(hold()).toBeDefined();
    expect(await holdOnPage(db, P, task() as never)).toMatchObject({ over: false, quiet: true, expiresAt: null, back: { column: "To Do" } });
  });

  it("is kept by the write itself when the question came between another session's read and write", async () => {
    await take();
    age(HOLD_LEASE_MS + 1000);
    store.beforeWrite = () => { hold()!.question = new Types.ObjectId(); };
    expect(await take(olas)).toMatchObject({ ok: false, status: 409 });
    expect(hold()).toMatchObject({ sessionHash: "session-1" });
  });

  it("has two full hours again from the answer, and no longer", async () => {
    const question = await asked();
    age(DAYS);
    expect(await reply(question)).toMatchObject({ ok: true, question: { state: "answered" } });
    expect(hold()!.question).toBeUndefined();
    expect(Date.now() - (hold()!.renewedAt as Date).getTime()).toBeLessThan(5000);
    expect(task()).toMatchObject({ status: "doing", question: { state: "answered", answer: { option: "Keep" } } });
    expect(vi.mocked(logActivities).mock.lastCall![1]).toEqual([expect.objectContaining({ action: "question_answered", userId: String(OLA) })]);
    age(HOLD_LEASE_MS - 60_000);
    expect(await take(olas)).toMatchObject({ ok: false, status: 409 });
    age(HOLD_LEASE_MS + 1000);
    expect(await take(olas)).toMatchObject({ ok: true });
  });

  it("tells its session whether it still holds the task, next to an answer that stays", async () => {
    const question = await asked();
    expect(await read(question)).toMatchObject({ holding: true });
    expect(await read(question, second)).toMatchObject({ holding: false });
    expect(await read(question, PERSON)).toMatchObject({ holding: false });
    await reply(question);
    expect(await read(question)).toMatchObject({ question: { state: "answered" }, holding: true });

    age(HOLD_LEASE_MS + 1000);
    expect(await read(question)).toMatchObject({ question: { state: "answered" }, holding: false });
    await take(olas);
    expect(await read(question)).toMatchObject({ question: { state: "answered" }, holding: false });
    expect(await read(question, olas)).toMatchObject({ holding: true });
  });

  it("does not hold a task a person took back after the answer", async () => {
    const question = await asked();
    await reply(question);
    await free(PERSON, String(OLA));
    expect(await read(question)).toMatchObject({ question: { state: "answered" }, holding: false });
  });

  it("is answered once", async () => {
    const question = await asked();
    await reply(question);
    expect(await reply(question, { option: "Delete", text: "" })).toMatchObject({ ok: false, status: 409, error: ALREADY_ANSWERED });
  });

  it("reads the answer and who gave it, and asks again with the first one kept", async () => {
    const question = await asked();
    await reply(question);
    expect((await read(question))?.question).toMatchObject({ state: "answered", answer: { option: "Keep", by: String(OLA) } });
    expect(await ask(first, "And the receipts?")).toMatchObject({ ok: true });
    expect(task().earlierQuestions).toMatchObject([{ text: ASKED.text, state: "answered" }]);
    expect((await read(question))?.question).toMatchObject({ text: ASKED.text });
    expect((await read())?.question).toMatchObject({ text: "And the receipts?", state: "open" });
    expect(await read(String(new Types.ObjectId()))).toBeNull();
  });

  it.each([
    ["a person takes the task back", () => free(PERSON, String(OLA))],
    ["a person moves it on", () => changeStatus(db, P, T, "review", String(OLA), { holdActor: PERSON })],
    ["a person closes it", () => changeStatus(db, P, T, "done", String(OLA), { holdActor: PERSON })],
    ["a person gives it to somebody else", () => updateTask(db, P, T, { assignee: "ola" }, String(OLA), false, null, { holdActor: PERSON })],
    ["a person archives it", () => archiveTask(db, P, T, String(OLA), false, PERSON)],
    ["its session gives it back", () => free()],
    ["its session moves it to review", () => changeStatus(db, P, T, "review", String(MAYA), { holdActor: first })],
  ])("no longer waits once %s: the question reads closed and takes no answer", async (_name, end) => {
    const question = await asked();
    expect(await end()).toMatchObject({ ok: true });
    expect(hold()).toBeUndefined();
    expect((await read(question))?.question).toMatchObject({ state: "closed" });
    expect(await reply(question)).toMatchObject({ ok: false, status: 409, error: SESSION_GONE });
    expect(task().question).toMatchObject({ state: "open" });
  });

  it("stays open when a person moves the task between active columns, and the answer leaves it there", async () => {
    const question = await asked();
    await changeStatus(db, P, T, "pairing", String(OLA), { holdActor: PERSON });
    expect(await reply(question)).toMatchObject({ ok: true });
    expect(task().status).toBe("pairing");
  });

  it("loses the answer's race to a take-back, and the person is told", async () => {
    const question = await asked();
    store.beforeWrite = () => put(task(), "hold", undefined);
    expect(await reply(question)).toMatchObject({ ok: false, status: 409, error: SESSION_GONE });
  });

  it("waits on under a new session id after a reconnect", async () => {
    const question = await asked();
    age(DAYS);
    expect(await take(second, { resume: true })).toMatchObject({ ok: true });
    age(DAYS);
    expect(await take(olas)).toMatchObject({ ok: false, status: 409 });
    expect(await reply(question)).toMatchObject({ ok: true });
  });

  it("does not wait for ever on a question answered while it reconnected", async () => {
    await asked();
    store.beforeWrite = () => {
      put(task(), "question.state", "answered");
      put(task(), "hold.question", undefined);
    };
    expect(await take(second, { resume: true })).toMatchObject({ ok: true });
    expect(hold()).toMatchObject({ sessionHash: "session-2" });
    expect(hold()!.question).toBeUndefined();
  });
});
