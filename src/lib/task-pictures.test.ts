import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import mongoose from "mongoose";

const editorCommentsSince = vi.fn();
const lastStopOf = vi.fn();
vi.mock("@/lib/editor-comments", () => ({ editorCommentsSince }));
vi.mock("@/lib/last-question", () => ({ lastStopOf }));

const { filesNamedBy, MAX_NAMED_FILES, MAX_PICTURE_BYTES, readPicture } = await import("./task-pictures");

const ORGANISATION = new mongoose.Types.ObjectId("0000000000000000000000a1");
const PROJECT = "69a52e3b399b27d3cbb2c5a5";
const TASK = "69a52e3b399b27d3cbb2c5b7";
const id = (n: number) => `6a9d0f0b5d781bded2cb9${String(n).padStart(3, "0")}`;
const link = (n: number) => `![a picture](/api/uploads/${id(n)})`;

let task: Record<string, unknown> | null;
const findOne = vi.fn((..._args: unknown[]) => ({ lean: async () => task }));
const db = { organisation: ORGANISATION, Task: { findOne } } as never;
const named = () => filesNamedBy(db, { projectId: PROJECT, taskId: TASK });
const comment = (body: string, minute: number, author = "Anna") => ({ author, username: author.toLowerCase(), body, createdAt: new Date(Date.UTC(2027, 0, 1, 0, minute)) });

beforeEach(() => {
  vi.clearAllMocks();
  task = { description: "", checklist: [] };
  editorCommentsSince.mockResolvedValue({ comments: [], olderLeftOut: false });
  lastStopOf.mockResolvedValue(null);
});

describe("the files a task names", () => {
  it("are those of its description, its criteria and its comments, the newest comment first", async () => {
    task = { description: `see ${link(1)}`, checklist: [{ text: `as on ${link(2)}` }] };
    editorCommentsSince.mockResolvedValue({ comments: [comment(link(3), 1), comment(link(4), 2, "Jan")], olderLeftOut: false });

    expect(await named()).toEqual({
      files: [
        { fileId: id(1), from: "description" },
        { fileId: id(2), from: "criteria" },
        { fileId: id(4), from: "comment", author: "Jan", writtenAt: new Date(Date.UTC(2027, 0, 1, 0, 2)) },
        { fileId: id(3), from: "comment", author: "Anna", writtenAt: new Date(Date.UTC(2027, 0, 1, 0, 1)) },
      ],
      more: false,
    });
  });

  it("come first from what people answered since a run last stopped for them", async () => {
    task = { description: `${link(1)} ${link(4)}`, checklist: [{ text: link(2) }] };
    lastStopOf.mockResolvedValue({ outcome: "blocked", text: "Which one?", askedAt: new Date(Date.UTC(2027, 0, 1, 0, 2)) });
    editorCommentsSince.mockResolvedValue({ comments: [comment(link(3), 1), comment(link(5), 2), comment(link(4), 3), comment(link(6), 4)], olderLeftOut: false });

    expect((await named()).files.map(({ fileId, from }) => [fileId, from])).toEqual([
      [id(6), "comment"],
      [id(4), "comment"],
      [id(1), "description"],
      [id(2), "criteria"],
      [id(5), "comment"],
      [id(3), "comment"],
    ]);
    expect(lastStopOf).toHaveBeenCalledWith(db, PROJECT, TASK);
  });

  it("come from comments that name a file, whenever an editor wrote them", async () => {
    await named();

    expect(editorCommentsSince).toHaveBeenCalledWith(db, { projectId: PROJECT, taskId: TASK, since: new Date(0), namingFiles: true });
  });

  it("are listed once, where the task names them first, whatever the case of the id", async () => {
    task = { description: link(11).toUpperCase().replace("/API/UPLOADS/", "/api/uploads/"), checklist: [{ text: link(11) }] };

    expect((await named()).files).toEqual([{ fileId: id(11), from: "description" }]);
  });

  it("are read from this board's task alone", async () => {
    await named();
    expect(findOne.mock.calls[0][0]).toEqual({ _id: TASK, project: PROJECT });

    task = null;
    expect(await named()).toEqual({ files: [], more: false });
  });

  it("are listed up to a limit, and say when there are more", async () => {
    const links = (count: number) => Array.from({ length: count }, (_, n) => link(n)).join(" ");
    task = { description: links(MAX_NAMED_FILES), checklist: [] };
    expect(await named()).toMatchObject({ more: false });

    task = { description: links(MAX_NAMED_FILES + 1), checklist: [] };
    const over = await named();
    expect(over.files).toHaveLength(MAX_NAMED_FILES);
    expect(over.more).toBe(true);

    task = { description: "", checklist: [] };
    editorCommentsSince.mockResolvedValue({ comments: [], olderLeftOut: true });
    expect(await named()).toEqual({ files: [], more: true });
  });
});

describe("reading one picture", () => {
  const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(100, 7)]);
  let filters: Record<string, unknown>[];
  let streams: Readable[];

  function holding(chunks: Buffer[] | Error, metadata: Record<string, unknown> = { contentType: "image/png" }) {
    filters = [];
    streams = [];
    vi.spyOn(mongoose.mongo, "GridFSBucket").mockImplementation(function () {
      return {
        openDownloadStream: () => {
          const stream = Readable.from(chunks instanceof Error ? (async function* () { throw chunks; })() : chunks, { objectMode: true });
          streams.push(stream);
          return stream;
        },
      } as never;
    });
    const stored = { _id: new mongoose.Types.ObjectId(id(1)), filename: "../../etc/passwd", length: 1, metadata };
    const files = { find: (filter: Record<string, unknown>) => (filters.push(filter), { toArray: async () => [stored] }) };
    Object.defineProperty(mongoose.connection, "db", { get: () => ({ collection: () => files }), configurable: true });
  }

  afterEach(() => {
    delete (mongoose.connection as unknown as Record<string, unknown>).db;
    vi.restoreAllMocks();
  });

  it("gives its bytes, with the type the bytes say", async () => {
    holding([PNG.subarray(0, 5), PNG.subarray(5)], { contentType: "image/svg+xml" });

    expect(await readPicture(db, PROJECT, id(1))).toEqual({ kind: "picture", type: "image/png", bytes: PNG });
  });

  it("asks for a file of this organisation and this board", async () => {
    holding([PNG]);
    await readPicture(db, PROJECT, id(1));

    expect(filters).toEqual([
      {
        _id: { $in: [new mongoose.Types.ObjectId(id(1))] },
        "metadata.organisation": ORGANISATION,
        "metadata.project": { $in: [new mongoose.Types.ObjectId(PROJECT), PROJECT] },
      },
    ]);
  });

  it("refuses what only calls itself a picture, without reading the rest of it", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    holding([svg, svg, svg]);

    expect(await readPicture(db, PROJECT, id(1))).toEqual({ kind: "not-a-picture" });
    expect(streams[0]).toMatchObject({ destroyed: true, readableEnded: false });
  });

  it("refuses a picture over the limit as it is read, whatever length its row says", async () => {
    holding([PNG, Buffer.alloc(MAX_PICTURE_BYTES - PNG.length)]);
    expect((await readPicture(db, PROJECT, id(1))).kind).toBe("picture");

    holding([PNG, Buffer.alloc(MAX_PICTURE_BYTES - PNG.length), Buffer.alloc(1), Buffer.alloc(MAX_PICTURE_BYTES)]);
    expect(await readPicture(db, PROJECT, id(1))).toEqual({ kind: "too-large" });
    expect(streams[0]).toMatchObject({ destroyed: true, readableEnded: false });
  });

  it("finds no picture in a file with no bytes, and none where the file cannot be read", async () => {
    holding([]);
    expect(await readPicture(db, PROJECT, id(1))).toEqual({ kind: "not-a-picture" });

    holding(new Error("ChunkIsMissing"));
    expect(await readPicture(db, PROJECT, id(1))).toEqual({ kind: "missing" });
  });
});
