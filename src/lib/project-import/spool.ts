import { createReadStream } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { createInterface } from "node:readline";
import { Readable, pipeline } from "node:stream";
import { createGunzip } from "node:zlib";
import mongoose, { Types } from "mongoose";
import { EXPORT_FORMAT } from "@/lib/organisation-life-cycle";
import { PROJECT_EXPORT_FORMAT, PROJECT_EXPORT_VERSION } from "@/lib/project-export";
import { UPLOAD_BUCKET } from "@/lib/upload-ownership";
import { PERMISSIONS } from "@/lib/permissions";
import { personRefs } from "./rows";

export const PROJECT_IMPORT_MAX_BYTES = 4 * 1024 ** 3;
export const PROJECT_IMPORT_MAX_LINE = 32 * 1024 * 1024;
export const PROJECT_IMPORT_OPTIONS_MAX_BYTES = 256 * 1024;
export const PROJECT_IMPORT_MAX_ROWS = 2_000_000;
export const importLimits = { links: 2_000_000, people: 100_000, roles: 1_000 };
const NAME_MAX = 200;
const RELATION_MAX = 64;

// A slice of a long string keeps the whole string alive: copy the few characters kept
function kept(value: unknown, max: number): string {
  return Buffer.from(String(value ?? "").slice(0, max), "utf8").toString("utf8");
}
// Every import on this instance unpacks to its disk at once, the preview too
export const importDisk = { budget: 3 * PROJECT_IMPORT_MAX_BYTES, used: 0 };
// …and keeps ids and names in memory while it reads: counted in entries, about a hundred bytes each
export const importMemory = { budget: 12_000_000, used: 0 };

export const FILES = `${UPLOAD_BUCKET}.files`;
export const CHUNKS = `${UPLOAD_BUCKET}.chunks`;
export const WRITTEN = ["Project", "Sprint", "Task", "Comment", "ActivityLog", "ProjectAuditLog", "Grant", FILES, CHUNKS] as const;
export const LEFT_OUT = { Agent: "the board's own agents", AgentRun: "worker runs", RunJournal: "worker runs' journals", PmMessage: "the PM agent's chat" } as const;
const READ_ONLY = ["Role", "User"] as const;
const KNOWN = new Set<string>([...WRITTEN, ...Object.keys(LEFT_OUT), ...READ_ONLY]);

export class ImportFileError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "ImportFileError";
  }
}

export interface SourcePerson {
  id: string;
  username: string;
  fullName: string;
  rows: number;
}

export interface SourceGrant {
  subject: string;
  relation: string;
}

export interface SourceRole {
  name: string;
  permissions: string[];
}

export interface SpooledExport {
  path: string;
  options: unknown;
  sourceProject: string;
  exportedAt: Date | null;
  project: Record<string, unknown>;
  // A deleted account has no User row but is still named by the rows it wrote
  people: Map<string, SourcePerson>;
  roles: Map<string, SourceRole>;
  grants: SourceGrant[];
  maxTaskNumber: number;
  rowIds: Set<string>;
  taskIds: Set<string>;
  sprintIds: Set<string>;
  fileIds: Set<string>;
  counts: Record<string, number>;
  fileBytes: number;
  crossBoardLinks: number;
  dispose: () => Promise<void>;
}

const { EJSON } = mongoose.mongo.BSON;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isObjectId = (v: unknown): v is Types.ObjectId => isRecord(v) && (v as { _bsontype?: string })._bsontype === "ObjectId";
const hex = (v: unknown) => (isObjectId(v) ? v.toHexString() : null);

async function* bodyBytes(body: ReadableStream<Uint8Array>): AsyncGenerator<Buffer> {
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value?.byteLength) yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
  } finally {
    reader.releaseLock();
  }
}

// The request is the options as one line of JSON, then the export exactly as it was downloaded
async function* framed(body: ReadableStream<Uint8Array>, onOptions: (raw: string) => void): AsyncGenerator<Buffer> {
  let head: Buffer | null = Buffer.alloc(0);
  let compressed = 0;
  for await (const chunk of bodyBytes(body)) {
    compressed += chunk.byteLength;
    if (compressed > PROJECT_IMPORT_MAX_BYTES) throw new ImportFileError("The file is larger than an import can take", 413);
    if (head === null) {
      yield chunk;
      continue;
    }
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf(0x0a);
    if (end === -1) {
      if (head.byteLength > PROJECT_IMPORT_OPTIONS_MAX_BYTES) throw new ImportFileError("The import options are too long");
      continue;
    }
    onOptions(head.subarray(0, end).toString("utf8"));
    const rest = head.subarray(end + 1);
    head = null;
    if (rest.byteLength) yield rest;
  }
  if (head !== null) throw new ImportFileError("No export file was sent");
}

async function* lines(gzipped: AsyncIterable<Buffer>): AsyncGenerator<string> {
  const gunzip = createGunzip();
  pipeline(Readable.from(gzipped), gunzip, () => undefined);
  const decoder = new StringDecoder("utf8");
  let decompressed = 0;
  let pending = "";
  try {
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      decompressed += chunk.byteLength;
      if (decompressed > PROJECT_IMPORT_MAX_BYTES) throw new ImportFileError("The file is larger than an import can take", 413);
      pending += decoder.write(chunk);
      let at: number;
      while ((at = pending.indexOf("\n")) !== -1) {
        yield pending.slice(0, at);
        pending = pending.slice(at + 1);
      }
      if (pending.length > PROJECT_IMPORT_MAX_LINE) throw new ImportFileError("A line of the file is longer than an import can take");
    }
  } catch (error) {
    if (error instanceof ImportFileError) throw error;
    throw new ImportFileError("The file is not a gzip-compressed export: download it again with Export project, under Project settings → General");
  }
  pending += decoder.end();
  if (pending.trim()) yield pending;
}

function parse(line: string, at: number): unknown {
  try {
    return EJSON.parse(line);
  } catch {
    throw new ImportFileError(`Line ${at} of the file is not a record`);
  }
}

function readHeader(value: unknown): { project: string; exportedAt: Date | null } {
  if (!isRecord(value)) throw new ImportFileError("The file does not start with an export header");
  if (value.format === EXPORT_FORMAT) {
    throw new ImportFileError("This is a whole organisation's export; an import takes one project's, from Export project under Project settings → General");
  }
  if (value.format !== PROJECT_EXPORT_FORMAT) throw new ImportFileError("This is not a Board Planner project export");
  if (typeof value.version !== "number" || !Number.isInteger(value.version) || value.version < 1) {
    throw new ImportFileError("The export does not say which version made it");
  }
  if (value.version > PROJECT_EXPORT_VERSION) {
    throw new ImportFileError("This export was made by a newer Board Planner than this one; update this instance first");
  }
  const project = hex(value.project);
  if (!project) throw new ImportFileError("The export does not name its project");
  return { project, exportedAt: value.exportedAt instanceof Date ? value.exportedAt : null };
}

function sameId(value: unknown, wanted: string) {
  return hex(value) === wanted || value === wanted;
}

const tooManyPeople = () => new ImportFileError("The export names more people than an import can take", 413);
const KNOWN_PERMISSIONS = new Set<string>(PERMISSIONS);

export async function spoolExport(body: ReadableStream<Uint8Array>): Promise<SpooledExport> {
  const dir = await mkdtemp(join(tmpdir(), "bp-project-import-"));
  let spooled = 0;
  let held = 0;
  const hold = (entries: number) => {
    if (importMemory.used + entries > importMemory.budget) {
      throw new ImportFileError("Too many imports are being read on this instance right now; try again in a few minutes", 429);
    }
    importMemory.used += entries;
    held += entries;
  };
  const dispose = async () => {
    importDisk.used -= spooled;
    spooled = 0;
    importMemory.used -= held;
    held = 0;
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const path = join(dir, "rows.ndjson");
    const out = await open(path, "w");
    let options: unknown = undefined;
    let header: { project: string; exportedAt: Date | null } | null = null;
    let project: Record<string, unknown> | null = null;
    const people = new Map<string, SourcePerson>();
    const named = new Map<string, number>();
    const roles = new Map<string, SourceRole>();
    const grants: SourceGrant[] = [];
    let maxTaskNumber = 0;
    const rowIds = new Set<string>();
    const taskIds = new Set<string>();
    const sprintIds = new Set<string>();
    const fileIds = new Set<string>();
    const taskRefs = new Set<string>();
    const fileLengths = new Map<string, number>();
    const chunkBytes = new Map<string, number>();
    const linkRefs = new Map<string, number>();
    let links = 0;
    const granted = new Set<string>();
    let distinctPeople = 0;
    const meet = (person: string) => {
      if (named.has(person) || granted.has(person)) return;
      if (distinctPeople >= importLimits.people) throw tooManyPeople();
      hold(1);
      distinctPeople++;
    };
    const addTo = (set: Set<string>, value: string) => {
      if (set.has(value)) return;
      hold(1);
      set.add(value);
    };
    const counts: Record<string, number> = {};
    let fileBytes = 0;
    let at = 0;
    try {
      const source = framed(body, (raw) => {
        try {
          options = raw.trim() ? JSON.parse(raw) : {};
        } catch {
          throw new ImportFileError("The import options are not JSON");
        }
      });
      for await (const text of lines(source)) {
        at++;
        if (!text.trim()) continue;
        const value = parse(text, at);
        if (!header) {
          header = readHeader(value);
          continue;
        }
        if (!isRecord(value) || typeof value.collection !== "string" || !isRecord(value.document)) {
          throw new ImportFileError(`Line ${at} of the file is not a record`);
        }
        const { collection, document } = value as { collection: string; document: Record<string, unknown> };
        if (!KNOWN.has(collection)) throw new ImportFileError(`Line ${at} names ${collection.slice(0, 50)}, which a project export does not hold`);
        const id = hex(document._id);
        if (!id) throw new ImportFileError(`Line ${at} has no id`);
        if (at > PROJECT_IMPORT_MAX_ROWS) throw new ImportFileError("The export holds more records than an import can take", 413);
        counts[collection] = (counts[collection] ?? 0) + 1;

        const ownProject = (field: string) => {
          if (!sameId(document[field], header!.project)) throw new ImportFileError(`Line ${at} belongs to another project than the one exported`);
        };
        switch (collection) {
          case "Project":
            if (project || id !== header.project) throw new ImportFileError(`Line ${at} is a second project`);
            project = document;
            break;
          case "Sprint":
            ownProject("project");
            addTo(sprintIds, id);
            break;
          case "Task":
            ownProject("project");
            addTo(taskIds, id);
            if (typeof document.taskNumber === "number" && Number.isFinite(document.taskNumber)) maxTaskNumber = Math.max(maxTaskNumber, document.taskNumber);
            for (const target of [
              ...(Array.isArray(document.blockedBy) ? document.blockedBy : []),
              ...(Array.isArray(document.relations) ? document.relations.map((relation) => (isRecord(relation) ? relation.task : null)) : []),
            ]) {
              const ref = hex(target);
              if (!ref) continue;
              if (++links > importLimits.links) throw new ImportFileError("The export holds more links between tasks than an import can take", 413);
              if (!linkRefs.has(ref)) hold(1);
              linkRefs.set(ref, (linkRefs.get(ref) ?? 0) + 1);
            }
            break;
          case "Comment":
            addTo(taskRefs, hex(document.task) ?? "");
            break;
          case "ActivityLog":
            if (document.project != null) ownProject("project");
            addTo(taskRefs, hex(document.task) ?? "");
            break;
          case "ProjectAuditLog":
            ownProject("project");
            break;
          case "Grant": {
            ownProject("object");
            const subject = hex(document.subject);
            if (subject) {
              hold(2);
              grants.push({ subject, relation: kept(document.relation, RELATION_MAX) });
              meet(subject);
              granted.add(subject);
            }
            break;
          }
          case "Role":
            if (!roles.has(id) && roles.size >= importLimits.roles) throw new ImportFileError("The export holds more roles than an import can take", 413);
            if (!roles.has(id)) hold(1);
            roles.set(id, {
              name: kept(document.name, NAME_MAX),
              permissions: [...new Set((Array.isArray(document.permissions) ? document.permissions : []).filter((p): p is string => KNOWN_PERMISSIONS.has(p as string)))],
            });
            break;
          case "User":
            if (!people.has(id) && people.size >= importLimits.people) throw tooManyPeople();
            if (!people.has(id)) hold(8);
            people.set(id, { id, username: kept(document.username, NAME_MAX), fullName: kept(document.fullName, NAME_MAX), rows: 0 });
            break;
          case FILES: {
            const metadata = isRecord(document.metadata) ? document.metadata : {};
            if (!sameId(metadata.project, header.project)) throw new ImportFileError(`Line ${at} is a file of another project`);
            const length = document.length;
            if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) throw new ImportFileError(`Line ${at} is a file with no size`);
            addTo(fileIds, id);
            fileLengths.set(id, length);
            break;
          }
          case CHUNKS: {
            const file = hex(document.files_id) ?? "";
            const data = document.data as { length?: () => number; _bsontype?: string } | undefined;
            if (!data || data._bsontype !== "Binary" || typeof data.length !== "function") throw new ImportFileError(`Line ${at} is a file's contents with no data`);
            const bytes = data.length();
            if (!chunkBytes.has(file)) hold(1);
            chunkBytes.set(file, (chunkBytes.get(file) ?? 0) + bytes);
            fileBytes += bytes;
            break;
          }
        }
        if ((WRITTEN as readonly string[]).includes(collection)) {
          if (rowIds.has(id)) throw new ImportFileError(`Line ${at} repeats a record the file already holds`);
          // Twice: the import keeps a new id for each one too
          hold(2);
          rowIds.add(id);
          for (const person of personRefs(collection, document)) {
            meet(person);
            named.set(person, (named.get(person) ?? 0) + 1);
          }
        }
        const line = `${text}\n`;
        const bytes = Buffer.byteLength(line);
        if (importDisk.used + bytes > importDisk.budget) {
          throw new ImportFileError("Too many imports are being read on this instance right now; try again in a few minutes", 429);
        }
        importDisk.used += bytes;
        spooled += bytes;
        await out.write(line);
      }
    } finally {
      await out.close();
    }
    if (!header) throw new ImportFileError("The file is empty");
    if (!project) throw new ImportFileError("The export holds no project");
    for (const ref of taskRefs) if (!taskIds.has(ref)) throw new ImportFileError("A comment or history entry names a task the export does not hold");
    for (const ref of chunkBytes.keys()) if (!fileIds.has(ref)) throw new ImportFileError("A file's contents name a file the export does not hold");
    for (const [file, length] of fileLengths) {
      if ((chunkBytes.get(file) ?? 0) !== length) throw new ImportFileError("A file's contents do not add up to its size");
    }

    for (const [id, rows] of named) {
      const known = people.get(id);
      if (known) known.rows = rows;
      else people.set(id, { id, username: "", fullName: "", rows });
    }
    for (const id of granted) if (!people.has(id)) people.set(id, { id, username: "", fullName: "", rows: 0 });
    for (const [id, person] of people) if (person.rows === 0 && !granted.has(id)) people.delete(id);

    const { project: sourceProject, exportedAt } = header;
    return {
      path,
      options,
      sourceProject,
      exportedAt,
      project,
      people,
      roles,
      grants,
      maxTaskNumber,
      rowIds,
      taskIds,
      sprintIds,
      fileIds,
      counts,
      fileBytes,
      crossBoardLinks: [...linkRefs].reduce((sum, [ref, times]) => sum + (taskIds.has(ref) ? 0 : times), 0),
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

export async function* spooledRows(path: string): AsyncGenerator<{ collection: string; document: Record<string, unknown> }> {
  const reader = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const text of reader) {
    yield EJSON.parse(text) as { collection: string; document: Record<string, unknown> };
  }
}
