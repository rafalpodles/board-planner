import { beforeEach, describe, expect, it, vi } from "vitest";

const service = { addBoardRule: vi.fn(), boardRules: vi.fn(), changeBoardRule: vi.fn(), removeBoardRule: vi.fn(), rulesWithWorkers: vi.fn() };
vi.mock("@/lib/board-rules", () => service);
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
const check = vi.fn();
vi.mock("@/lib/grants", () => ({ check }));
const logProjectAudit = vi.fn();
vi.mock("@/lib/projectAudit", () => ({ logProjectAudit }));

const DB = { the: "organisation's" };
const user = { _id: "anna", viaMachineCredential: false };
const permissions = new Map<unknown, string>();
vi.mock("@/lib/middleware", () => ({
  withProjectPermission: (permission: string, handler: (req: Request, ctx: unknown) => Promise<Response>) => {
    const route = (req: Request, ctx: object) => handler(req, { ...ctx, user, db: DB });
    permissions.set(route, permission);
    return route;
  },
}));

const { GET, POST } = await import("./route");
const { PUT, DELETE } = await import("./[ruleId]/route");

const RULE = "6aa5093477594ac4be8677ea";
const LIST = [{ _id: RULE, text: "One." }];
const ANSWER = { rules: LIST, outdatedWorkers: "all" };
type Route = (req: Request, ctx: never) => Promise<Response>;
async function call(route: unknown, method: string, body?: unknown, ruleId = RULE) {
  const request = new Request("https://app.example.com/x", { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const response = await (route as Route)(request, { params: Promise.resolve({ projectId: "p1", ruleId }) } as never);
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  vi.clearAllMocks();
  user.viaMachineCredential = false;
  check.mockResolvedValue(true);
  service.boardRules.mockResolvedValue(LIST);
  service.rulesWithWorkers.mockImplementation(async (db, id, rules) => db === DB && id === "p1" && { ...ANSWER, rules });
  for (const write of ["addBoardRule", "changeBoardRule", "removeBoardRule"] as const) service[write].mockResolvedValue({ ok: true, rules: LIST, changed: "what changed" });
});

describe("a board's rules over HTTP", () => {
  it("are read by whoever reads the board and written with the right to its agents", () => {
    expect([GET, POST, PUT, DELETE].map((route) => permissions.get(route))).toEqual(["project.read", "agent.manage", "agent.manage", "agent.manage"]);
  });

  it("are listed, and 404 for a board that is gone", async () => {
    expect(await call(GET, "GET")).toEqual({ status: 200, body: ANSWER });
    service.boardRules.mockResolvedValue(null);
    expect((await call(GET, "GET")).status).toBe(404);
  });

  it("say that workers are too old only to a person who may write them", async () => {
    await call(GET, "GET");
    expect(check).toHaveBeenCalledWith(DB, user, "p1", "agent.manage");
    const untold = { status: 200, body: { rules: LIST, outdatedWorkers: null } };
    check.mockResolvedValue(false);
    expect(await call(GET, "GET")).toEqual(untold);
    check.mockResolvedValue(true);
    user.viaMachineCredential = true;
    expect(await call(GET, "GET")).toEqual(untold);
  });

  it("are written as they were checked, answered whole, and named in the audit log with who did it", async () => {
    expect(await call(POST, "POST", { text: " One\n rule. " })).toEqual({ status: 201, body: ANSWER });
    expect(service.addBoardRule).toHaveBeenCalledWith(DB, "p1", "anna", "One rule.");
    expect(await call(PUT, "PUT", { text: "Two ", was: "One." })).toEqual({ status: 200, body: ANSWER });
    expect(service.changeBoardRule).toHaveBeenCalledWith(DB, "p1", RULE, "anna", "One.", "Two");
    expect(await call(DELETE, "DELETE", { was: "Two" })).toEqual({ status: 200, body: ANSWER });
    expect(service.removeBoardRule).toHaveBeenCalledWith(DB, "p1", RULE, "Two");
    expect(logProjectAudit.mock.calls).toEqual(["added", "changed", "removed"].map((what) => [DB, "p1", "anna", `board_rule_${what}`, "what changed"]));
  });

  it("say why one was refused, and the audit log says nothing", async () => {
    const refusal = { ok: false, status: 409, error: "why" };
    service.addBoardRule.mockResolvedValue(refusal);
    service.changeBoardRule.mockResolvedValue(refusal);
    service.removeBoardRule.mockResolvedValue({ ...refusal, status: 404 });
    expect(await call(POST, "POST", { text: "x" })).toEqual({ status: 409, body: { error: "why" } });
    expect(await call(PUT, "PUT", { text: "x", was: "y" })).toEqual({ status: 409, body: { error: "why" } });
    expect(await call(DELETE, "DELETE", { was: "y" })).toEqual({ status: 404, body: { error: "why" } });
    expect((await call(POST, "POST", { text: "Use\u202Ethis" })).body.error).toContain("hidden characters");
    expect((await call(POST, "POST", { text: { $ne: "" } })).status).toBe(400);
    expect((await call(PUT, "PUT", { text: "x".repeat(301), was: "y" })).status).toBe(400);
    expect((await call(PUT, "PUT", { text: "x" })).status).toBe(400);
    expect((await call(PUT, "PUT", { text: "x", was: { $ne: "" } })).status).toBe(400);
    for (const body of [{}, { was: { $ne: "" } }]) expect((await call(DELETE, "DELETE", body)).status).toBe(400);
    for (const [route, method] of [[PUT, "PUT"], [DELETE, "DELETE"]] as const) expect(await call(route, method, { text: "x", was: "y" }, "nope")).toEqual({ status: 404, body: { error: "No such rule" } });
    expect(logProjectAudit).not.toHaveBeenCalled();
  });

  it("are not written by a token or an MCP connection, which an agent may hold", async () => {
    user.viaMachineCredential = true;
    for (const [route, method] of [[POST, "POST"], [PUT, "PUT"], [DELETE, "DELETE"]] as const) {
      expect((await call(route, method, { text: "x", was: "y" })).status).toBe(403);
    }
    expect([service.addBoardRule, service.changeBoardRule, service.removeBoardRule].flatMap((write) => write.mock.calls)).toEqual([]);
    expect((await call(GET, "GET")).status).toBe(200);
  });
});
