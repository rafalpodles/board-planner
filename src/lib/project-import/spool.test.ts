import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import mongoose, { Types } from "mongoose";
import { EXPORT_FORMAT } from "@/lib/organisation-life-cycle";
import { PROJECT_EXPORT_FORMAT, PROJECT_EXPORT_VERSION } from "@/lib/project-export";
import { ImportFileError, importDisk, importLimits, importMemory, spoolExport, spooledRows } from "./spool";

const { EJSON } = mongoose.mongo.BSON;
const id = () => new Types.ObjectId();
type Row = { collection: string; document: Record<string, unknown> };
const line = (value: unknown) => `${EJSON.stringify(value, { relaxed: false })}\n`;

function exportOf(rows: unknown[], header: Record<string, unknown>) {
  return gzipSync(Buffer.from([header, ...rows].map(line).join("")));
}

function body(options: unknown, file: Buffer | string): ReadableStream<Uint8Array> {
  const bytes = Buffer.concat([Buffer.from(`${JSON.stringify(options)}\n`), Buffer.isBuffer(file) ? file : Buffer.from(file)]);
  // Split mid-way so the options line and the file both cross a chunk boundary
  const cut = Math.max(1, Math.floor(bytes.length / 3));
  const parts = [bytes.subarray(0, cut), bytes.subarray(cut, cut * 2), bytes.subarray(cut * 2)];
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(new Uint8Array(part));
      controller.close();
    },
  });
}

function fixture() {
  const project = id();
  const task = id();
  const otherTask = id();
  const file = id();
  const alice = id();
  const gone = id();
  const header = { format: PROJECT_EXPORT_FORMAT, version: PROJECT_EXPORT_VERSION, organisation: id(), project, exportedAt: new Date("2026-12-01T10:00:00Z") };
  const rows = [
    { collection: "Project", document: { _id: project, key: "MOON", name: "Moon", createdBy: alice } },
    { collection: "Task", document: { _id: task, project, taskNumber: 1, title: "one", createdBy: alice, blockedBy: [otherTask, id()] } },
    { collection: "Task", document: { _id: otherTask, project, taskNumber: 2, title: "two", createdBy: gone } },
    { collection: "Comment", document: { _id: id(), task, author: gone, body: "hi" } },
    { collection: "ActivityLog", document: { _id: id(), task, project, user: alice, action: "created" } },
    { collection: "ActivityLog", document: { _id: id(), task, user: alice, action: "updated" } },
    { collection: "Agent", document: { _id: id(), project, name: "builder" } },
    { collection: "Grant", document: { _id: id(), subject: alice, relation: "owner", objectType: "project", object: project } },
    { collection: "Role", document: { _id: id(), name: "Auditor", basedOn: "owner", permissions: ["project.read", "audit.read"] } },
    { collection: "User", document: { _id: alice, username: "alice", fullName: "Alice A" } },
    { collection: "uploads.files", document: { _id: file, length: 3, metadata: { project: project.toHexString(), uploadedBy: alice.toHexString() } } },
    { collection: "uploads.chunks", document: { _id: id(), files_id: file, n: 0, data: new mongoose.mongo.Binary(Buffer.from("abc")) } },
  ];
  return { project, task, alice, gone, header, rows };
}

const ownTmp = mkdtempSync(join(tmpdir(), "spool-test-"));
const sharedTmp = process.env.TMPDIR;
beforeAll(() => {
  process.env.TMPDIR = ownTmp;
});
afterAll(() => {
  process.env.TMPDIR = sharedTmp;
  rmSync(ownTmp, { recursive: true, force: true });
});

const leftovers = () => readdirSync(ownTmp).length;

async function refusal(stream: ReadableStream<Uint8Array>): Promise<ImportFileError> {
  const error = await spoolExport(stream).then(
    (spooled) => spooled.dispose().then(() => null),
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(ImportFileError);
  return error as ImportFileError;
}

describe("spoolExport", () => {
  it("reads the options and the export, and keeps every row to write a second time", async () => {
    const f = fixture();
    const spooled = await spoolExport(body({ key: "SUN" }, exportOf(f.rows, f.header)));
    try {
      expect(spooled.options).toEqual({ key: "SUN" });
      expect(spooled.sourceProject).toBe(f.project.toHexString());
      expect(spooled.exportedAt).toEqual(f.header.exportedAt);
      expect(spooled.project).toMatchObject({ key: "MOON", name: "Moon" });
      expect(spooled.counts).toMatchObject({ Task: 2, Comment: 1, ActivityLog: 2, Agent: 1, "uploads.files": 1 });
      expect(spooled.fileBytes).toBe(3);
      expect(spooled.maxTaskNumber).toBe(2);
      expect(spooled.grants).toEqual([{ subject: f.alice.toHexString(), relation: "owner" }]);
      expect([...spooled.roles.values()]).toEqual([{ name: "Auditor", permissions: ["project.read", "audit.read"] }]);
      expect(spooled.crossBoardLinks).toBe(1);
      expect(spooled.taskIds.has(f.task.toHexString())).toBe(true);
      expect(spooled.rowIds.size).toBe(9);
      expect([...spooled.people.values()].sort((a, b) => a.username.localeCompare(b.username))).toEqual([
        { id: f.gone.toHexString(), username: "", fullName: "", rows: 2 },
        { id: f.alice.toHexString(), username: "alice", fullName: "Alice A", rows: 5 },
      ]);
      const back = [];
      for await (const row of spooledRows(spooled.path)) back.push(row);
      expect(back.map((row) => row.collection)).toEqual(f.rows.map((row) => row.collection));
      expect(back[1].document.createdBy).toEqual(f.alice);
      expect(Buffer.from((back[11].document.data as mongoose.mongo.Binary).buffer).toString()).toBe("abc");
    } finally {
      await spooled.dispose();
    }
  });

  it.each([
    ["an organisation's export", { format: EXPORT_FORMAT, version: 1 }, /whole organisation/],
    ["an export from a newer version", { format: PROJECT_EXPORT_FORMAT, version: PROJECT_EXPORT_VERSION + 1 }, /newer Board Planner/],
    ["another file's header", { format: "something-else", version: 1 }, /not a Board Planner project export/],
  ])("refuses %s, and leaves no file behind", async (_what, header, message) => {
    const f = fixture();
    const before = leftovers();
    const error = await refusal(body({}, exportOf(f.rows, { ...header, project: f.project })));
    expect(error.message).toMatch(message);
    expect(leftovers()).toBe(before);
  });

  it("refuses a file that is not gzip", async () => {
    expect((await refusal(body({}, "{}\n"))).message).toMatch(/not a gzip-compressed export/);
  });

  it("refuses a request with no file after the options", async () => {
    expect((await refusal(new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode("{}")), c.close()) }))).message).toMatch(/No export file/);
  });

  it.each([
    ["a task of another project", (f: ReturnType<typeof fixture>) => ({ collection: "Task", document: { _id: id(), project: id(), title: "x" } }), /another project/],
    ["a comment on a task the file does not hold", () => ({ collection: "Comment", document: { _id: id(), task: id(), body: "x" } }), /task the export does not hold/],
    ["a chunk of a file the export does not hold", () => ({ collection: "uploads.chunks", document: { _id: id(), files_id: id(), n: 0, data: new mongoose.mongo.Binary(Buffer.from("x")) } }), /file the export does not hold/],
    ["a grant on another project", () => ({ collection: "Grant", document: { _id: id(), subject: id(), relation: "owner", objectType: "project", object: id() } }), /another project/],
    ["a file of another project", () => ({ collection: "uploads.files", document: { _id: id(), metadata: { project: id().toHexString() } } }), /file of another project/],
    ["a collection no project export holds", () => ({ collection: "Session", document: { _id: id() } }), /does not hold/],
    ["a second project", () => ({ collection: "Project", document: { _id: id(), key: "X" } }), /second project/],
  ])("refuses %s, so nothing outside the board can be written", async (_what, extra, message) => {
    const f = fixture();
    expect((await refusal(body({}, exportOf([...f.rows, extra(f)], f.header)))).message).toMatch(message);
  });

  it("keeps text whole where a character is split between two pieces of the unpacked file", async () => {
    const f = fixture();
    const title = `${"x".repeat(16_370)}${"żółć 👍 ".repeat(5000)}`;
    const rows = f.rows.map((row) => (row.collection === "Task" && row.document.taskNumber === 1 ? { ...row, document: { ...row.document, title } } : row));
    const spooled = await spoolExport(body({}, exportOf(rows, f.header)));
    try {
      const back = [];
      for await (const row of spooledRows(spooled.path)) back.push(row);
      expect(back.find((row) => row.collection === "Task" && row.document.taskNumber === 1)!.document.title).toBe(title);
    } finally {
      await spooled.dispose();
    }
  });

  it.each([
    ["a file whose size its contents do not add up to", (rows: Row[]) => rows.map((row) => (row.collection === "uploads.files" ? { ...row, document: { ...row.document, length: 0 } } : row)), /do not add up/],
    ["a file with a negative size", (rows: Row[]) => rows.map((row) => (row.collection === "uploads.files" ? { ...row, document: { ...row.document, length: -1e13 } } : row)), /no size/],
    ["a record twice", (rows: Row[]) => [...rows, rows.find((row) => row.collection === "Task")!], /repeats a record/],
  ])("refuses %s", async (_what, change, message) => {
    const f = fixture();
    expect((await refusal(body({}, exportOf(change(f.rows), f.header)))).message).toMatch(message);
  });

  it.each([
    ["links between tasks", "links", (f: ReturnType<typeof fixture>) => ({ blockedBy: Array(4).fill(f.task), relations: Array(4).fill({ task: f.task, type: "relates" }) }), /more links/],
    ["people", "people", () => ({ watchers: Array.from({ length: 11 }, () => id()) }), /more people/],
  ] as const)("refuses more %s than it can hold, however few rows carry them", async (_what, limit, fields, message) => {
    const f = fixture();
    const before = importLimits[limit];
    importLimits[limit] = 10;
    try {
      const rows = [...f.rows, { collection: "Task", document: { _id: id(), project: f.header.project, taskNumber: 9, ...fields(f) } }];
      const refused = await refusal(body({}, exportOf([...rows, { ...rows.at(-1)!, document: { ...rows.at(-1)!.document, _id: id(), taskNumber: 10 } }], f.header)));
      expect(refused.message).toMatch(message);
      expect(refused.status).toBe(413);
    } finally {
      importLimits[limit] = before;
    }
  });

  it("keeps somebody who only held a grant, with no rows of their own", async () => {
    const f = fixture();
    const viewer = id();
    const rows = [...f.rows, { collection: "Grant", document: { _id: id(), subject: viewer, relation: "viewer", objectType: "project", object: f.header.project } }];
    const spooled = await spoolExport(body({}, exportOf(rows, f.header)));
    try {
      expect(spooled.people.get(viewer.toHexString())).toEqual({ id: viewer.toHexString(), username: "", fullName: "", rows: 0 });
    } finally {
      await spooled.dispose();
    }
  });

  it.each([
    ["disk", importDisk],
    ["memory", importMemory],
  ] as const)("reads no more at once than the instance's %s allows, and gives the room back", async (_what, room) => {
    const f = fixture();
    const budget = room.budget;
    const file = exportOf(f.rows, f.header);
    const first = await spoolExport(body({}, file));
    const one = room.used;
    expect(one).toBeGreaterThan(0);
    try {
      room.budget = 2 * one - 1;
      const refused = await refusal(body({}, file));
      expect(refused.status).toBe(429);
      expect(room.used).toBe(one);
    } finally {
      await first.dispose();
      room.budget = budget;
    }
    expect(room.used).toBe(0);
    const again = await spoolExport(body({}, file));
    expect(room.used).toBe(one);
    await again.dispose();
    expect(room.used).toBe(0);
  });

  it("counts somebody named on a row and holding a grant as one person", async () => {
    const f = fixture();
    const before = importLimits.people;
    importLimits.people = 2;
    try {
      const grantsFirst = [...f.rows.filter((row) => row.collection === "Grant"), ...f.rows.filter((row) => row.collection !== "Grant")];
      const spooled = await spoolExport(body({}, exportOf(grantsFirst, f.header)));
      await spooled.dispose();
    } finally {
      importLimits.people = before;
    }
  });

  it("refuses more accounts or roles than it can hold, and keeps no more of a name than it needs", async () => {
    const f = fixture();
    const before = { ...importLimits };
    importLimits.people = 3;
    importLimits.roles = 1;
    try {
      const users = (n: number) => Array.from({ length: n }, () => ({ collection: "User", document: { _id: id(), username: "u", fullName: "x".repeat(5000) } }));
      expect((await refusal(body({}, exportOf([...f.rows, ...users(3)], f.header)))).message).toMatch(/more people/);
      const role = () => ({ collection: "Role", document: { _id: id(), name: "r", permissions: ["project.read"] } });
      expect((await refusal(body({}, exportOf([...f.rows, role(), role()], f.header)))).message).toMatch(/more roles/);
      const long = f.rows
        .filter((row) => row.collection !== "Role")
        .map((row) =>
          row.collection === "User" && String(row.document._id) === f.alice.toHexString()
            ? { ...row, document: { ...row.document, username: "a".repeat(5000), fullName: "A".repeat(5000) } }
            : row.collection === "Grant"
              ? { ...row, document: { ...row.document, relation: "o".repeat(5000) } }
              : row
        );
      const kept = await spoolExport(body({}, exportOf([...long, ...users(1), { collection: "Role", document: { _id: id(), name: "n".repeat(5000), permissions: ["project.read", "project.read", "nonsense"] } }], f.header)));
      try {
        expect([...kept.roles.values()][0]).toEqual({ name: "n".repeat(200), permissions: ["project.read"] });
        expect(kept.people.get(f.alice.toHexString())).toMatchObject({ username: "a".repeat(200), fullName: "A".repeat(200) });
        expect(kept.grants).toEqual([{ subject: f.alice.toHexString(), relation: "o".repeat(64) }]);
      } finally {
        await kept.dispose();
      }
    } finally {
      Object.assign(importLimits, before);
    }
  });

  it("refuses options that are not JSON", async () => {
    const f = fixture();
    const bytes = Buffer.concat([Buffer.from("{nope\n"), exportOf(f.rows, f.header)]);
    expect((await refusal(new ReadableStream({ start: (c) => (c.enqueue(new Uint8Array(bytes)), c.close()) }))).message).toMatch(/not JSON/);
  });
});
