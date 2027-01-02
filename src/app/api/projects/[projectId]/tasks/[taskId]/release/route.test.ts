import { describe, it, expect, vi, beforeEach } from "vitest";

const releaseTask = vi.fn();
const settleStoppedRun = vi.fn();

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/task-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/task-service")>()),
  releaseTask,
  settleStoppedRun,
}));
vi.mock("@/models/worker", () => ({
  Worker: { find: () => ({ select: () => ({ lean: async () => [] }) }) },
}));
// Models the real middleware rather than deriving one fact from another: the worker branch needs a
// Bearer AND x-worker-id and yields a verified workerId; a cp_/cpat_ token is a machine credential
// with NO verified worker id; a cookie session is a person. The old mock defined
// viaMachineCredential AS the presence of x-worker-id, which made the machine-without-header case —
// the one that turned out to be a hole — impossible to express (BP-336).
vi.mock("@/lib/middleware", () => ({
  withProjectAccessOrWorker:
    (_permission: string, handler: (req: Request, ctx: unknown) => Promise<Response>) =>
    (req: Request, ctx: unknown) => {
      const bearer = (req.headers.get("authorization") ?? "").startsWith("Bearer ");
      const header = req.headers.get("x-worker-id");
      const asWorker = bearer && !!header;
      return handler(req, {
        ...(ctx as object),
        user: { _id: "u1", viaMachineCredential: bearer },
        db: scopedToDefaultOrganisation(),
        ...(asWorker ? { workerId: header } : {}),
      });
    },
}));

const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const { POST } = await import("./route");

type Principal = "person" | "machineToken" | "worker";

function headersFor(principal: Principal): Record<string, string> {
  if (principal === "worker") return { authorization: "Bearer cpw_x", "x-worker-id": "w1" };
  if (principal === "machineToken") return { authorization: "Bearer cp_x" };
  return {};
}

function request(body: unknown, principal: Principal = "person") {
  return new Request("https://app.example.com/api/projects/p1/tasks/t1/release", {
    method: "POST",
    headers: { "content-type": "application/json", ...headersFor(principal) },
    body: JSON.stringify(body),
  });
}

const ctx = () => ({ params: Promise.resolve({ projectId: "p1", taskId: "t1" }) });

beforeEach(() => {
  vi.clearAllMocks();
  releaseTask.mockResolvedValue({ _id: "t1" });
});

// BP-305: releaseTask filtered on "held by SOME run", so worker A could release worker B's
// task mid-run — spending its attempt, or with refund:false parking it in escalation
describe("POST .../tasks/:taskId/release", () => {
  it("scopes a worker's release to the tasks it holds", async () => {
    const res = await POST(request({}, "worker"), ctx());

    expect(res.status).toBe(200);
    expect(releaseTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", "t1", { refund: true, workerId: "w1", actorId: "u1" });
  });

  it("keeps the scope on a no-refund release, which is the one that parks a task", async () => {
    await POST(request({ refund: false }, "worker"), ctx());

    expect(releaseTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", "t1", { refund: false, workerId: "w1", actorId: "u1" });
  });

  // BP-1278
  it("ends the stopped run a worker names, scoped to that run and that worker", async () => {
    settleStoppedRun.mockResolvedValue({ _id: "t1" });

    expect((await POST(request({ stoppedRun: "run-1" }, "worker"), ctx())).status).toBe(200);
    expect(settleStoppedRun).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", "t1", { workerId: "w1", runId: "run-1" });
    expect(releaseTask).not.toHaveBeenCalled();
  });

  it("answers 412 for a stopped run that no longer holds the task, and releases nothing instead", async () => {
    settleStoppedRun.mockResolvedValue(null);

    expect((await POST(request({ stoppedRun: "run-1" }, "worker"), ctx())).status).toBe(412);
    expect(releaseTask).not.toHaveBeenCalled();
  });

  it("lets nobody but a worker name one", async () => {
    expect((await POST(request({ stoppedRun: "run-1" }), ctx())).status).toBe(400);
    expect((await POST(request({ stoppedRun: "run-1" }, "machineToken"), ctx())).status).toBe(403);
    expect((await POST(request({ stoppedRun: { $ne: "" } }, "worker"), ctx())).status).toBe(400);
    expect(settleStoppedRun).not.toHaveBeenCalled();
  });

  it("leaves a person's release broad — that button clears a stuck card", async () => {
    const res = await POST(request({}), ctx());

    expect(res.status).toBe(200);
    expect(releaseTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", "t1", { refund: true, actorId: "u1" });
  });

  // The worker id is not self-asserted: the middleware verified the credential against it
  // BP-336: a cp_/cpat_ token is a machine credential that never carries x-worker-id, so keying
  // the scope on the header let it through to the broad release of whatever run held the task.
  it("refuses a machine credential that carries no verified worker id", async () => {
    const res = await POST(request({}, "machineToken"), ctx());

    expect(res.status).toBe(403);
    expect(releaseTask).not.toHaveBeenCalled();
  });

  it("refuses it on the no-refund path too, which is the one that parks a task", async () => {
    const res = await POST(request({ refund: false }, "machineToken"), ctx());

    expect(res.status).toBe(403);
    expect(releaseTask).not.toHaveBeenCalled();
  });

  it("takes the worker id from the middleware, not from the request", async () => {
    await POST(request({ workerId: "someone-else" }, "worker"), ctx());

    expect(releaseTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", "t1", { refund: true, workerId: "w1", actorId: "u1" });
  });

  // BP-326: the run id is what the release and phase routes authorise on
  it("answers with the published execution, not the stored one", async () => {
    releaseTask.mockResolvedValue({
      _id: "t1",
      title: "Held",
      execution: {
        runId: "run-secret-123",
        workerId: "w1",
        attempts: 2,
        phaseSeq: 9,
        lastError: "boom",
        startedAt: new Date(),
      },
    });

    const res = await POST(
      new Request("http://localhost/api/projects/p1/tasks/t1/release", { method: "POST" }),
      { params: Promise.resolve({ projectId: "p1", taskId: "t1" }) }
    );
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(text).not.toContain("run-secret-123");
    expect(text).not.toContain("phaseSeq");
  });
});
