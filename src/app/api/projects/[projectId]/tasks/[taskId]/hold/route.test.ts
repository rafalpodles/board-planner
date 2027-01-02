import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  takeTask: vi.fn(),
  releaseHold: vi.fn(),
  taskVerdict: vi.fn(),
  user: { _id: "u1", viaMachineCredential: true, agentCredential: "cred", agentSession: "sess" } as Record<string, unknown>,
}));

vi.mock("@/lib/task-hold-service", () => ({ takeTask: m.takeTask, releaseHold: m.releaseHold }));
vi.mock("@/lib/task-permission", () => ({ taskVerdict: m.taskVerdict }));
vi.mock("@/lib/task-execution-view", () => ({ withApiExecution: async (_db: unknown, task: object) => task }));
vi.mock("@/lib/middleware", () => {
  const guard = (_needs: string, handler: (req: Request, ctx: unknown) => Promise<Response>) => (req: Request, ctx: object) =>
    handler(req, { ...ctx, user: m.user, db: {} });
  return { withTaskPermission: guard, withProjectPermission: guard };
});

const { DELETE, POST } = await import("./route");
const TASK = "507f1f77bcf86cd799439011";
const ctx = (taskId = TASK) => ({ params: Promise.resolve({ projectId: "p1", taskId }) }) as never;
const call = (method: string, body?: unknown) =>
  new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}/hold`, {
    method,
    headers: { "content-type": "application/json", "x-bp-client": "mcp" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  m.user = { _id: "u1", viaMachineCredential: true, agentCredential: "cred", agentSession: "sess", oauthClientName: "Claude Code" };
  m.taskVerdict.mockResolvedValue({ kind: "allowed" });
  m.takeTask.mockResolvedValue({ ok: true, data: { _id: TASK }, hold: { client: "Claude Code" } });
  m.releaseHold.mockResolvedValue({ ok: true, data: { _id: TASK }, hold: null });
});

describe("the hold of a task", () => {
  it("is taken as the connection that asks", async () => {
    const res = await POST(call("POST", {}), ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ _id: TASK, hold: { client: "Claude Code" } });
    expect(m.takeTask).toHaveBeenCalledWith({}, "p1", TASK, { kind: "connection", user: "u1", credential: "cred", session: "sess", client: "Claude Code", overMcp: true }, { resume: false });
  });

  it("says when the session had the task already", async () => {
    m.takeTask.mockResolvedValue({ ok: true, data: { _id: TASK }, hold: { client: "Claude Code" }, alreadyHeld: true });
    expect(await (await POST(call("POST", {}), ctx())).json()).toMatchObject({ alreadyHeld: true });
  });

  it("names an API token as one, with no session", async () => {
    m.user = { _id: "u1", viaMachineCredential: true, agentCredential: "cred" };
    await POST(call("POST", { resume: true }), ctx());
    expect(m.takeTask).toHaveBeenCalledWith({}, "p1", TASK, expect.objectContaining({ client: "an API token", session: null }), { resume: true });
  });

  it("is not for a person's session, nor for a worker machine", async () => {
    for (const user of [{ _id: "u1" }, { _id: "w1", viaMachineCredential: true }]) {
      m.user = user;
      expect((await POST(call("POST", {}), ctx())).status).toBe(403);
    }
    expect(m.takeTask).not.toHaveBeenCalled();
  });

  it("needs the right to move the task too", async () => {
    m.taskVerdict.mockResolvedValue({ kind: "refused", message: "no" });
    expect((await POST(call("POST", {}), ctx())).status).toBe(403);
    expect(m.takeTask).not.toHaveBeenCalled();
  });

  it.each([["edit"], ["move"]])("is not taken back by a person whose role does not let them %s the task, since it moves the card", async (missing) => {
    m.user = { _id: "u2" };
    m.taskVerdict.mockImplementation(async (_db, _user, _project, _task, action) => (action === missing ? { kind: "refused", message: "no" } : { kind: "allowed" }));
    expect((await DELETE(call("DELETE"), ctx())).status).toBe(403);
    expect(m.releaseHold).not.toHaveBeenCalled();
  });

  it("is given back by its holder whatever the role, which let it take the task by a move", async () => {
    m.taskVerdict.mockResolvedValue({ kind: "refused", message: "no" });
    expect((await DELETE(call("DELETE"), ctx())).status).toBe(200);
  });

  it("refuses a malformed resume or id", async () => {
    expect((await POST(call("POST", { resume: "yes" }), ctx())).status).toBe(400);
    expect((await POST(call("POST", {}), ctx("nope"))).status).toBe(400);
    expect((await DELETE(call("DELETE"), ctx("nope"))).status).toBe(400);
  });

  it("answers a conflict with who holds the task", async () => {
    const holdConflict = { client: "Codex", since: "x" };
    m.takeTask.mockResolvedValue({ ok: false, error: "held", status: 409, holdConflict });
    const res = await POST(call("POST", {}), ctx());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "held", holdConflict });
  });

  it("is given back by its holder, or taken back by a person in the app", async () => {
    expect(await (await DELETE(call("DELETE"), ctx())).json()).toEqual({ _id: TASK, hold: null });
    expect(m.releaseHold).toHaveBeenCalledWith({}, "p1", TASK, "u1", expect.objectContaining({ kind: "connection" }));
    m.user = { _id: "u2" };
    await DELETE(call("DELETE", { since: "2027-01-02T10:00:00.000Z" }), ctx());
    expect(m.releaseHold).toHaveBeenLastCalledWith({}, "p1", TASK, "u2", { kind: "person" }, new Date("2027-01-02T10:00:00.000Z"));
  });

  it.each([[undefined], [{}], [{ since: "soon" }], [{ since: 5 }]])("is not taken back by a person who does not say which hold (%j)", async (body) => {
    m.user = { _id: "u2" };
    expect((await DELETE(call("DELETE", body), ctx())).status).toBe(400);
    expect(m.releaseHold).not.toHaveBeenCalled();
  });
});
