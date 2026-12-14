import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import mongoose from "mongoose";

const getAuthUser = vi.fn();
let held: string[] = [];
const check = vi.fn(async (_db: unknown, _user: unknown, _project: unknown, permission: string) => held.includes(permission));
const resolveProjectId = vi.fn();
const openUploadStream = vi.fn();
const aggregate = vi.fn();
const getOrganisation = vi.fn();
let storedBytes = 0;

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  getAuthUser,
  RateLimitError: class RateLimitError extends Error {},
}));
vi.mock("@/lib/grants", () => ({ check }));
vi.mock("@/lib/organisation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/organisation")>()),
  getOrganisation,
}));
vi.mock("@/lib/middleware", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/middleware")>()),
  resolveProjectId,
}));

const { POST } = await import("./route");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");

const USER = { _id: "u1", role: "member" };
const PROJECT = "69a52e3b399b27d3cbb2c5a5";
const FILE_ID = new mongoose.Types.ObjectId("507f1f77bcf86cd799439011");

function form(fields: Record<string, string | File>) {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.append(name, value);
  return data;
}

function png(name = "shot.png", bytes = 10) {
  return new File([new Uint8Array(bytes)], name, { type: "image/png" });
}

function request(body: FormData) {
  return new Request("https://app.example.com/api/uploads", { method: "POST", body, headers: { host: "app.example.com" } });
}

const ctx = () => ({ params: Promise.resolve({}) });

function uploadedMetadata() {
  return openUploadStream.mock.calls[0][1].metadata as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  getAuthUser.mockResolvedValue(USER);
  held = ["project.read", "task.edit", "task.comment"];
  resolveProjectId.mockResolvedValue(PROJECT);

  // The upload stream is a writable that finishes as soon as it is piped into
  const { Writable } = require("stream");
  openUploadStream.mockImplementation(() => {
    const stream = new Writable({ write: (_c: unknown, _e: unknown, cb: () => void) => cb() });
    Object.assign(stream, { id: FILE_ID });
    return stream;
  });
  vi.spyOn(mongoose.mongo, "GridFSBucket").mockImplementation(
    function () { return { openUploadStream } as unknown as mongoose.mongo.GridFSBucket; }
  );
  storedBytes = 0;
  delete process.env.ORGANISATION_STORAGE_MB;
  delete process.env.ORGANISATION_DOMAIN;
  getOrganisation.mockResolvedValue({ entitlements: { plan: "free", features: [] } });
  aggregate.mockImplementation(() => ({ toArray: async () => [{ bytes: storedBytes }] }));
  vi.spyOn(mongoose, "connection", "get").mockReturnValue({
    db: { collection: () => ({ aggregate }) },
  } as unknown as mongoose.Connection);
});

/**
 * The read side can only check an owner if the write side recorded one. Both halves lived in the
 * routes with no test on either, so this drives the write half: whether the caller is allowed to
 * put a file on that board at all, and whether the board is written down afterwards.
 */
describe("POST /api/uploads", () => {
  it("stores the project on the file, which is what the read side checks", async () => {
    const response = await POST(request(form({ file: png(), projectId: "BP" })), ctx());

    expect(response.status).toBe(200);
    expect(check).toHaveBeenCalledWith(scopedToDefaultOrganisation(), USER, PROJECT, "task.edit");
    expect(uploadedMetadata().project).toBe(PROJECT);
    expect(uploadedMetadata().uploadedBy).toBe("u1");
    expect(String(uploadedMetadata().organisation)).toBe(String(scopedToDefaultOrganisation().organisation));
  });

  // Without an owner a file id is a bearer token for anyone who guesses it
  it("refuses an upload that names no project", async () => {
    const response = await POST(request(form({ file: png() })), ctx());

    expect(response.status).toBe(400);
    expect(openUploadStream).not.toHaveBeenCalled();
  });

  it("takes a commenter's attachment, which a comment carries", async () => {
    held = ["project.read", "task.comment", "task.watch"];

    const response = await POST(request(form({ file: png(), projectId: "BP" })), ctx());

    expect(response.status).toBe(200);
  });

  it.each([
    ["creates tasks", ["project.read", "task.create"]],
    ["edits only its own tasks", ["project.read", "task.edit.own"]],
    ["edits only the tasks assigned to it", ["project.read", "task.edit.assigned"]],
  ])("takes an image from a role that %s, which a description carries (BP-1184)", async (_role, permissions) => {
    held = permissions;

    const response = await POST(request(form({ file: png(), projectId: "BP" })), ctx());

    expect(response.status).toBe(200);
  });

  it("refuses a viewer, who may neither edit a task nor comment", async () => {
    held = ["project.read"];

    const response = await POST(request(form({ file: png(), projectId: "BP" })), ctx());

    expect(response.status).toBe(403);
    expect(openUploadStream).not.toHaveBeenCalled();
  });

  it("refuses an upload to a project the caller cannot reach", async () => {
    held = [];

    const response = await POST(request(form({ file: png(), projectId: "BP" })), ctx());

    expect(response.status).toBe(403);
    expect(openUploadStream).not.toHaveBeenCalled();
  });

  it("refuses an unauthenticated caller", async () => {
    getAuthUser.mockResolvedValue(null);

    const response = await POST(request(form({ file: png(), projectId: "BP" })), ctx());

    expect(response.status).toBe(401);
    expect(openUploadStream).not.toHaveBeenCalled();
  });

  it("refuses a project that does not exist rather than storing an unresolvable owner", async () => {
    resolveProjectId.mockResolvedValue(null);

    const response = await POST(request(form({ file: png(), projectId: "NOPE" })), ctx());

    expect(response.status).toBe(404);
    expect(openUploadStream).not.toHaveBeenCalled();
  });

  // The grant is keyed on the id; callers hold a key. Storing the key would make the read-side
  // check compare a key against an id and refuse the owner their own file.
  it("records the resolved id, not the key the caller typed", async () => {
    await POST(request(form({ file: png(), projectId: "BP" })), ctx());

    expect(resolveProjectId).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "BP");
    expect(uploadedMetadata().project).toBe(PROJECT);
  });

  it("refuses a type that is not on the allowlist", async () => {
    const script = new File(["alert(1)"], "x.js", { type: "text/javascript" });

    const response = await POST(request(form({ file: script, projectId: "BP" })), ctx());

    expect(response.status).toBe(400);
    expect(openUploadStream).not.toHaveBeenCalled();
  });

  it("stores an HTML file under its own type", async () => {
    const page = new File(["<h1>report</h1>"], "report.html", { type: "text/html" });

    const response = await POST(request(form({ file: page, projectId: "BP" })), ctx());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ fileName: "report.html", contentType: "text/html" });
    expect(uploadedMetadata().contentType).toBe("text/html");
  });

  it("refuses a file over the size limit", async () => {
    const big = png("big.png", 5 * 1024 * 1024 + 1);

    const response = await POST(request(form({ file: big, projectId: "BP" })), ctx());

    expect(response.status).toBe(413);
    expect(openUploadStream).not.toHaveBeenCalled();
  });

  it("refuses a request with no file", async () => {
    const response = await POST(request(form({ projectId: "BP" })), ctx());

    expect(response.status).toBe(400);
  });

  it("refuses a file that would take the organisation past its storage, counting only its own files (BP-894)", async () => {
    process.env.ORGANISATION_STORAGE_MB = "1";
    storedBytes = 1024 * 1024 - 5;

    const response = await POST(request(form({ file: png("big.png", 10), projectId: "BP" })), ctx());

    expect(response.status).toBe(413);
    expect((await response.json()).error).toMatch(/of its 1 MB of file storage, so no more files/);
    expect(openUploadStream).not.toHaveBeenCalled();
    expect(aggregate.mock.calls[0][0][0]).toEqual({
      $match: { "metadata.organisation": scopedToDefaultOrganisation().organisation },
    });

    storedBytes = 1024 * 1024 - 10;
    expect((await POST(request(form({ file: png("fits.png", 10), projectId: "BP" })), ctx())).status).toBe(200);
  });

  describe("storage follows the plan on the hosted service (BP-967)", () => {
    const MB = 1024 * 1024;

    beforeEach(() => {
      process.env.ORGANISATION_DOMAIN = "board-planner.com";
      process.env.ORGANISATION_DEFAULT_HOST = "app.example.com";
      process.env.ORGANISATION_REQUESTS_PER_MINUTE = "0";
      storedBytes = 1024 * MB - 5;
    });

    afterEach(() => {
      delete process.env.ORGANISATION_DEFAULT_HOST;
      delete process.env.ORGANISATION_REQUESTS_PER_MINUTE;
    });

    it("stops a Free organisation at 1 GB and says Pro holds more", async () => {
      const response = await POST(request(form({ file: png("big.png", 10), projectId: "BP" })), ctx());

      expect(response.status).toBe(413);
      expect((await response.json()).error).toMatch(/of its 1 GB of file storage on the Free plan.*Upgrade to Pro for 20 GB\.$/);
      expect(openUploadStream).not.toHaveBeenCalled();
    });

    it("lets a Pro organisation, or its trial, past 1 GB up to 20 GB", async () => {
      getOrganisation.mockResolvedValue({ entitlements: { plan: "pro", features: [] } });

      expect((await POST(request(form({ file: png("big.png", 10), projectId: "BP" })), ctx())).status).toBe(200);

      storedBytes = 20480 * MB - 5;
      const full = await POST(request(form({ file: png("past.png", 10), projectId: "BP" })), ctx());
      expect(full.status).toBe(413);
      expect((await full.json()).error).toMatch(/of its 20 GB of file storage, so no more files can be uploaded\. Write to contact@board-planner\.com about Enterprise for more\.$/);
    });
  });
});
