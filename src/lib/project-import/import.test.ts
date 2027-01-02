import { describe, it, expect, vi, beforeEach } from "vitest";
import { gzipSync } from "node:zlib";
import mongoose, { Types } from "mongoose";
import { PROJECT_EXPORT_FORMAT, PROJECT_EXPORT_VERSION } from "@/lib/project-export";
import type { ScopedDb } from "@/lib/db-scope";

const { uploads, storageLimit, pmUser } = vi.hoisted(() => ({
  uploads: { bytesStored: vi.fn(), restoreFiles: vi.fn(), restoreChunks: vi.fn(), discardProject: vi.fn() },
  storageLimit: vi.fn(),
  pmUser: vi.fn(),
}));

vi.mock("@/lib/upload-ownership", () => ({ UPLOAD_BUCKET: "uploads", organisationUploads: () => uploads }));
vi.mock("@/lib/organisation-limits", () => ({ storageLimitOf: storageLimit }));
vi.mock("@/lib/pm/pm-user", () => ({ PM_USERNAME: "pm", getPmUser: pmUser }));

const { parseOptions, runProjectImport } = await import("./import");
const { ImportFileError, spoolExport } = await import("./spool");

const { EJSON } = mongoose.mongo.BSON;
const id = () => new Types.ObjectId();
type Row = Record<string, unknown>;

const IMPORTER = id();
const ALICE_HERE = id();
const GONE_HERE = id();
const PM_HERE = id();

function exportFile(extra: Row[] = [], roles: Row[] = [], boardRules?: Row[]) {
  const project = id();
  const task = id();
  const alice = id();
  const bob = id();
  const pm = id();
  const ghost = id();
  const file = id();
  const rows = [
    { collection: "Project", document: { _id: project, key: "MOON", name: "Moon", createdBy: alice, taskCounter: 3, ...(boardRules ? { boardRules } : {}) } },
    { collection: "Task", document: { _id: task, project, taskNumber: 3, title: "t", assignee: bob, watchers: [alice, bob], createdBy: ghost } },
    { collection: "Comment", document: { _id: id(), task, author: bob, body: "b" } },
    { collection: "ActivityLog", document: { _id: id(), task, project, user: pm, action: "updated" } },
    { collection: "Grant", document: { _id: id(), subject: alice, relation: "member", objectType: "project", object: project } },
    { collection: "Grant", document: { _id: id(), subject: bob, relation: "member", objectType: "project", object: project } },
    ...extra.map((document) => ({ collection: "Grant", document: { ...document, object: project } })),
    ...roles.map((document) => ({ collection: "Role", document })),
    { collection: "User", document: { _id: alice, username: "alice", fullName: "Alice" } },
    { collection: "User", document: { _id: bob, username: "bob", fullName: "Bob B" } },
    { collection: "User", document: { _id: pm, username: "pm", fullName: "PM Agent" } },
    { collection: "uploads.files", document: { _id: file, length: 500, metadata: { project: project.toHexString(), uploadedBy: alice.toHexString() } } },
    { collection: "uploads.chunks", document: { _id: id(), files_id: file, n: 0, data: new mongoose.mongo.Binary(Buffer.alloc(500)) } },
  ];
  const header = { format: PROJECT_EXPORT_FORMAT, version: PROJECT_EXPORT_VERSION, project, exportedAt: new Date("2026-12-01T00:00:00Z") };
  const gz = gzipSync(Buffer.from([header, ...rows].map((row) => `${EJSON.stringify(row, { relaxed: false })}\n`).join("")));
  return { project, alice, bob, ghost, gz };
}

const streamOf = (options: unknown, gz: Buffer) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(Buffer.concat([Buffer.from(`${JSON.stringify(options)}\n`), gz])));
      controller.close();
    },
  });

function fakeDb({ projects = [] as Row[], failOn = "", roles = [] as Row[] } = {}) {
  const accounts: Row[] = [
    { _id: ALICE_HERE, username: "alice", fullName: "Alice Here", kind: "human", deactivatedAt: null },
    { _id: GONE_HERE, username: "carol", fullName: "Carol", kind: "human", deactivatedAt: new Date() },
    { _id: id(), username: "machine", fullName: "Bot", kind: "machine", deactivatedAt: null },
    { _id: PM_HERE, username: "pm", fullName: "PM Agent", kind: "machine", deactivatedAt: null },
  ];
  const writes: { model: string; rows: Row[]; options?: unknown }[] = [];
  const deleted: string[] = [];
  const created: Row[] = [];
  const lean = <T>(value: T) => ({ select: () => ({ lean: async () => value }), lean: async () => value });
  const writer = (model: string) => ({
    insertMany: async (rows: Row[], options?: unknown) => {
      if (failOn === model) throw new Error(`${model} failed`);
      writes.push({ model, rows, options });
      return rows;
    },
    create: async (row: Row) => {
      writes.push({ model, rows: [row] });
      return row;
    },
    deleteMany: async () => {
      deleted.push(model);
      return { deletedCount: 0 };
    },
    deleteOne: async () => {
      deleted.push(model);
      return { deletedCount: 0 };
    },
    find: () => lean([]),
  });
  const db = {
    organisation: id(),
    Project: { ...writer("Project"), find: () => lean(projects) },
    User: {
      find: (filter: { username?: { $in: string[] }; _id?: { $in: string[] }; kind?: unknown }) =>
        lean(
          accounts.filter((account) =>
            (filter.username ? filter.username.$in.includes(String(account.username)) : filter._id!.$in.map(String).includes(String(account._id))) &&
            !(filter.kind && account.kind === "machine")
          )
        ),
      exists: async ({ username }: { username: string }) => accounts.some((account) => account.username === username) || created.some((row) => row.username === username),
      create: async (row: Row) => {
        const saved = { ...row, _id: id() };
        created.push(saved);
        return saved;
      },
      deleteMany: async () => {
        deleted.push("User");
        return { deletedCount: created.length };
      },
    },
    Role: { find: ({ nameKey }: { nameKey: { $in: string[] } }) => lean(roles.filter((role) => nameKey.$in.includes(String(role.nameKey)))) },
    Sprint: writer("Sprint"),
    Task: writer("Task"),
    Comment: writer("Comment"),
    ActivityLog: writer("ActivityLog"),
    ProjectAuditLog: writer("ProjectAuditLog"),
    Grant: writer("Grant"),
  };
  return { db: db as unknown as ScopedDb, writes, deleted, created };
}

beforeEach(() => {
  vi.clearAllMocks();
  uploads.bytesStored.mockResolvedValue(0);
  storageLimit.mockResolvedValue({ bytes: 0, raisedBy: null });
  pmUser.mockResolvedValue({ _id: id(), username: "pm", fullName: "PM Agent", kind: "machine" });
});

async function run(options: Row, dryRun: boolean, setup: Parameters<typeof fakeDb>[0] = {}, extra: Row[] = []) {
  const file = exportFile(extra);
  const fake = fakeDb(setup);
  const spooled = await spoolExport(streamOf(options, file.gz));
  try {
    const report = await runProjectImport(fake.db, IMPORTER, spooled, parseOptions(spooled.options), { dryRun });
    return { report, ...fake, file };
  } finally {
    await spooled.dispose();
  }
}

describe("parseOptions", () => {
  it.each([[[]], [{ key: 3 }], [{ name: false }], [{ people: [] }], [{ people: { nope: null } }], [{ people: { [id().toHexString()]: "bob" } }]])("refuses %j", (raw) => {
    expect(() => parseOptions(raw)).toThrow(ImportFileError);
  });

  it("takes a key, a name and people mapped to accounts or to placeholders", () => {
    const person = id().toHexString();
    const account = id().toHexString();
    expect(parseOptions({ key: "X", name: "Y", people: { [person]: account, [id().toHexString()]: null } })).toMatchObject({ key: "X", name: "Y" });
  });
});

describe("a dry run", () => {
  it("matches people by username, says who has no account here, and writes nothing", async () => {
    const { report, writes, created } = await run({}, true);
    expect(writes).toEqual([]);
    expect(created).toEqual([]);
    expect(report).toMatchObject({ dryRun: true, refusal: null, project: { key: "MOON", sourceKey: "MOON", keyTaken: false }, counts: { tasks: 1, comments: 1, files: 1, fileBytes: 500 } });
    const people = Object.fromEntries(report.people.map((person) => [person.username, person.match]));
    expect(people.alice).toMatchObject({ id: String(ALICE_HERE), active: true, chosen: false });
    expect(people.bob).toBeNull();
    expect(people.pm).toMatchObject({ id: "", username: "pm" });
    expect(people[""]).toBeNull();
  });

  it("asks for another key when the board's is taken here, by a key or a former one", async () => {
    expect((await run({}, true, { projects: [{ key: "SUN", formerKeys: ["MOON"] }] })).report).toMatchObject({ project: { keyTaken: true }, refusal: expect.stringMatching(/MOON is already used/) });
    expect((await run({ key: "sun-2" }, true, { projects: [{ key: "MOON" }] })).report).toMatchObject({ project: { key: "SUN-2", keyTaken: false }, refusal: null });
    expect((await run({ key: "9lives" }, true)).report.refusal).toMatch(/starts with a letter/);
  });

  it("refuses files that would pass the organisation's storage", async () => {
    uploads.bytesStored.mockResolvedValue(1024 * 1024 - 100);
    storageLimit.mockResolvedValue({ bytes: 1024 * 1024, raisedBy: "pro" });
    expect((await run({}, true)).report.refusal).toMatch(/file storage left/);
  });

  it("refuses a person mapped to an account this organisation does not have, a machine included", async () => {
    const file = exportFile();
    const spooled = await spoolExport(streamOf({}, file.gz));
    try {
      const fake = fakeDb();
      await expect(runProjectImport(fake.db, IMPORTER, spooled, { people: { [file.bob.toHexString()]: id().toHexString() } }, { dryRun: true })).rejects.toThrow(/does not have/);
    } finally {
      await spooled.dispose();
    }
  });
});

describe("an import", () => {
  it("writes the board last, after its rows, with deactivated placeholders for people with no account", async () => {
    const { report, writes, created, file } = await run({ key: "SUN" }, false);
    expect(report.created).toMatchObject({ key: "SUN", placeholders: 2, grants: 2 });
    expect(writes.map((write) => write.model)).toEqual(["Task", "Comment", "ActivityLog", "Grant", "ProjectAuditLog", "Project"]);
    for (const write of writes.filter((w) => w.model !== "Grant" && w.model !== "ProjectAuditLog")) expect(write.options).toEqual({ timestamps: false });

    expect(created.map((row) => [row.username, row.fullName, !!row.deactivatedAt, row.kind])).toEqual([
      ["bob", "Bob B", true, "human"],
      ["former-member", "Former member", true, "human"],
    ]);
    const [bobHere, ghostHere] = created.map((row) => row._id);
    const task = writes.find((w) => w.model === "Task")!.rows[0];
    expect(task.assignee).toBeNull();
    expect(task.watchers).toEqual([ALICE_HERE]);
    expect(task.createdBy).toEqual(ghostHere);
    expect(writes.find((w) => w.model === "Comment")!.rows[0].author).toEqual(bobHere);

    const grants = writes.find((w) => w.model === "Grant")!.rows;
    expect(grants.map((grant) => [String(grant.subject), grant.relation])).toEqual([
      [String(IMPORTER), "owner"],
      [String(ALICE_HERE), "member"],
    ]);
    const project = writes.find((w) => w.model === "Project")!.rows[0];
    expect(project).toMatchObject({ key: "SUN", name: "Moon", createdBy: ALICE_HERE, taskCounter: 3 });
    expect(String(project._id)).toBe(report.created!.id);
    expect(project._id).not.toEqual(file.project);
    expect(uploads.restoreFiles).toHaveBeenCalledWith([expect.objectContaining({ metadata: expect.objectContaining({ project: project._id, uploadedBy: String(ALICE_HERE) }) })]);
    expect(uploads.restoreChunks).toHaveBeenCalledOnce();
    expect(pmUser).toHaveBeenCalledOnce();
    expect(writes.find((w) => w.model === "ProjectAuditLog" && w.rows[0].action === "project_imported")!.rows[0].lines).toContain("@alice was given Member");
  });

  it("brings the board's rules, says how many in the audit log, and names the ones it leaves out", async () => {
    const file = exportFile([], [], [{ text: "One." }, { text: "Hidden\u202E." }, { text: "x".repeat(301) }]);
    const spooled = await spoolExport(streamOf({ key: "SUN" }, file.gz));
    try {
      const fake = fakeDb();
      const report = await runProjectImport(fake.db, IMPORTER, spooled, parseOptions(spooled.options), { dryRun: false });
      expect(report.counts.boardRules).toBe(1);
      expect(report.leftOut).toContain("2 board rules that a board here may not have");
      expect(fake.writes.find((w) => w.model === "Project")!.rows[0].boardRules).toEqual([expect.objectContaining({ text: "One.", author: null })]);
      expect(fake.writes.find((w) => w.model === "ProjectAuditLog" && w.rows[0].action === "project_imported")!.rows[0].lines).toContain("1 board rule for its agents");
    } finally {
      await spooled.dispose();
    }
  });

  it.each([
    ["holds no more than the source role did", ["project.read", "task.comment"], "Lead"],
    ["holds more than the source role did", ["project.read", "task.comment", "member.manage"], "Commenter"],
  ])("takes the role of the same name here only when it %s", async (_what, permissions, label) => {
    const lead = id();
    const leadHere = { _id: id(), name: "Lead", nameKey: "lead", permissions };
    const file = exportFile([], [{ _id: lead, name: "Lead", basedOn: "owner", permissions: ["project.read", "task.comment", "task.watch", "task.edit"] }]);
    const spooled = await spoolExport(streamOf({}, file.gz));
    try {
      spooled.grants.length = 0;
      spooled.grants.push({ subject: file.alice.toHexString(), relation: lead.toHexString() });
      const preview = await runProjectImport(fakeDb({ roles: [leadHere] }).db, IMPORTER, spooled, {}, { dryRun: true });
      expect(preview.people.find((person) => person.username === "alice")!.role).toBe(label);
    } finally {
      await spooled.dispose();
    }
  });

  it("makes no placeholder for somebody who only held a grant and has no account here", async () => {
    const viewer = id().toHexString();
    const file = exportFile();
    const spooled = await spoolExport(streamOf({}, file.gz));
    try {
      spooled.people.set(viewer, { id: viewer, username: "vic", fullName: "Vic", rows: 0 });
      spooled.grants.push({ subject: viewer, relation: "viewer" });
      const fake = fakeDb();
      const report = await runProjectImport(fake.db, IMPORTER, spooled, { people: { [file.bob.toHexString()]: String(ALICE_HERE) } }, { dryRun: false });
      expect(report.created).toMatchObject({ placeholders: 1 });
      expect(fake.created.map((row) => row.fullName)).toEqual(["Former member"]);
    } finally {
      await spooled.dispose();
    }
  });

  it("gives a custom role this organisation lacks no more than its permissions held, and assigns nothing to a role that cannot take work", async () => {
    const auditor = id();
    const file = exportFile([], [{ _id: auditor, name: "Auditor", basedOn: "owner", permissions: ["project.read", "audit.read"] }]);
    const spooled = await spoolExport(streamOf({}, file.gz));
    try {
      const fake = fakeDb();
      spooled.grants.length = 0;
      spooled.grants.push({ subject: file.alice.toHexString(), relation: auditor.toHexString() });
      const preview = await runProjectImport(fake.db, IMPORTER, spooled, {}, { dryRun: true });
      expect(preview.people.find((person) => person.username === "alice")!.role).toBe("Viewer");
      const report = await runProjectImport(fake.db, IMPORTER, spooled, { people: { [file.bob.toHexString()]: String(ALICE_HERE) } }, { dryRun: false });
      expect(report.created).toBeTruthy();
      const grants = fake.writes.find((w) => w.model === "Grant")!.rows;
      expect(grants.map((grant) => [String(grant.subject), grant.relation])).toEqual([
        [String(IMPORTER), "owner"],
        [String(ALICE_HERE), "viewer"],
      ]);
      const task = fake.writes.find((w) => w.model === "Task")!.rows[0];
      expect(task.assignee).toBeNull();
      expect(task.watchers).toEqual([ALICE_HERE]);
    } finally {
      await spooled.dispose();
    }
  });

  it("makes the importer the owner even where the file gave them less, and gives anybody one grant", async () => {
    const file = exportFile();
    const spooled = await spoolExport(streamOf({}, file.gz));
    try {
      const fake = fakeDb();
      await runProjectImport(fake.db, ALICE_HERE, spooled, { people: { [file.bob.toHexString()]: String(ALICE_HERE) } }, { dryRun: false });
      const grants = fake.writes.find((w) => w.model === "Grant")!.rows;
      expect(grants.map((grant) => [String(grant.subject), grant.relation])).toEqual([[String(ALICE_HERE), "owner"]]);
    } finally {
      await spooled.dispose();
    }
  });

  it("writes nothing when the key is taken, and takes away everything when a write fails", async () => {
    const taken = await run({}, false, { projects: [{ key: "MOON" }] });
    expect(taken.writes).toEqual([]);
    expect(taken.report.created).toBeUndefined();

    const file = exportFile();
    const spooled = await spoolExport(streamOf({ key: "SUN" }, file.gz));
    try {
      const fake = fakeDb({ failOn: "Comment" });
      await expect(runProjectImport(fake.db, IMPORTER, spooled, { key: "SUN" }, { dryRun: false })).rejects.toThrow(/Comment failed/);
      expect(uploads.discardProject).toHaveBeenCalledOnce();
      expect(fake.deleted).toEqual(expect.arrayContaining(["Comment", "ActivityLog", "ProjectAuditLog", "Grant", "Sprint", "Task", "Project", "User"]));
      expect(fake.writes.some((w) => w.model === "Project")).toBe(false);
    } finally {
      await spooled.dispose();
    }
  });
});
