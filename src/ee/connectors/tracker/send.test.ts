import { beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import type { ScopedDb } from "@/lib/db-scope";
import type { AnyColumn } from "@/lib/columns";
import { ConnectorRefusal } from "../sync";
import { fakeCollection, type Row } from "./fake-collection";
import { ItemRefusal, Unconfirmed, type Outgoing, type RemoteItem, type Tracker, type TrackerStatus } from "./tracker";

const { runImport, updateTask } = vi.hoisted(() => ({ runImport: vi.fn(), updateTask: vi.fn() }));
vi.mock("@/lib/import/engine", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/import/engine")>()), runImport }));
vi.mock("@/lib/task-service", () => ({ updateTask }));

const { LONGEST_ROUND_MS, runRound } = await import("./round");
const { MAX_SENT_PER_ROUND } = await import("./send");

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
const STATUSES = [TODO, PROGRESS, DONE];
const NAMED = COLUMNS.map((column) => (column.id === "doing" ? { ...column, label: "In Progress" } : column));
const SINCE = new Date("2027-01-01T09:00:00Z");

let now: number;
const tick = () => new Date((now += 60_000));

let tasks: Row[];
let links: Row[];
let history: Row[];
let sync: Row | null;
let jira: Map<string, RemoteItem>;
let log: string[];
let refuse: Partial<Record<"item" | "edit" | "move" | "create", () => unknown>>;
let refusedFields: Partial<Record<keyof Outgoing, string>>;
let ways: string[];
let stores: (text: string) => string;
let columns: AnyColumn[];
let statuses: TrackerStatus[];

const same = (a: unknown, b: unknown) => String(a) === String(b);
const db = {
  User: { findOne: () => ({ lean: async () => null }), findOneAndUpdate: async () => ({ _id: new Types.ObjectId() }) },
  Task: fakeCollection(() => tasks, ["project"]),
  TrackerLink: fakeCollection(() => links, ["project"], () => ({
    baseline: {},
    madeHere: false,
    remoteUpdatedAt: null,
    comparedAt: null,
    askedAt: null,
    stale: false,
    gone: false,
    heldStatus: "",
    problem: "",
  })),
  ActivityLog: fakeCollection(() => history, ["project", "customField"]),
  TrackerSync: {
    findOneAndUpdate: async (_filter: unknown, { $set, $setOnInsert }: { $set: object; $setOnInsert: object }) =>
      (sync = { _id: new Types.ObjectId(), cursor: null, target: "", ...$setOnInsert, ...sync, ...$set } as Row),
    updateOne: async (_filter: unknown, { $set }: { $set: object }) => (Object.assign(sync!, $set), { matchedCount: 1 }),
  },
} as unknown as ScopedDb;

/** Jira stores text with the line end it likes */
const stored = (text: string) => `${text}\r\n`;

function change(id: string, over: Partial<RemoteItem>): void {
  jira.set(id, { ...jira.get(id)!, ...over, updatedAt: tick() });
}

function call(name: keyof typeof refuse, id: string, detail: unknown = ""): void {
  log.push([name, id, detail && JSON.stringify(detail)].filter(Boolean).join(" "));
  refuse[name]?.();
}

const taken = (values: Outgoing) => Object.fromEntries(Object.entries(values).filter(([field]) => !(field in refusedFields)));
const asStored = ({ description, ...rest }: Outgoing) => ({ ...rest, ...(description !== undefined && { description: stores(description) }) }) as Partial<RemoteItem>;

const tracker: Tracker = {
  source: "Jira",
  username: "connector-jira",
  displayName: "Jira Sync",
  site: "https://a.example",
  target: "https://a.example ABC",
  types: {},
  statuses: async () => statuses,
  async *changedSince(since) {
    yield [...jira.values()].filter(({ updatedAt }) => !since || updatedAt >= since).sort((a, b) => +a.updatedAt - +b.updatedAt);
  },
  async item(id) {
    call("item", id);
    return jira.get(id) ?? null;
  },
  readsBack: (text) => (stores === stored ? stored(text) : text),
  async edit(id, changes) {
    call("edit", id, changes);
    change(id, asStored(taken(changes)));
    return Object.fromEntries(Object.entries(refusedFields).filter(([field]) => field in changes));
  },
  async move(id, statusIds) {
    call("move", id, statusIds);
    const to = statusIds.find((status) => ways.includes(status));
    if (to) change(id, { status: statuses.find((status) => status.id === to)! });
    return to ?? null;
  },
  async create(type, taskId, values) {
    call("create", type, values);
    const id = String(10001 + jira.size);
    jira.set(id, made(id, { description: "", ...asStored(taken(values)), madeFrom: taskId }));
    refuse.create = undefined;
    return { id, key: jira.get(id)!.key, refused: refusedFields };
  },
};

function made(id: string, over: Partial<RemoteItem> = {}): RemoteItem {
  const at = tick();
  return {
    id,
    key: `ABC-${Number(id) - 10000}`,
    title: "Fix the login",
    description: "Text",
    status: TODO,
    priority: "Medium",
    dueDate: null,
    type: "Story",
    createdAt: at,
    updatedAt: at,
    finishedAt: null,
    madeFrom: null,
    ...over,
  };
}

function task(over: object = {}): Row {
  const at = tick();
  const row = { _id: new Types.ObjectId(), title: "Fix the login", description: "Text", status: "todo", priority: "medium", dueDate: null, archivedAt: null, createdAt: at, updatedAt: at, ...over };
  tasks.push(row);
  return row;
}

function edit(row: Row, over: object): void {
  const createdAt = tick();
  for (const field of Object.keys(over)) history.push({ _id: new Types.ObjectId(), task: row._id, field, createdAt, source: "web" });
  Object.assign(row, over, { updatedAt: createdAt });
}

const round = (newItems: { type: string; since: Date } | null = null) =>
  runRound({ db, projectId: "p1", columns, categories: [], tracker, chosen: {}, newItems });
const STORIES = { type: "Story", since: SINCE };
const writes = () => log.filter((entry) => !entry.startsWith("item"));
const issue = () => jira.get("10001")!;

beforeEach(() => {
  vi.clearAllMocks();
  now = Date.parse("2027-01-01T10:00:00Z");
  [tasks, links, history, log, sync, refuse, refusedFields] = [[], [], [], [], null, {}, {}];
  ways = STATUSES.map(({ id }) => id);
  columns = COLUMNS;
  stores = stored;
  statuses = STATUSES;
  jira = new Map();
  updateTask.mockImplementation(async (_db, _project, id, changes) => {
    const row = tasks.find((one) => same(one._id, id))!;
    Object.assign(row, changes, changes.dueDate && { dueDate: new Date(changes.dueDate) }, { updatedAt: tick() });
    return { ok: true, data: { ...row } };
  });
  runImport.mockImplementation(async (_db, _project, _actor, bundle, mapping) => {
    for (const one of bundle.tasks) task({ title: one.title, description: one.description, status: mapping.statuses[one.status], externalRef: { source: "Jira", id: one.id } });
    return { created: bundle.tasks.length };
  });
});

describe("a change made here", () => {
  beforeEach(async () => {
    jira.set("10001", made("10001"));
    await round();
    log = [];
  });

  it("is sent, only the fields that changed, and the next round has nothing to do on either side", async () => {
    edit(tasks[0], { title: "Mine", priority: "urgent", dueDate: new Date("2027-03-01"), status: "doing" });

    expect(await round()).toEqual({ created: 0, updated: 0, sent: 1, problems: 0, more: false });
    expect(writes()).toEqual(['edit 10001 {"title":"Mine","priority":"urgent","dueDate":"2027-03-01"}', 'move 10001 ["2"]']);

    log = [];
    change("10001", { priority: "Highest" });
    updateTask.mockClear();
    expect(await round()).toMatchObject({ updated: 0, sent: 0 });
    expect(writes()).toEqual([]);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it("leaves alone what was changed there meanwhile in another field", async () => {
    edit(tasks[0], { title: "Mine" });
    change("10001", { priority: "High" });

    await round();

    expect(writes()).toEqual(['edit 10001 {"title":"Mine"}']);
    expect(tasks[0]).toMatchObject({ title: "Mine", priority: "high" });
  });

  it("gives way to a later change there that the search had not told of yet", async () => {
    edit(tasks[0], { title: "Mine" });
    const late = { ...issue(), title: "Theirs", updatedAt: tick() };
    const pages = vi.spyOn(tracker, "changedSince").mockImplementation(async function* () {});
    jira.set("10001", late);

    await round();
    pages.mockRestore();

    expect(writes()).toEqual([]);
    expect(tasks[0].title).toBe("Theirs");
  });

  it("costs no question when nothing that is compared has changed", async () => {
    edit(tasks[0], { comments: 1 });
    await round();
    await round();

    expect(log).toEqual([]);
    expect(links[0].comparedAt).toEqual(tasks[0].updatedAt);
  });

  it("does not send a description into an issue that was written there", async () => {
    edit(tasks[0], { description: "Mine" });

    await round();

    expect(log).toEqual([]);
    expect(issue().description).toBe("Text");
  });

  it("is not sent from an archived task, which catches up with the issue once it is back", async () => {
    edit(tasks[0], { title: "Mine", archivedAt: new Date() });
    change("10001", { priority: "High" });
    await round();
    expect(log).toEqual([]);
    expect(links[0].stale).toBe(true);

    Object.assign(tasks[0], { archivedAt: null });
    links[0].comparedAt = tasks[0].updatedAt;
    await round();
    expect(tasks[0].priority).toBe("high");
    expect(issue().title).toBe("Mine");
  });

  it("waits while there is more to read", async () => {
    edit(tasks[0], { title: "Mine" });
    for (let n = 2; n < 1100; n++) jira.set(String(10000 + n), made(String(10000 + n)));

    expect(await round()).toMatchObject({ more: true, sent: 0 });
    expect(await round()).toMatchObject({ more: false, sent: 1 });
  }, 20_000);
});

describe("a status", () => {
  beforeEach(async () => {
    jira.set("10001", made("10001"));
    await round();
    log = [];
  });

  it("is moved first on a finished issue, which may refuse edits", async () => {
    edit(tasks[0], { status: "done" });
    await round();
    log = [];

    edit(tasks[0], { status: "doing", title: "Mine" });
    await round();

    expect(writes()).toEqual(['move 10001 ["2"]', 'edit 10001 {"title":"Mine"}']);
  });

  it("goes to the usual one of those that land in the column, in whatever order Jira lists them", async () => {
    statuses = [{ id: "4", name: "Cancelled", group: "done" }, ...STATUSES];
    ways = ["4", "3"];
    edit(tasks[0], { status: "done" });

    await round();

    expect(issue().status).toBe(DONE);
  });

  it("is not sent between two columns that mean the same there", async () => {
    edit(tasks[0], { status: "doing" });
    await round();
    log = [];

    edit(tasks[0], { status: "check" });
    expect(await round()).toMatchObject({ sent: 0, problems: 0 });
    expect(writes()).toEqual([]);

    change("10001", { title: "Theirs" });
    await round();
    expect(tasks[0]).toMatchObject({ title: "Theirs", status: "check" });
  });

  it("the workflow has no way to is a problem said once, and tried again after the next change", async () => {
    ways = ["2"];
    edit(tasks[0], { status: "done", title: "Mine" });

    expect(await round()).toMatchObject({ sent: 1, problems: 1 });
    expect(links[0].problem).toContain("no way from Open");
    expect(issue().title).toBe("Mine");

    log = [];
    expect(await round()).toMatchObject({ sent: 0, problems: 0 });
    expect(writes()).toEqual([]);
    expect(links[0].problem).toContain("no way");

    ways = ["3"];
    edit(tasks[0], { priority: "low" });
    expect(await round()).toMatchObject({ sent: 1, problems: 0 });
    expect(issue().status).toBe(DONE);
    expect(links[0].problem).toBe("");
  });
});

describe("what Jira does not take", () => {
  beforeEach(async () => {
    jira.set("10001", made("10001"));
    await round();
    log = [];
  });

  it("is named, and the rest goes through", async () => {
    refusedFields = { priority: "It is not on the screen." };
    edit(tasks[0], { title: "Mine", priority: "low" });

    expect(await round()).toMatchObject({ sent: 1, problems: 1 });
    expect(issue()).toMatchObject({ title: "Mine", priority: "Medium" });
    expect(links[0].problem).toBe("Jira did not take the priority: It is not on the screen.");
    expect(tasks[0].priority).toBe("low");
  });

  it("does not stop the other tasks when it concerns one issue, and is not asked again until something changes", async () => {
    jira.set("10002", made("10002"));
    await round();
    log = [];
    for (const row of tasks) edit(row, { title: "Mine" });
    refuse.edit = () => {
      refuse.edit = undefined;
      throw new ItemRefusal("Jira refused: read only");
    };

    expect(await round()).toMatchObject({ sent: 1, problems: 1 });
    expect(links.map(({ problem }) => problem)).toEqual(["Jira refused: read only", ""]);

    log = [];
    await round();
    expect(writes()).toEqual([]);

    edit(tasks[0], { priority: "low" });
    await round();
    expect(writes()).toEqual(['edit 10001 {"title":"Mine","priority":"low"}']);
  });

  it("is no problem any more once the change is taken back here", async () => {
    refuse.edit = () => {
      throw new ItemRefusal("read only");
    };
    edit(tasks[0], { title: "Mine" });
    await round();
    expect(links[0].problem).toBe("read only");

    edit(tasks[0], { title: "Fix the login" });
    expect(await round()).toMatchObject({ problems: 0 });
    expect(links[0].problem).toBe("");
  });

  it("stops the round when it concerns the whole account, and the change goes with the next one", async () => {
    edit(tasks[0], { title: "Mine" });
    refuse.edit = () => {
      throw new ConnectorRefusal("Try again in 30 seconds.", 502);
    };
    await expect(round()).rejects.toThrow("in 30 seconds");

    refuse = {};
    expect(await round()).toMatchObject({ sent: 1 });
  });

  it("is said of an issue that is gone, whose task stays", async () => {
    edit(tasks[0], { title: "Mine" });
    jira.clear();

    expect(await round()).toMatchObject({ problems: 1 });
    expect(links[0]).toMatchObject({ gone: true, problem: expect.stringContaining("ABC-1 is no longer in Jira") });
    expect(tasks).toHaveLength(1);

    expect(await round()).toMatchObject({ problems: 0 });
  });
});

const broken = () => {
  throw new ConnectorRefusal("Try again in 30 seconds.", 502);
};
/** Breaks off the round at the nth read of an issue */
const breakAtRead = (nth: number) => {
  let reads = 0;
  refuse.item = () => {
    if (++reads === nth) broken();
  };
};

describe("a round that breaks off", () => {
  const breaksOff = async (newItems: typeof STORIES | null = null) => {
    await expect(round(newItems)).rejects.toThrow("in 30 seconds");
    refuse = {};
  };

  it("after a move does not take the task back out of its column", async () => {
    columns = NAMED;
    jira.set("10001", made("10001"));
    await round();
    edit(tasks[0], { status: "check" });
    breakAtRead(2);
    await breaksOff();
    expect(issue().status).toBe(PROGRESS);

    expect(await round()).toMatchObject({ updated: 0, problems: 0 });
    expect(tasks[0].status).toBe("check");
    expect(links[0].sending).toEqual({});
  });

  it("without an answer to the move does not either", async () => {
    columns = NAMED;
    const row = task({ status: "check" });
    const move = tracker.move;
    vi.spyOn(tracker, "move").mockImplementationOnce(async (...args) => {
      await move(...args);
      throw new Unconfirmed("Try again in 30 seconds.", 502);
    });
    await breaksOff(STORIES);

    await round(STORIES);
    expect(row.status).toBe("check");
    expect(issue().status).toBe(PROGRESS);
  });

  it.each([
    ["when Jira refused it", broken],
    ["when nobody knows whether Jira did it", () => {
      throw new Unconfirmed("Try again in 30 seconds.", 502);
    }],
  ])("before a move and then back again here does not undo the same move made there later, %s", async (_when, breaks) => {
    jira.set("10001", made("10001"));
    await round();
    edit(tasks[0], { status: "done" });
    refuse.move = breaks;
    await breaksOff();
    edit(tasks[0], { status: "todo" });
    await round();
    expect(links[0].sending).toEqual({});

    change("10001", { status: DONE });
    await round();
    expect(tasks[0].status).toBe("done");
    expect(issue().status).toBe(DONE);
  });

  it("because Jira refused a move does not take the same move made there before the next one for its own", async () => {
    jira.set("10001", made("10001"));
    await round();
    edit(tasks[0], { status: "done", title: "Mine" });
    refuse.move = broken;
    await breaksOff();
    edit(tasks[0], { status: "todo" });
    change("10001", { status: DONE });

    await round();
    expect(tasks[0]).toMatchObject({ status: "done", title: "Mine" });
    expect(issue()).toMatchObject({ status: DONE, title: "Mine" });
  });

  it("before a description was taken leaves alone what somebody writes there since", async () => {
    const row = task();
    await round(STORIES);
    edit(row, { description: "Second" });
    refuse.edit = broken;
    await breaksOff(STORIES);
    change("10001", { description: "A person wrote this" });

    await round(STORIES);
    edit(row, { description: "Third" });
    await round(STORIES);
    expect(issue().description).toBe("A person wrote this");
  });

  it("without an answer to an edit that never arrived sends it again", async () => {
    const row = task();
    await round(STORIES);
    edit(row, { description: "Second" });
    refuse.edit = () => {
      throw new Unconfirmed("Try again in 30 seconds.", 502);
    };
    await breaksOff(STORIES);

    await round(STORIES);
    expect(issue().description).toBe(stored("Second"));
  });

  it("without an answer to a new issue that left out its description says so", async () => {
    refusedFields = { description: "Not on the screen." };
    task();
    const create = tracker.create;
    vi.spyOn(tracker, "create").mockImplementationOnce(async (...args) => {
      await create(...args);
      throw new Unconfirmed("Try again in 30 seconds.", 502);
    });
    await breaksOff(STORIES);

    expect(await round(STORIES)).toMatchObject({ problems: 1 });
    expect(links[0].problem).toContain("description");
  });

  it("before a description was taken sends it with the next one", async () => {
    const row = task();
    await round(STORIES);
    edit(row, { description: "Second" });
    refuse.edit = broken;
    await breaksOff(STORIES);

    await round(STORIES);
    expect(issue().description).toBe(stored("Second"));
  });

  it.each([
    ["before it read the new issue", () => breakAtRead(1)],
    ["before it heard of the new issue", () => {
      const create = tracker.create;
      vi.spyOn(tracker, "create").mockImplementationOnce(async (...args) => {
        await create(...args);
        throw new Unconfirmed("Try again in 30 seconds.", 502);
      });
    }],
  ])("%s keeps what somebody did in it since", async (_when, arrange) => {
    const row = task({ priority: "high" });
    arrange();
    await breaksOff(STORIES);
    change("10001", { title: "Theirs", description: "A person wrote this", status: DONE });

    await round(STORIES);
    edit(row, { description: "Mine" });
    await round(STORIES);

    expect(issue()).toMatchObject({ title: "Theirs", description: "A person wrote this", status: DONE });
    expect(row).toMatchObject({ title: "Theirs", status: "done", priority: "high", description: "Mine" });
  });

  it("before it read the new issue still moves it to its column, whatever else was touched there", async () => {
    const row = task({ status: "doing" });
    breakAtRead(1);
    await breaksOff(STORIES);
    change("10001", { title: "Theirs" });

    await round(STORIES);
    expect(row).toMatchObject({ title: "Theirs", status: "doing" });
    expect(issue().status).toBe(PROGRESS);
  });
});

describe("a task made here", () => {
  it("stays here until somebody chose an issue type, and so do the ones made before", async () => {
    task();
    await round();
    await round({ type: "Story", since: tick() });

    expect(log).toEqual([]);
    expect(links).toEqual([]);
  });

  it("becomes an issue, linked, moved to its column, and nothing comes back", async () => {
    const row = task({ status: "doing", priority: "high", description: "Steps" });

    expect(await round(STORIES)).toMatchObject({ created: 0, updated: 0, sent: 1, problems: 0 });
    expect(writes()).toEqual([
      'create Story {"title":"Fix the login","priority":"high","dueDate":null,"description":"Steps"}',
      'move 10001 ["2"]',
    ]);
    expect(row.externalRef).toEqual({ source: "Jira", id: "ABC-1" });
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ externalId: "10001", externalKey: "ABC-1", madeHere: true, askedAt: null, problem: "" });

    log = [];
    expect(await round(STORIES)).toEqual({ created: 0, updated: 0, sent: 0, problems: 0, more: false });
    expect(writes()).toEqual([]);
    expect(row).toMatchObject({ status: "doing", description: "Steps" });
  });

  it("is not asked for when it came from another tracker's file or is archived", async () => {
    task({ externalRef: { source: "Trello", id: "x" } });
    task({ archivedAt: new Date() });

    await round(STORIES);

    expect(log).toEqual([]);
  });

  it("sends its later descriptions, until somebody writes one there", async () => {
    const row = task();
    await round(STORIES);

    edit(row, { description: "Second" });
    await round(STORIES);
    expect(issue().description).toBe(stored("Second"));

    change("10001", { description: "Theirs" });
    edit(row, { description: "Third" });
    await round(STORIES);
    await round(STORIES);
    expect(issue().description).toBe("Theirs");
    expect(row.description).toBe("Third");
  });

  it("sends its later descriptions also when Jira words them its own way", async () => {
    stores = (text) => text.replace(/(https:\S+)/g, "[$1]($1)");
    const row = task({ description: "See https://a.example" });
    await round(STORIES);
    expect(issue().description).toContain("](");

    edit(row, { description: "Second https://a.example" });
    expect(await round(STORIES)).toMatchObject({ sent: 1, problems: 0 });
    expect(issue().description).toMatch(/^Second/);
    edit(row, { description: "Third" });
    expect(await round(STORIES)).toMatchObject({ sent: 1, problems: 0 });
    expect(issue().description).toBe("Third");
  });

  it("takes the text of a write that broke off for its own, and sends what changed since", async () => {
    const row = task();
    await round(STORIES);
    edit(row, { description: "Second" });
    const send = tracker.edit;
    vi.spyOn(tracker, "edit").mockImplementationOnce(async (...args) => {
      await send(...args);
      throw new Unconfirmed("Jira could not be reached.", 502);
    });
    await expect(round(STORIES)).rejects.toThrow("could not be reached");

    edit(row, { description: "Third" });
    await round(STORIES);
    expect(issue().description).toBe(stored("Third"));
  });

  it("does not take somebody's text there for its own after Jira refused the one from here", async () => {
    const row = task();
    await round(STORIES);
    edit(row, { description: "Second" });
    refuse.edit = () => {
      throw new ItemRefusal("read only");
    };
    await round(STORIES);
    refuse = {};
    change("10001", { description: "Theirs" });

    await round(STORIES);

    expect(issue().description).toBe("Theirs");
  });

  it("that Jira refuses says why, and is asked for again once it changes", async () => {
    const row = task();
    refuse.create = () => {
      throw new ItemRefusal("Jira refused: Team is required");
    };

    expect(await round(STORIES)).toMatchObject({ sent: 0, problems: 1 });
    expect(links[0].problem).toContain("Team is required");

    log = [];
    await round(STORIES);
    expect(log).toEqual([]);

    refuse = {};
    edit(row, { title: "Renamed" });
    expect(await round(STORIES)).toMatchObject({ sent: 1, problems: 0 });
    expect(links).toHaveLength(1);
  });

  it("whose new issue cannot be read says so, and the other tasks go on", async () => {
    task();
    task();
    refuse.item = () => {
      refuse.item = undefined;
      throw new ItemRefusal("The Jira account is not allowed to do this.");
    };

    expect(await round(STORIES)).toMatchObject({ sent: 2, problems: 1 });
    expect(links.map(({ problem }) => problem)).toEqual(["The Jira account is not allowed to do this.", ""]);
  });

  it("is asked for again at once when another issue type was chosen", async () => {
    task();
    refuse.create = () => {
      throw new ItemRefusal("no such type");
    };
    await round(STORIES);
    refuse = {};

    expect(await round({ ...STORIES, type: "Task" })).toMatchObject({ sent: 1 });
  });

  it("is not made twice when Jira made it and the answer was lost", async () => {
    const row = task({ description: "Steps" });
    const create = tracker.create;
    vi.spyOn(tracker, "create").mockImplementationOnce(async (...args) => {
      await create(...args);
      throw new Unconfirmed("Jira did not confirm", 502);
    });
    await expect(round(STORIES)).rejects.toThrow("did not confirm");
    expect(jira.size).toBe(1);

    expect(await round(STORIES)).toMatchObject({ created: 0, updated: 0 });
    await round(STORIES);

    expect(jira.size).toBe(1);
    expect(tasks).toHaveLength(1);
    expect(row).toMatchObject({ description: "Steps", externalRef: { source: "Jira", id: "ABC-1" } });
    expect(links).toMatchObject([{ externalId: "10001", askedAt: null, problem: "" }]);
  });

  it("whose answer was lost waits an hour for the issue to turn up, whatever changes meanwhile", async () => {
    const row = task();
    refuse.create = () => {
      throw new Unconfirmed("Jira did not confirm", 502);
    };
    await expect(round(STORIES)).rejects.toThrow();
    refuse = {};
    edit(row, { title: "Renamed" });
    await round(STORIES);
    expect(jira.size).toBe(0);

    links[0].askedAt = new Date(Date.now() - 61 * 60_000);
    await round(STORIES);
    expect(jira.size).toBe(1);
  });

  it("is asked for again by the next round when Jira would not answer anybody", async () => {
    task();
    refuse.create = () => {
      throw new ConnectorRefusal("Try again in 30 seconds.", 502);
    };
    await expect(round(STORIES)).rejects.toThrow();
    refuse = {};

    expect(await round(STORIES)).toMatchObject({ sent: 1 });
  });

  it("says which of its fields Jira left out", async () => {
    refusedFields = { priority: "Not on the screen.", description: "Not on the screen." };
    task({ priority: "high" });

    expect(await round(STORIES)).toMatchObject({ sent: 1, problems: 1 });
    expect(links[0].problem).toContain("priority");
    expect(links[0].problem).toContain("description");
  });
});

it("sends so many in one round and says there is more", async () => {
  for (let n = 0; n < MAX_SENT_PER_ROUND + 3; n++) task();

  expect(await round(STORIES)).toMatchObject({ sent: MAX_SENT_PER_ROUND, more: true });
  expect(await round(STORIES)).toMatchObject({ sent: 3, more: false });
});

it("leaves what is unsent to the next round when this one's time is over", async () => {
  task();
  task();
  const create = tracker.create;
  vi.spyOn(tracker, "create").mockImplementationOnce(async (...args) => {
    vi.setSystemTime(Date.now() + LONGEST_ROUND_MS + 1);
    return create(...args);
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    expect(await round(STORIES)).toMatchObject({ sent: 1, more: true });
  } finally {
    vi.useRealTimers();
  }
});
