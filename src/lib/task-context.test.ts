import { beforeEach, describe, expect, it, vi } from "vitest";
import sift from "sift";
import { Types } from "mongoose";

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("./db", () => ({ connectDB: vi.fn() }));

const { MAX_EPIC_DESCRIPTION_CHARS, taskContextOf } = await import("./task-context");

type Row = Record<string, unknown>;
const ORGANISATION = new Types.ObjectId("000000000000000000000001");
const PROJECT = new Types.ObjectId();
const ELSEWHERE = new Types.ObjectId();
const TASK = new Types.ObjectId();

const rows: Record<"Task" | "Project" | "User" | "Grant" | "Role", Row[]> = { Task: [], Project: [], User: [], Grant: [], Role: [] };

const plain = (value: unknown): unknown => {
  if (value instanceof Types.ObjectId) return String(value);
  if (value instanceof Date || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(plain);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
};

// A field nobody asked for is not answered, so a read that forgets one fails here too
function query(name: keyof typeof rows, filter: Row, projection: string | undefined, one: boolean) {
  let fields = projection;
  const chain = {
    select: (asked: string) => ((fields = asked), chain),
    lean: async () => {
      const found = rows[name]
        .filter((row) => sift(plain(filter) as never)(plain(row)))
        .map((row) => (fields ? Object.fromEntries(["_id", ...fields.split(" ")].filter((f) => f in row).map((f) => [f, row[f]])) : row));
      return one ? (found[0] ?? null) : found;
    },
  };
  return chain;
}

const collection = (name: keyof typeof rows) => ({
  find: vi.fn((filter: Row, projection?: string) => query(name, filter, projection, false)),
  findOne: (filter: Row, projection?: string) => query(name, filter, projection, true),
  findById: (id: unknown, projection?: string) => query(name, { _id: id }, projection, true),
});

const db = {
  organisation: ORGANISATION,
  Task: collection("Task"),
  Project: collection("Project"),
  User: collection("User"),
  Grant: collection("Grant"),
  Role: collection("Role"),
};

let owner: Types.ObjectId;

const grant = (object: Types.ObjectId, relation = "member") =>
  rows.Grant.push({ _id: new Types.ObjectId(), subject: owner, objectType: "project", object, relation });

let number = 100;
function task(title: string, over: Row = {}): Types.ObjectId {
  const _id = new Types.ObjectId();
  rows.Task.push({ _id, project: PROJECT, taskNumber: ++number, title, status: "todo", description: "", archivedAt: null, blockedBy: [], relations: [], ...over });
  return _id;
}

const claimed = () => rows.Task[0];
const project = () => rows.Project[0];
const context = (readerId: string | null = String(owner)) =>
  taskContextOf(db as never, { projectId: String(PROJECT), taskId: String(TASK), readerId });

beforeEach(() => {
  vi.clearAllMocks();
  for (const list of Object.values(rows)) list.length = 0;
  number = 100;
  owner = new Types.ObjectId();
  rows.User.push({ _id: owner, role: "member", organisation: ORGANISATION, deactivatedAt: null });
  rows.Project.push(
    { _id: PROJECT, key: "AP", columns: [], customFields: [] },
    { _id: ELSEWHERE, key: "OPS", columns: [], customFields: [] }
  );
  grant(PROJECT);
  task("The claimed task", { _id: TASK, taskNumber: 1 });
  number = 100;
});

describe("the tasks around a claimed one", () => {
  it("names each with its column and its kind of link, both ways, the nearest kind first", async () => {
    claimed().relations = [
      { task: task("Related"), type: "relates" },
      { task: task("The same work"), type: "duplicates" },
      { task: task("A part of it"), type: "parent_of" },
    ];
    claimed().blockedBy = [task("The blocker", { status: "done" })];
    task("Waiting for it", { blockedBy: [TASK] });
    task("Filed twice", { relations: [{ task: TASK, type: "duplicates" }] });

    expect(await context()).toEqual({
      fields: [],
      epic: null,
      links: [
        { kind: "blocked_by", key: "AP-104", title: "The blocker", status: "Done" },
        { kind: "blocks", key: "AP-105", title: "Waiting for it", status: "To Do" },
        { kind: "duplicates", key: "AP-102", title: "The same work", status: "To Do" },
        { kind: "duplicated_by", key: "AP-106", title: "Filed twice", status: "To Do" },
        { kind: "parent_of", key: "AP-103", title: "A part of it", status: "To Do" },
        { kind: "relates", key: "AP-101", title: "Related", status: "To Do" },
      ],
    });
  });

  it("names a link held by both tasks once", async () => {
    const other = task("Related", { relations: [{ task: TASK, type: "relates" }] });
    claimed().relations = [{ task: other, type: "relates" }];

    expect((await context())?.links).toHaveLength(1);
  });

  it("gives the epic with its description, and not again among the links", async () => {
    task("The epic", { description: "Why all of this", relations: [{ task: TASK, type: "parent_of" }] });

    expect(await context()).toMatchObject({
      epic: { key: "AP-101", title: "The epic", status: "To Do", description: "Why all of this", descriptionCut: false },
      links: [],
    });
  });

  it("sends the start of a description no worker would quote whole, and says it did", async () => {
    const epic = task("The epic", { description: "d".repeat(MAX_EPIC_DESCRIPTION_CHARS), relations: [{ task: TASK, type: "parent_of" }] });
    expect((await context())?.epic).toMatchObject({ descriptionCut: false });

    rows.Task.find(({ _id }) => _id === epic)!.description = `${"d".repeat(MAX_EPIC_DESCRIPTION_CHARS)}!`;
    expect((await context())?.epic).toMatchObject({ description: "d".repeat(MAX_EPIC_DESCRIPTION_CHARS), descriptionCut: true });
  });

  it("keeps another link the epic has to the task", async () => {
    task("The epic", { blockedBy: [TASK], relations: [{ task: TASK, type: "parent_of" }] });

    expect(await context()).toMatchObject({ epic: { key: "AP-101" }, links: [{ kind: "blocks", key: "AP-101" }] });
  });

  it("orders the links other tasks hold by number, whatever order they are read in", async () => {
    for (const taskNumber of [30, 10, 20]) task("Waiting", { taskNumber, blockedBy: [TASK] });

    expect((await context())?.links.map(({ key }) => key)).toEqual(["AP-10", "AP-20", "AP-30"]);
  });

  it("does not hold the server up by comparing every link with every other", async () => {
    claimed().relations = Array.from({ length: 400 }, () => ({ task: task("Related"), type: "relates" }));
    const converted = vi.spyOn(Types.ObjectId.prototype, "toString");

    expect((await context())?.links).toHaveLength(400);
    expect(converted.mock.calls.length).toBeLessThan(40_000);
    converted.mockRestore();
  });

  it("picks the epic the board shows when two hold the task, and keeps the other as a link", async () => {
    task("Later", { taskNumber: 9, relations: [{ task: TASK, type: "parent_of" }] });
    task("Earlier", { taskNumber: 4, relations: [{ task: TASK, type: "parent_of" }] });

    expect(await context()).toMatchObject({ epic: { key: "AP-4" }, links: [{ kind: "child_of", key: "AP-9" }] });
  });

  it("calls a column what the board calls it", async () => {
    project().columns = [{ id: "qa", label: "Being Checked", role: "review", order: 0 }];
    claimed().blockedBy = [task("One", { status: "qa" }), task("Two", { status: "gone" })];

    expect((await context())?.links.map((link) => link.status)).toEqual(["Being Checked", "gone"]);
  });

  it("leaves out archived and deleted tasks, the epic included", async () => {
    const archivedAt = new Date();
    claimed().blockedBy = [task("Archived blocker", { archivedAt }), new Types.ObjectId()];
    claimed().relations = [{ task: task("Archived elsewhere", { archivedAt, project: ELSEWHERE }), type: "relates" }];
    task("Archived epic", { archivedAt, relations: [{ task: TASK, type: "parent_of" }] });
    grant(ELSEWHERE);

    expect(await context()).toEqual({ fields: [], epic: null, links: [] });
  });
});

describe("what the machine's owner may read", () => {
  it("is nothing without the board, without an account, or with a deactivated one", async () => {
    claimed().blockedBy = [task("The blocker")];
    expect(await context()).not.toBeNull();

    expect(await context(null)).toBeNull();
    rows.Grant.length = 0;
    expect(await context()).toBeNull();
    grant(PROJECT);
    rows.User[0].deactivatedAt = new Date();
    expect(await context()).toBeNull();
  });

  it("names a task of another board by its key alone, and never reads its title", async () => {
    claimed().relations = [{ task: task("Secret elsewhere", { project: ELSEWHERE, taskNumber: 7 }), type: "relates" }];
    grant(ELSEWHERE, "viewer");

    expect((await context())?.links).toEqual([{ kind: "relates", key: "OPS-7" }]);
    const answers = await Promise.all(db.Task.find.mock.results.map((result) => result.value.lean()));
    expect(JSON.stringify(answers)).not.toContain("Secret elsewhere");
  });

  it("says nothing at all of a task on a board they cannot read", async () => {
    claimed().relations = [{ task: task("Secret elsewhere", { project: ELSEWHERE }), type: "relates" }];
    claimed().blockedBy = [task("Secret blocker", { project: ELSEWHERE })];
    task("Secret epic", { project: ELSEWHERE, relations: [{ task: TASK, type: "parent_of" }] });

    expect(await context()).toEqual({ fields: [], epic: null, links: [] });
  });

  it("judges each board by itself, so one they can read does not give away another", async () => {
    const third = new Types.ObjectId();
    rows.Project.push({ _id: third, key: "HR", columns: [], customFields: [] });
    claimed().relations = [
      { task: task("Readable", { project: ELSEWHERE, taskNumber: 7 }), type: "relates" },
      { task: task("Not readable", { project: third, taskNumber: 8 }), type: "relates" },
    ];
    grant(ELSEWHERE);

    expect((await context())?.links).toEqual([{ kind: "relates", key: "OPS-7" }]);
  });

  it("lets an admin read every board without a grant", async () => {
    claimed().relations = [{ task: task("Elsewhere", { project: ELSEWHERE, taskNumber: 7 }), type: "relates" }];
    rows.Grant.length = 0;
    rows.User[0].role = "admin";

    expect((await context())?.links).toEqual([{ kind: "relates", key: "OPS-7" }]);
  });
});

describe("the board's own fields", () => {
  const field = (name: string, fieldType: string, over: Row = {}) => ({ _id: new Types.ObjectId(), name, fieldType, options: [], order: 0, ...over });

  it("read by name, in the board's order, with options as their labels", async () => {
    const options = [
      { id: "opt_a", value: "Frontend", order: 0 },
      { id: "opt_b", value: "Backend", order: 1 },
    ];
    const fields = [
      field("Areas", "multiselect", { options, order: 2 }),
      field("Size", "dropdown", { options: ["S", "M"], order: 1 }),
      field("Launch", "date", { order: 3 }),
      field("Points", "number", { order: 4 }),
      field("Urgent", "checkbox", { order: 5 }),
      field("Notes", "text", { order: 6 }),
    ];
    project().customFields = fields;
    const values = [["opt_b", "opt_a"], "M", "2027-02-01", 0, false, "Ask Anna"];
    claimed().customFieldValues = Object.fromEntries(fields.map(({ _id }, index) => [String(_id), values[index]]));

    expect((await context())?.fields).toEqual([
      { name: "Size", value: "M" },
      { name: "Areas", value: "Frontend, Backend" },
      { name: "Launch", value: "2027-02-01" },
      { name: "Points", value: "0" },
      { name: "Urgent", value: "No" },
      { name: "Notes", value: "Ask Anna" },
    ]);
  });

  it("leave out one that is empty, never filled, archived, gone, or holds an option that is gone", async () => {
    const fields = [
      field("Empty", "text"),
      field("Untouched", "checkbox"),
      field("Archived", "text", { archived: true }),
      field("Stale", "dropdown", { options: [{ id: "opt_a", value: "A" }] }),
      field("None", "multiselect"),
    ];
    project().customFields = fields;
    claimed().customFieldValues = {
      [String(fields[0]._id)]: "",
      [String(fields[2]._id)]: "old",
      [String(fields[3]._id)]: "opt_gone",
      [String(fields[4]._id)]: [],
      [String(new Types.ObjectId())]: "of a deleted field",
    };

    expect((await context())?.fields).toEqual([]);
  });
});
