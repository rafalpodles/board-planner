import { PERSON, UNATTENDED } from "@/lib/task-hold";
import { describe, it, expect, vi, beforeEach } from "vitest";

const changeStatus = vi.fn();
const gateOptions = vi.hoisted(() => ({ seen: [] as unknown[] }));

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
// `toApiExecution` too: the route now shapes what it answers with, so that the board cannot read
// the stored subdocument's defaults as a run in progress (BP-558)
vi.mock("@/lib/task-service", () => ({
  changeStatus,
  toApiExecution: (execution: { runId?: string } | undefined) =>
    execution?.runId ? execution : undefined,
}));
// Models the real middleware rather than deriving one fact from another: the worker branch needs a
// Bearer AND x-worker-id and yields a verified workerId; a cp_/cpat_ token is a machine credential
// with NO verified worker id; a cookie session is a person. The old mock defined
// viaMachineCredential AS the presence of x-worker-id, which made the machine-without-header case —
// the one that turned out to be a hole — impossible to express (BP-336).
vi.mock("@/lib/middleware", () => ({
  withProjectAccessOrWorker: (_permission: string, handler: (req: Request, ctx: unknown) => Promise<Response>, options?: unknown) => {
    gateOptions.seen.push(options);
    return (req: Request, ctx: unknown) => {
      const bearer = (req.headers.get("authorization") ?? "").startsWith("Bearer ");
      const header = req.headers.get("x-worker-id");
      const asWorker = bearer && !!header;
      return handler(req, {
        ...(ctx as object),
        user: { _id: "u1", viaMachineCredential: bearer },
        db: scopedToDefaultOrganisation(),
        ...(asWorker ? { workerId: header } : {}),
      });
    };
  },
}));

const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const { PATCH } = await import("./route");

type Principal = "person" | "machineToken" | "worker";

function headersFor(principal: Principal): Record<string, string> {
  if (principal === "worker") return { authorization: "Bearer cpw_x", "x-worker-id": "w1" };
  if (principal === "machineToken") return { authorization: "Bearer cp_x" };
  return {};
}

function request(body: unknown, principal: Principal = "person") {
  return new Request("https://app.example.com/api/projects/p1/tasks/t1/status", {
    method: "PATCH",
    headers: { "content-type": "application/json", ...headersFor(principal) },
    body: JSON.stringify(body),
  });
}

const ctx = () => ({ params: Promise.resolve({ projectId: "p1", taskId: "t1" }) });

beforeEach(() => {
  vi.clearAllMocks();
  changeStatus.mockResolvedValue({ ok: true, data: { _id: "t1" } });
});

describe("PATCH .../tasks/:taskId/status", () => {
  it("answers beside the task what an agent's session holds, or why it holds nothing (BP-1246)", async () => {
    changeStatus.mockResolvedValueOnce({ ok: true, data: { _id: "t1" }, hold: { since: "x" } });
    expect(await (await PATCH(request({ status: "doing" }, "machineToken"), ctx())).json()).toMatchObject({ _id: "t1", hold: { since: "x" } });
    changeStatus.mockResolvedValueOnce({ ok: true, data: { _id: "t1" }, notice: "not taken" });
    expect(await (await PATCH(request({ status: "doing" }, "machineToken"), ctx())).json()).toMatchObject({ _id: "t1", notice: "not taken" });
  });

  // BP-305: force was read from the body regardless of principal, so a worker credential
  // could take a task off another machine mid-run. CLAUDE.md already records the principle
  // for the PM agent: an unattended agent must not take work off a machine.
  it("refuses force from a machine credential", async () => {
    const res = await PATCH(request({ status: "todo", force: true }, "worker"), ctx());

    expect(res.status).toBe(403);
    expect(changeStatus).not.toHaveBeenCalled();
  });

  // BP-335: the hold refused the holder's own report, so every worker success path 409'd
  it("hands the verified worker id down so the holder is not refused its own report", async () => {
    const res = await PATCH(request({ status: "in_review" }, "worker"), ctx());

    expect(res.status).toBe(200);
    expect(changeStatus).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", "t1", "in_review", "u1", {
      force: false,
      holdActor: UNATTENDED,
      workerId: "w1",
      refundAttempt: false,
      endedWithQuestion: false,
    });
  });

  it("hands a worker's refund down", async () => {
    const res = await PATCH(request({ status: "in_review", refundAttempt: true }, "worker"), ctx());

    expect(res.status).toBe(200);
    expect(changeStatus).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", "t1", "in_review", "u1", {
      force: false,
      holdActor: UNATTENDED,
      workerId: "w1",
      refundAttempt: true,
      endedWithQuestion: false,
    });
  });

  it("hands the column the caller expects the task in down (BP-1128)", async () => {
    const res = await PATCH(request({ status: "done", from: "in_review", fromRun: "run-1" }, "worker"), ctx());

    expect(res.status).toBe(200);
    expect(changeStatus).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", "t1", "done", "u1", {
      force: false,
      holdActor: UNATTENDED,
      workerId: "w1",
      refundAttempt: false,
      endedWithQuestion: false,
      from: "in_review",
      fromRun: "run-1",
    });
  });

  it.each([{ from: 7 }, { from: "in_review", fromRun: 7 }])("refuses %o, and moves nothing", async (body) => {
    const res = await PATCH(request({ status: "done", ...body }, "worker"), ctx());

    expect(res.status).toBe(400);
    expect(changeStatus).not.toHaveBeenCalled();
  });

  it.each(["person", "machineToken"] as const)("refuses a refund from a %s, and moves nothing", async (principal) => {
    const res = await PATCH(request({ status: "in_review", refundAttempt: true }, principal), ctx());

    expect(res.status).toBe(403);
    expect(changeStatus).not.toHaveBeenCalled();
  });

  it("hands down that a worker's run ended with a question", async () => {
    await PATCH(request({ status: "in_review", endedWithQuestion: true }, "worker"), ctx());

    expect(changeStatus.mock.calls[0][5]).toMatchObject({ endedWithQuestion: true, refundAttempt: false });
  });

  it.each(["person", "machineToken"] as const)("refuses a question from a %s, and moves nothing", async (principal) => {
    const res = await PATCH(request({ status: "in_review", endedWithQuestion: true }, principal), ctx());

    expect(res.status).toBe(403);
    expect(changeStatus).not.toHaveBeenCalled();
  });

  it("takes only a real true as the refund", async () => {
    await PATCH(request({ status: "in_review", refundAttempt: "true" }, "worker"), ctx());

    expect(changeStatus.mock.calls[0][5]).toMatchObject({ refundAttempt: false });
  });

  it("leaves a person's force alone — it is how the board takes a task back", async () => {
    const res = await PATCH(request({ status: "todo", force: true }), ctx());

    expect(res.status).toBe(200);
    expect(changeStatus).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", "t1", "todo", "u1", {
      force: true,
      holdActor: PERSON,
      workerId: undefined,
      refundAttempt: false,
      endedWithQuestion: false,
    });
  });

  // Every case above sends the header and the verified id as the same value, so a revert to
  // `request.headers.get("x-worker-id")` in the route left all three green. This is the case that
  // separates them: a cookie session takes the person branch, where nothing has checked that header
  // — and under the revert it would collect the holder exemption and move a held task with no force.
  it("does not take a worker id from a header the middleware never verified", async () => {
    const forged = new Request("https://app.example.com/api/projects/p1/tasks/t1/status", {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-worker-id": "w1" },
      body: JSON.stringify({ status: "in_review" }),
    });

    const res = await PATCH(forged, ctx());

    expect(res.status).toBe(200);
    expect(changeStatus).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", "t1", "in_review", "u1", {
      force: false,
      holdActor: PERSON,
      workerId: undefined,
      refundAttempt: false,
      endedWithQuestion: false,
    });
  });

  // A machine credential that is not a worker: no verified id, so no exemption either
  it("gives an API token no worker id", async () => {
    await PATCH(request({ status: "in_review" }, "machineToken"), ctx());

    expect(changeStatus).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", "t1", "in_review", "u1", {
      force: false,
      holdActor: UNATTENDED,
      workerId: undefined,
      refundAttempt: false,
      endedWithQuestion: false,
    });
  });
});

describe("PATCH .../status for a person (BP-1184)", () => {
  it("decides the move on this task, so a role that may edit its own tasks may move them", () => {
    expect(gateOptions.seen).toContainEqual({ onTask: "move" });
  });
});
