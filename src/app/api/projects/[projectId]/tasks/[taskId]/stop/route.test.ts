import { beforeEach, describe, expect, it, vi } from "vitest";

const askToStop = vi.fn();
const check = vi.fn();
const permission = vi.fn();

vi.mock("@/lib/run-stop", () => ({ askToStop, STOP_NEEDS_A_PERSON: "needs a person" }));
vi.mock("@/lib/grants", () => ({ check }));
vi.mock("@/lib/middleware", () => ({
  withProjectPermission: (needed: string, handler: (req: Request, ctx: unknown) => Promise<Response>) => {
    permission(needed);
    return (req: Request, ctx: unknown) =>
      handler(req, {
        ...(ctx as object),
        user: { _id: "u-ann", viaMachineCredential: (req.headers.get("authorization") ?? "").startsWith("Bearer ") },
        db: { organisation: "o1" },
      });
  },
}));

const { POST } = await import("./route");

const TASK_ID = "69a52e3b399b27d3cbb2c5b7";
const STARTED = "2027-01-02T10:00:00.000Z";

function post(body: unknown = { startedAt: STARTED }, { taskId = TASK_ID, asMachine = false } = {}) {
  const req = new Request(`https://app.example.com/api/projects/p1/tasks/${taskId}/stop`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(asMachine ? { authorization: "Bearer cp_x" } : {}) },
    body: JSON.stringify(body),
  });
  return POST(req, { params: Promise.resolve({ projectId: "p1", taskId }) } as never);
}

beforeEach(() => {
  askToStop.mockReset().mockResolvedValue({ ok: true });
  check.mockReset().mockResolvedValue(false);
});

describe("POST /api/projects/:projectId/tasks/:taskId/stop", () => {
  it("asks as the person in the session, for the run they were looking at", async () => {
    const res = await post();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ stopping: true });
    expect(askToStop).toHaveBeenCalledWith({ organisation: "o1" }, "p1", TASK_ID, STARTED, { userId: "u-ann", managesWorkers: false });
  });

  it("says whether that person manages the board's workers", async () => {
    check.mockResolvedValue(true);
    await post();

    expect(check).toHaveBeenCalledWith({ organisation: "o1" }, expect.objectContaining({ _id: "u-ann" }), "p1", "worker.manage");
    expect(askToStop.mock.calls[0][4]).toEqual({ userId: "u-ann", managesWorkers: true });
  });

  it("refuses every machine credential with 403, whoever owns it, before anything is read", async () => {
    check.mockResolvedValue(true);
    const res = await post({}, { asMachine: true });

    expect(res.status).toBe(403);
    expect(askToStop).not.toHaveBeenCalled();
  });

  it.each([{}, { startedAt: 5 }, { startedAt: "soon" }, { startedAt: { $gt: "" } }])("refuses a request that names no run: %o", async (body) => {
    expect((await post(body)).status).toBe(400);
    expect(askToStop).not.toHaveBeenCalled();
  });

  it("passes a refusal through with its status", async () => {
    askToStop.mockResolvedValue({ ok: false, status: 409, error: "too old" });
    const res = await post();

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "too old" });
  });

  it("refuses a task id that is not one", async () => {
    expect((await post(undefined, { taskId: "nope" })).status).toBe(400);
  });
});
