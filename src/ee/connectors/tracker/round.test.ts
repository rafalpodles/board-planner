import { beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import type { ScopedDb } from "@/lib/db-scope";
import type { AnyColumn } from "@/lib/columns";
import { currentProvenance } from "@/lib/activity-source";
import { fakeCollection, type Row } from "./fake-collection";
import { REREAD_MS, type RemoteItem, type Tracker, type TrackerStatus } from "./tracker";

const { runImport, updateTask } = vi.hoisted(() => ({ runImport: vi.fn(), updateTask: vi.fn() }));
vi.mock("@/lib/import/engine", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/import/engine")>()), runImport }));
vi.mock("@/lib/task-service", () => ({ updateTask }));

const { LONGEST_READ_MS, LONGEST_ROUND_MS, MAX_ITEMS_PER_ROUND, runRound } = await import("./round");

const PROJECT = "p1";
const COLUMNS = [
  ["todo", "backlog"],
  ["ready", "approved"],
  ["doing", "active"],
  ["check", "review"],
  ["done", "done"],
].map(([id, role], order) => ({ id, label: id, role, order, color: "#000" })) as AnyColumn[];

const TODO: TrackerStatus = { id: "1", name: "Open", group: "todo" };
const PROGRESS: TrackerStatus = { id: "2", name: "In Progress", group: "active" };
const DONE: TrackerStatus = { id: "3", name: "Closed", group: "done" };

const at = (minute: number) => new Date(Date.UTC(2027, 0, 1, 10, minute));
const item = (n: number, over: Partial<RemoteItem> = {}): RemoteItem => ({
  id: String(10000 + n),
  key: `ABC-${n}`,
  title: `Issue ${n}`,
  description: "Text",
  status: TODO,
  priority: "Medium",
  dueDate: null,
  type: "Story",
  createdAt: at(0),
  updatedAt: at(n),
  finishedAt: null,
  madeFrom: null,
  ...over,
});

let tasks: Row[];
let links: Row[];
let history: { field: string; createdAt: Date; source: string }[];
let sync: (Row & { lockId: string; lockedUntil: Date | null; cursor: Date | null; target: string; finishedSince?: Date }) | null;
let holding: Set<string>;
let clock: number;
let there: Map<string, RemoteItem>;

const sameId = (a: unknown, b: unknown) => String(a) === String(b);

const LINK_DEFAULTS = () => ({ baseline: {}, madeHere: false, remoteUpdatedAt: null, comparedAt: null, askedAt: null, stale: false, gone: false, heldStatus: "", problem: "" });
const db = {
  User: { findOne: () => ({ lean: async () => null }), findOneAndUpdate: async () => ({ _id: new Types.ObjectId() }) },
  Task: fakeCollection(() => tasks, ["project"]),
  TrackerLink: fakeCollection(() => links, ["project"], LINK_DEFAULTS),
  ActivityLog: fakeCollection(() => history as unknown as Row[], ["project", "task", "customField"]),
  TrackerSync: {
    findOneAndUpdate: async (_filter: unknown, { $set, $setOnInsert }: { $set: object; $setOnInsert: object }) => {
      if (sync?.lockedUntil && sync.lockedUntil > new Date()) throw Object.assign(new Error("duplicate"), { code: 11000 });
      sync = { ...(sync ?? { _id: new Types.ObjectId(), cursor: null, target: "", ...$setOnInsert }), ...$set } as typeof sync;
      return sync;
    },
    updateOne: async ({ lockId, target }: { lockId: string; target?: string }, { $set }: { $set: object }) => {
      if (sync?.lockId !== lockId || (target !== undefined && sync.target !== target)) return { matchedCount: 0 };
      Object.assign(sync, $set);
      return { matchedCount: 1 };
    },
  },
} as unknown as ScopedDb;

function tracker(pages: RemoteItem[][], over: Partial<Tracker> = {}): Tracker & { asked: (Date | null)[]; finishedSince: Date[] } {
  const asked: (Date | null)[] = [];
  const finishedSince: Date[] = [];
  return {
    asked,
    finishedSince,
    source: "Jira",
    username: "connector-jira",
    displayName: "Jira Sync",
    site: "https://a.example",
    target: "https://a.example ABC",
    types: { Story: "user-story", Bug: "bug" },
    statuses: async () => [TODO, PROGRESS, DONE],
    async *changedSince(since, known) {
      asked.push(since);
      finishedSince.push(known);
      for (const page of pages) {
        for (const one of page) there.set(one.id, one);
        yield page;
      }
    },
    item: async (id) => there.get(id) ?? null,
    readsBack: (description) => description,
    async edit(id, { title, priority, dueDate }) {
      const one = there.get(id)!;
      there.set(id, { ...one, title: title ?? one.title, priority: priority ?? one.priority, dueDate: dueDate === undefined ? one.dueDate : dueDate });
      return {};
    },
    async move(id, [to]) {
      there.set(id, { ...there.get(id)!, status: [TODO, PROGRESS, DONE].find((status) => status.id === to)! });
      return to;
    },
    create: async () => {
      throw new Error("nothing is made in these tests");
    },
    ...over,
  };
}

const round = (from: Tracker, chosen: Record<string, string> = {}) =>
  runRound({ db, projectId: PROJECT, columns: COLUMNS, categories: ["user-story"], tracker: from, chosen, newItems: null });

const task = (n: number, over: object = {}): Row => ({
  _id: new Types.ObjectId(),
  title: `Issue ${n}`,
  description: "Text",
  status: "todo",
  priority: "medium",
  dueDate: null,
  updatedAt: at(0),
  externalRef: { source: "Jira", id: `ABC-${n}` },
  ...over,
});
const only = () => tasks[0];
const edit = (over: object, minute = ++clock) => {
  for (const field of Object.keys(over)) history.push({ field, createdAt: at(minute), source: "web" });
  Object.assign(only(), over, { updatedAt: at(minute) });
};

beforeEach(() => {
  tasks = [];
  links = [];
  history = [];
  sync = null;
  holding = new Set();
  clock = 30;
  there = new Map();
  vi.clearAllMocks();
  runImport.mockImplementation(async (_db, _project, _actor, bundle, mapping) => {
    for (const t of bundle.tasks) {
      tasks.push(
        task(0, {
          title: t.title,
          description: t.description,
          status: mapping.statuses[t.status] ?? "todo",
          dueDate: t.dueDate ? new Date(t.dueDate) : null,
          externalRef: { source: "Jira", id: t.id },
        })
      );
    }
    return { created: bundle.tasks.length };
  });
  updateTask.mockImplementation(async (_db, _project, id, changes) => {
    const row = tasks.find((t) => sameId(t._id, id))!;
    if (changes.status && changes.status !== row.status && holding.has(String(id))) return { ok: false, status: 409, error: "held" };
    Object.assign(row, changes, changes.dueDate && { dueDate: new Date(changes.dueDate) }, { updatedAt: new Date() });
    return { ok: true, data: { ...row } };
  });
});

describe("issues this board has not seen", () => {
  it("become tasks through the quiet import, each linked, written by the sync rather than an import", async () => {
    const result = await round(tracker([[item(1), item(2, { status: PROGRESS })]]));

    expect(result).toEqual({ created: 2, updated: 0, sent: 0, problems: 0, more: false });
    expect(tasks.map((t) => t.status)).toEqual(["todo", "doing"]);
    expect(links.map((l) => [l.externalId, l.externalKey, sameId(l.task, tasks[links.indexOf(l)]._id)])).toEqual([
      ["10001", "ABC-1", true],
      ["10002", "ABC-2", true],
    ]);
    const [, , , bundle, mapping, options] = runImport.mock.calls[0];
    expect(bundle.source).toBe("Jira");
    expect(mapping.types).toEqual({ Story: "user-story" });
    expect(options).toEqual({ dryRun: false, through: { source: "sync", detail: "Jira" } });
    expect(updateTask).not.toHaveBeenCalled();
  });

  it("are left out when they were finished long ago, which is what the file import is for", async () => {
    const longAgo = new Date(Date.now() - 31 * 24 * 60 * 60_000);

    await round(tracker([[item(1, { status: DONE, updatedAt: longAgo }), item(2, { updatedAt: longAgo })]]));

    expect(links.map((l) => l.externalKey)).toEqual(["ABC-2"]);
  });

  it("stop the round before it reads anything when a status has nowhere to go but a column machines take work from", async () => {
    const asked = tracker([[item(1)]]);
    const noBacklog = COLUMNS.filter(({ role }) => role !== "backlog");
    const input = { db, projectId: PROJECT, columns: noBacklog, categories: [], tracker: asked, newItems: null };

    await expect(runRound({ ...input, chosen: {} })).rejects.toMatchObject({ status: 400, message: expect.stringContaining("status Open") });
    expect(asked.asked).toEqual([]);

    await runRound({ ...input, chosen: { "1": "ready" } });
    expect(only().status).toBe("ready");
  });

  it("go where somebody pointed their status", async () => {
    await round(tracker([[item(1)]]), { "1": "ready" });

    expect(only().status).toBe("ready");
  });

  it("are not made twice when the same changes are read again", async () => {
    await round(tracker([[item(1)]]));
    const again = await round(tracker([[item(1)]]));

    expect(again).toMatchObject({ created: 0, updated: 0 });
    expect(tasks).toHaveLength(1);
  });

  it("stop the round when they could not all be written", async () => {
    runImport.mockResolvedValue({ created: 0, error: "the project is gone" });

    await expect(round(tracker([[item(1)]]))).rejects.toThrow("the project is gone");
    expect(sync?.lockedUntil).toBeNull();
    expect(sync?.cursor).toBeNull();
  });
});

describe("an issue a file import already brought", () => {
  it("is linked to its task, which takes what Jira says now, whenever the file was read", async () => {
    tasks = [task(1, { title: "Old name", updatedAt: at(50) })];
    history = [{ field: "title", createdAt: at(50), source: "import" }];

    const result = await round(tracker([[item(1)]]));

    expect(result).toEqual({ created: 0, updated: 1, sent: 0, problems: 0, more: false });
    expect(only().title).toBe("Issue 1");
    expect(links).toHaveLength(1);
  });

  it("keeps what a person changed here since, unless Jira's own change is later", async () => {
    tasks = [task(1)];
    edit({ title: "Renamed here" }, 50);

    await round(tracker([[item(1, { updatedAt: at(40) })]]));
    expect(only().title).toBe("Renamed here");

    links = [];
    await round(tracker([[item(1, { updatedAt: at(55) })]]));
    expect(only().title).toBe("Issue 1");
  });

  it("keeps a due date set here that Jira has none for, which no history row tells of", async () => {
    tasks = [task(1, { dueDate: new Date("2027-04-01") })];

    await round(tracker([[item(1)]]));

    expect(only().dueDate).toEqual(new Date("2027-04-01"));
    expect(there.get("10001")?.dueDate).toBe("2027-04-01");
  });

  it("settles two different due dates by when the task was last touched", async () => {
    tasks = [task(1, { dueDate: new Date("2027-04-01"), updatedAt: at(50) })];
    const jira = (minute: number) => round(tracker([[item(1, { dueDate: "2027-05-01", updatedAt: at(minute) })]]));

    await jira(40);
    expect(only().dueDate).toEqual(new Date("2027-04-01"));

    links = [];
    await jira(55);
    expect(only().dueDate).toEqual(new Date("2027-05-01"));
  });

  it("is not taken over by another issue that has come to bear the key of its own", async () => {
    await round(tracker([[item(1)]]));
    await round(tracker([[item(1, { key: "ABD-7", updatedAt: at(40) })]]));

    const again = await round(tracker([[item(1, { id: "888", title: "Made anew", updatedAt: at(50) })]]));

    expect(again).toMatchObject({ created: 0, updated: 0, problems: 1 });
    expect(only().title).toBe("Issue 1");
  });

  it("keeps the description this board has when the two differ", async () => {
    tasks = [task(1, { description: "Written here" })];

    await round(tracker([[item(1)]]));
    await round(tracker([[item(1, { description: "New in Jira", updatedAt: at(40) })]]));

    expect(only().description).toBe("Written here");
  });
});

describe("a board pointed at another address", () => {
  const moved = (page: RemoteItem[]) => round(tracker([page], { site: "https://b.example" }));

  it("goes on with the same issues when only the site was renamed, and brings no deleted task back", async () => {
    await round(tracker([[item(1), item(2)]]));
    tasks = [only()];
    edit({ description: "Mine" }, 31);

    await moved([item(1, { title: "New name", updatedAt: at(40) }), item(2, { updatedAt: at(41) })]);

    expect(tasks).toHaveLength(1);
    expect(only()).toMatchObject({ title: "New name", description: "Mine" });
    expect(links.map((l) => l.site)).toEqual(["https://b.example", "https://b.example"]);
  });

  it("does not write one site's issue over the task of another's that has the same key", async () => {
    await round(tracker([[item(1)]]));

    const result = await moved([item(1, { id: "777", title: "Something else", updatedAt: at(50) })]);

    expect(result).toEqual({ created: 0, updated: 0, sent: 0, problems: 1, more: false });
    expect(only().title).toBe("Issue 1");
    expect(links).toHaveLength(1);
  });
});

describe("a change in Jira", () => {
  beforeEach(async () => {
    await round(tracker([[item(1)]]));
  });

  const changed = (over: Partial<RemoteItem>, minute = ++clock) => round(tracker([[item(1, { ...over, updatedAt: at(minute) })]]));

  it("is written here in one go, by the sync", async () => {
    let through;
    const write = updateTask.getMockImplementation()!;
    updateTask.mockImplementation((...args) => ((through = currentProvenance()), write(...args)));

    const result = await changed({ title: "New name", status: DONE, priority: "Highest", dueDate: "2027-03-01", description: "More" });

    expect(result.updated).toBe(1);
    expect(updateTask).toHaveBeenCalledTimes(1);
    expect(updateTask.mock.calls[0][3]).toEqual({ title: "New name", status: "done", priority: "urgent", dueDate: "2027-03-01", description: "More" });
    expect(through).toEqual({ source: "sync", detail: "Jira" });
  });

  it("touches only what changed there, so an edit of another field here stays", async () => {
    edit({ priority: "low" });

    await changed({ title: "New name" });

    expect(updateTask.mock.calls[0][3]).toEqual({ title: "New name" });
    expect(only().priority).toBe("low");
  });

  it("loses to a later edit here of the same field, for good", async () => {
    edit({ title: "Mine" }, 50);

    await changed({ title: "Theirs" }, 40);
    expect([only().title, there.get("10001")?.title]).toEqual(["Mine", "Mine"]);

    await changed({ title: "Mine", priority: "High" }, 55);
    expect(only()).toMatchObject({ title: "Mine", priority: "high" });
  });

  it("wins over an earlier edit here of the same field", async () => {
    edit({ title: "Mine" }, 40);

    await changed({ title: "Theirs" }, 50);

    expect(only().title).toBe("Theirs");
  });

  it("wins over an earlier edit here also when a comment or a run touched the task after both", async () => {
    edit({ title: "Mine" }, 40);
    only().updatedAt = at(59);

    await changed({ title: "Theirs" }, 50);

    expect(only().title).toBe("Theirs");
  });

  it("wins over a column nobody chose since the task was made, whatever touched the task later (BP-1247)", async () => {
    history = [{ field: "status", createdAt: at(5), source: "web" }];
    Object.assign(only(), { status: "done", updatedAt: at(59) });

    await changed({ status: PROGRESS }, 50);

    expect(only().status).toBe("doing");
  });

  it("leaves a task where it is when its column already says as much", async () => {
    edit({ status: "check" });

    await changed({ status: PROGRESS }, 50);

    expect(only().status).toBe("check");
  });

  it("is not undone by a search that still answers with how the issue was before", async () => {
    await changed({ title: "New name" }, 50);

    await changed({ title: "Issue 1" }, 40);

    expect(only().title).toBe("New name");
  });

  it("clears a due date that was cleared there", async () => {
    await changed({ dueDate: "2027-03-01" });
    await changed({ dueDate: null });

    expect(only().dueDate).toBeNull();
  });

  it("does not touch the priority for one this board has no word for", async () => {
    await changed({ priority: "P0 - Fire" });

    expect(updateTask).not.toHaveBeenCalled();
  });

  it("no longer brings the description once it was edited here", async () => {
    edit({ description: "Mine" }, 31);

    await changed({ description: "Theirs", title: "New name" }, 50);

    expect(only()).toMatchObject({ description: "Mine", title: "New name" });
  });

  it("follows the issue to its new key", async () => {
    await changed({ key: "ABD-7" });

    expect(links[0].externalKey).toBe("ABD-7");
    expect(tasks).toHaveLength(1);
  });

  it("does not bring back a task deleted here, nor touch one that is archived", async () => {
    Object.assign(only(), { archivedAt: new Date() });
    await changed({ title: "For the archive" });
    tasks = [];
    await changed({ title: "Still going" });

    expect(updateTask).not.toHaveBeenCalled();
    expect(runImport).toHaveBeenCalledTimes(1);
    expect(tasks).toHaveLength(0);
  });

  it("that this board refuses is counted and kept with its reason, and tried again with the next one", async () => {
    updateTask.mockResolvedValueOnce({ ok: false, status: 400, error: "A title must be shorter" });

    expect(await changed({ title: "Refused" })).toMatchObject({ updated: 0, problems: 1 });
    expect(links[0].problem).toBe("A title must be shorter");

    expect(await changed({ title: "Refused" })).toMatchObject({ updated: 1, problems: 0 });
    expect(links[0].problem).toBe("");
    expect(only().title).toBe("Refused");
  });
});

describe("a task a machine is running", () => {
  beforeEach(async () => {
    await round(tracker([[item(1)]]));
    holding.add(String(only()._id));
  });

  it("gets everything but the status, and the status once the run is over", async () => {
    await round(tracker([[item(1, { title: "New name", status: DONE, updatedAt: at(40) })]]));
    expect(only()).toMatchObject({ title: "New name", status: "todo" });

    await round(tracker([]));
    expect(only().status).toBe("todo");

    holding.clear();
    expect((await round(tracker([]))).updated).toBe(1);
    expect(only().status).toBe("done");

    edit({ status: "doing" });
    await round(tracker([]));
    expect(only().status).toBe("doing");
  });

  it("gets the status after the run also when the two had never agreed on one", async () => {
    links = [];
    await round(tracker([[item(1, { status: DONE, updatedAt: at(40) })]]));
    holding.clear();

    await round(tracker([]));

    expect(only().status).toBe("done");
  });

  it("keeps the column the run moved it to", async () => {
    await round(tracker([[item(1, { status: DONE, updatedAt: at(40) })]]));
    holding.clear();
    edit({ status: "check" });

    await round(tracker([]));

    expect(only().status).toBe("check");
    expect(links[0].heldStatus).toBe("");

    expect(there.get("10001")?.status).toBe(PROGRESS);

    await round(tracker([[item(1, { status: PROGRESS, priority: "High", updatedAt: at(50) })]]));
    expect(only()).toMatchObject({ status: "check", priority: "high" });
  });

  it("keeps that column also when Jira changed something else before anybody synced", async () => {
    await round(tracker([[item(1, { status: DONE, updatedAt: at(40) })]]));
    holding.clear();
    edit({ status: "check" }, 50);

    await round(tracker([[item(1, { status: DONE, priority: "High", updatedAt: at(59) })]]));

    expect(only()).toMatchObject({ status: "check", priority: "high" });
  });

  it("is not finished for a moment when the issue was reopened meanwhile", async () => {
    await round(tracker([[item(1, { status: DONE, updatedAt: at(40) })]]));
    holding.clear();
    updateTask.mockClear();

    await round(tracker([[item(1, { updatedAt: at(50) })]]));

    expect(updateTask).not.toHaveBeenCalled();
    expect(only().status).toBe("todo");
  });

  it("waits with the status while it is archived", async () => {
    await round(tracker([[item(1, { status: DONE, updatedAt: at(40) })]]));
    holding.clear();
    only().archivedAt = new Date();
    await round(tracker([]));
    expect(only().status).toBe("todo");

    only().archivedAt = null;
    await round(tracker([]));
    expect(only().status).toBe("done");
  });

  it("whose status this board then refuses is counted, with the reason kept", async () => {
    await round(tracker([[item(1, { status: DONE, updatedAt: at(40) })]]));
    updateTask.mockResolvedValueOnce({ ok: false, status: 400, error: "No" });

    expect((await round(tracker([]))).problems).toBe(1);
    expect(links[0]).toMatchObject({ problem: "No", heldStatus: "", baseline: { status: { remote: "1", local: "todo" } } });
  });
});

describe("where a round starts and stops", () => {
  it("goes on from the last change it read, and from the start on a board pointed elsewhere", async () => {
    await round(tracker([[item(1), item(2)]]));

    const same = tracker([]);
    await round(same);
    const elsewhere = tracker([], { target: "https://a.example XYZ" });
    await round(elsewhere);

    expect(same.asked).toEqual([at(2)]);
    expect(elsewhere.asked).toEqual([null]);
  });

  const many = (count: number, updatedAt: Date) => Array.from({ length: count }, (_, i) => item(i + 1, { updatedAt }));

  it("stops at the limit and says there is more", async () => {
    const result = await round(tracker([many(MAX_ITEMS_PER_ROUND, at(1)), [item(5000)]]));

    expect(result).toMatchObject({ created: MAX_ITEMS_PER_ROUND, more: true });
  }, 20_000);

  it("never moves the day from which finished issues count, or a linked one could be finished unseen", async () => {
    vi.useFakeTimers({ now: at(59) });
    const first = tracker([]);
    await round(first);
    vi.setSystemTime(new Date(at(59).getTime() + 90 * 24 * 60 * 60_000));
    const later = tracker([]);
    await round(later);
    const elsewhere = tracker([], { target: "https://b.example ABC" });
    await round(elsewhere);
    vi.useRealTimers();

    const day = new Date(at(59).getTime() - 30 * 24 * 60 * 60_000);
    expect([first, later, elsewhere].map((t) => t.finishedSince)).toEqual([[day], [day], [day]]);
  });

  it("reads past the limit while it is still in the minutes the next round would read again", async () => {
    await round(tracker([[item(1)]]));
    const soon = new Date(at(1).getTime() + REREAD_MS);

    const result = await round(tracker([many(MAX_ITEMS_PER_ROUND, soon), [item(5000, { updatedAt: soon })]]));

    expect(result.more).toBe(false);
    expect(links.some((link) => link.externalKey === "ABC-5000")).toBe(true);
  }, 20_000);

  it("is refused while another round has the board, and not after one that failed", async () => {
    sync = { _id: new Types.ObjectId(), lockId: "other", lockedUntil: new Date(Date.now() + 60_000), cursor: null, target: "" };
    await expect(round(tracker([]))).rejects.toMatchObject({ status: 409 });

    sync = null;
    await expect(round(tracker([], { statuses: () => Promise.reject(new Error("down")) }))).rejects.toThrow("down");
    await expect(round(tracker([]))).resolves.toMatchObject({ created: 0 });
  });

  it("forgets how the sync with another project went, and keeps how the one with this project did", async () => {
    await round(tracker([[item(1)]]));
    const known = { syncedAt: new Date(), error: "old", pausedUntil: new Date(), refusedSecret: "x" };
    Object.assign(sync!, known);
    await round(tracker([]));
    expect(sync).toMatchObject(known);

    await round(tracker([], { target: "elsewhere" }));
    expect(sync).toMatchObject({ target: "elsewhere", syncedAt: null, error: "", pausedUntil: null, refusedSecret: "" });
  });

  it("stops when the board is disconnected meanwhile, and lets go of it", async () => {
    const disconnected = tracker([], {
      async *changedSince() {
        yield [item(1)];
        sync!.target = "";
        yield [item(2)];
        yield [item(3)];
      },
    });

    await expect(round(disconnected)).rejects.toMatchObject({ status: 409 });
    expect(tasks).toHaveLength(2);
    expect(sync).toMatchObject({ target: "", lockedUntil: null });
  });

  it("leaves the rest to the next round when its time is over, however little it has read", async () => {
    const slow = tracker([], {
      async *changedSince() {
        yield [];
        vi.setSystemTime(Date.now() + LONGEST_ROUND_MS + 1);
        yield [item(1)];
        yield [item(2)];
      },
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect((await round(slow)).more).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect(tasks).toHaveLength(1);
  });

  it("reads on past its time while the next round would only read the same again, and says so when that has no end", async () => {
    await round(tracker([[item(1)]]));
    const soon = (id: number) => item(id, { updatedAt: new Date(at(1).getTime() + id) });
    const bulk = (everyMs: number) =>
      tracker([], {
        async *changedSince() {
          for (const id of [10, 11, 12]) {
            vi.setSystemTime(Date.now() + everyMs);
            yield [soon(id)];
          }
        },
      });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect((await round(bulk(LONGEST_ROUND_MS / 2 + 1))).more).toBe(false);
      await expect(round(bulk(LONGEST_READ_MS / 2 + 1))).rejects.toMatchObject({ status: 502 });
    } finally {
      vi.useRealTimers();
    }
    expect(links.some((link) => link.externalKey === "ABC-12")).toBe(true);
  });

  it("stops when another round took over, rather than write beside it", async () => {
    const stolen = tracker([[item(1)], [item(2)]], {
      async *changedSince() {
        sync!.lockId = "other";
        yield [item(1)];
        yield [item(2)];
      },
    });

    await expect(round(stolen)).rejects.toMatchObject({ status: 409 });
    expect(tasks).toHaveLength(1);
  });
});
