import { beforeEach, describe, expect, it, vi } from "vitest";

const verifyWorkerCredential = vi.fn();
const exists = vi.fn();
const findOwner = vi.fn();
const check = vi.fn();
const filesNamedBy = vi.fn();
const readPicture = vi.fn();

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/models/task", () => ({ Task: { exists } }));
vi.mock("@/models/user", () => ({
  User: { exists: async () => null, findOne: (filter: unknown) => ({ select: () => ({ lean: () => findOwner(filter) }) }) },
}));
vi.mock("@/lib/grants", () => ({ check }));
vi.mock("@/lib/worker-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/worker-service")>()),
  verifyWorkerCredential,
}));
vi.mock("@/lib/task-pictures", () => ({ filesNamedBy, readPicture, MAX_PICTURE_BYTES: 5 * 1024 * 1024 }));

const route = await import("./task-picture-route");

const WORKER = "69a52e3b399b27d3cbb2c5a5";
const OWNER = "69a52e3b399b27d3cbb2c5b6";
const PROJECT = "69a52e3b399b27d3cbb2c5b7";
const TASK = "69a52e3b399b27d3cbb2c5b8";
const FILE = "6a9d0f0b5d781bded2cb9901";
const authed = { authorization: "Bearer cpw_secret", "x-worker-id": WORKER };
const PICTURE = { kind: "picture", type: "image/png", bytes: Buffer.from("the bytes") };

function get({ headers = authed as Record<string, string>, query = "?runId=run-1", fileId = FILE, taskId = TASK } = {}) {
  const url = `http://localhost/api/projects/${PROJECT}/tasks/${taskId}/pictures/${fileId}${query}`;
  return route.GET(new Request(url, { headers }), { params: Promise.resolve({ projectId: PROJECT, taskId, fileId }) });
}

const refused = async (response: Response) => ({ status: response.status, body: await response.json() });

beforeEach(() => {
  vi.clearAllMocks();
  verifyWorkerCredential.mockResolvedValue({ _id: WORKER, credentialHash: "h", enabled: true, owner: OWNER });
  exists.mockResolvedValue({ _id: TASK });
  findOwner.mockResolvedValue({ _id: OWNER, role: "member" });
  check.mockResolvedValue(true);
  filesNamedBy.mockResolvedValue({ files: [{ fileId: FILE, from: "description" }], more: false });
  readPicture.mockResolvedValue(PICTURE);
});

describe("GET a picture of a task", () => {
  it("gives the machine holding the run the bytes, under the type they are", async () => {
    const response = await get();

    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PICTURE.bytes);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "image/png",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
      "content-disposition": "attachment",
    });
    expect(readPicture).toHaveBeenCalledWith(expect.anything(), PROJECT, FILE);
    expect(check).toHaveBeenCalledWith(expect.anything(), { _id: OWNER, role: "member" }, PROJECT, "project.read");
    expect(findOwner.mock.calls[0][0]).toMatchObject({ _id: OWNER, deactivatedAt: null });
  });

  it("asks whether this machine holds that run of that task on that board", async () => {
    await get();

    expect(exists.mock.calls[0][0]).toMatchObject({ _id: TASK, project: PROJECT, "execution.workerId": WORKER, "execution.runId": "run-1" });
  });

  it.each([
    ["does not hold the run", () => exists.mockResolvedValue(null), {}],
    ["names no run", () => {}, { query: "" }],
    ["names an empty run", () => {}, { query: "?runId=" }],
    ["names a run no claim could have made", () => {}, { query: "?runId=$execution.runId" }],
    ["names a task by something that is not an id", () => {}, { taskId: "TP-1" }],
    ["belongs to somebody who may no longer read the board", () => check.mockResolvedValue(false), {}],
    ["belongs to nobody active", () => findOwner.mockResolvedValue(null), {}],
    ["has no owner", () => verifyWorkerCredential.mockResolvedValue({ _id: WORKER, enabled: true }), {}],
    ["is switched off", () => verifyWorkerCredential.mockResolvedValue({ _id: WORKER, enabled: false, owner: OWNER }), {}],
  ])("answers 403 to a machine that %s, and looks at no file", async (_, arrange, asked) => {
    arrange();

    expect((await get(asked)).status).toBe(403);
    expect(filesNamedBy).not.toHaveBeenCalled();
    expect(readPicture).not.toHaveBeenCalled();
  });

  it("is not for a person, whatever their token", async () => {
    expect((await get({ headers: { authorization: "Bearer cp_token" } })).status).toBe(401);
    expect((await get({ headers: { cookie: "session=cps_x" } })).status).toBe(401);
    verifyWorkerCredential.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
    expect(exists).not.toHaveBeenCalled();
  });

  it("answers the same to a file the task does not name, one of another board, and no file id", async () => {
    filesNamedBy.mockResolvedValue({ files: [], more: false });
    const notNamed = await refused(await get());
    expect(readPicture).not.toHaveBeenCalled();

    filesNamedBy.mockResolvedValue({ files: [{ fileId: FILE, from: "comment" }], more: false });
    readPicture.mockResolvedValue({ kind: "missing" });
    const notThisBoards = await refused(await get());

    expect(notNamed).toEqual({ status: 404, body: { error: "File not found" } });
    expect(notThisBoards).toEqual(notNamed);
    expect(await refused(await get({ fileId: "aaaaaaaaaaaa" }))).toEqual(notNamed);
  });

  it("finds a file whose id is asked for in capitals", async () => {
    expect((await get({ fileId: FILE.toUpperCase() })).status).toBe(200);
  });

  it("says when a file of the task is no picture, or too large a one", async () => {
    readPicture.mockResolvedValue({ kind: "not-a-picture" });
    expect(await refused(await get())).toEqual({ status: 415, body: { error: "Not a PNG, JPEG, GIF or WebP picture" } });

    readPicture.mockResolvedValue({ kind: "too-large" });
    expect(await refused(await get())).toEqual({ status: 413, body: { error: "Larger than 5 MB" } });
  });
});
