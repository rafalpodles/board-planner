import { beforeEach, describe, expect, it, vi } from "vitest";

const verifyWorkerCredential = vi.fn();
const recordJournal = vi.fn();

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/run-journal", () => ({ recordJournal }));
vi.mock("@/lib/worker-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/worker-service")>()),
  verifyWorkerCredential,
}));

const { POST } = await import("./route");

const WORKER_ID = "69a52e3b399b27d3cbb2c5a5";
const TASK_ID = "69a52e3b399b27d3cbb2c5b7";
const ENTRIES = [{ seq: 1, age: 0, kind: "command", command: "npm" }];
const SENT = { taskId: TASK_ID, runId: "r1", entries: ENTRIES };

const post = (body: unknown, headers: Record<string, string> = { authorization: "Bearer cpw_secret", "x-worker-id": WORKER_ID }) =>
  POST(new Request("http://localhost/x", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), {
    params: Promise.resolve({ workerId: WORKER_ID }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  verifyWorkerCredential.mockResolvedValue({ _id: WORKER_ID, credentialHash: "h", enabled: true });
  recordJournal.mockResolvedValue({ ok: true, full: false });
});

describe("POST /api/workers/:workerId/journal", () => {
  it("records the entries as the machine whose credential it is, whatever worker the body names", async () => {
    const response = await post({ ...SENT, workerId: "another" });

    expect([response.status, await response.json()]).toEqual([200, { full: false }]);
    expect(recordJournal).toHaveBeenCalledWith(expect.anything(), { taskId: TASK_ID, runId: "r1", workerId: WORKER_ID }, ENTRIES);
  });

  it("is a machine's only, and not one that is switched off", async () => {
    expect((await post(SENT, {})).status).toBe(401);
    verifyWorkerCredential.mockResolvedValue({ _id: WORKER_ID, enabled: false });
    expect((await post(SENT)).status).toBe(403);
    expect(recordJournal).not.toHaveBeenCalled();
  });

  it.each([
    ["no task", { taskId: { $ne: null } }],
    ["no run", { runId: " " }],
    ["a run that is no text", { runId: { $ne: null } }],
    ["entries that are no list", { entries: { length: 1 } }],
  ])("refuses %s with 400", async (_, over) => {
    expect((await post({ ...SENT, ...over })).status).toBe(400);
    expect(recordJournal).not.toHaveBeenCalled();
  });

  it("says when the run takes no more, and when the machine does not hold it", async () => {
    recordJournal.mockResolvedValueOnce({ ok: true, full: true });
    expect(await (await post(SENT)).json()).toEqual({ full: true });
    recordJournal.mockResolvedValueOnce({ ok: false, status: 409, error: "gone" });
    expect((await post(SENT)).status).toBe(409);
  });
});
