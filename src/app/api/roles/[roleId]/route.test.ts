import { describe, it, expect, vi, beforeEach } from "vitest";

const { getAuthUser, logInstanceAudit, getOrganisation, boardsManagedOnlyThrough } = vi.hoisted(() => ({
  getAuthUser: vi.fn(),
  logInstanceAudit: vi.fn(),
  getOrganisation: vi.fn(),
  boardsManagedOnlyThrough: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getAuthUser, RateLimitError: class RateLimitError extends Error {} }));
vi.mock("@/lib/instanceAudit", () => ({ logInstanceAudit }));
vi.mock("@/lib/organisation", async (original) => ({
  ...(await original<typeof import("@/lib/organisation")>()),
  getOrganisation,
}));
vi.mock("@/lib/grants", async (original) => ({
  ...(await original<typeof import("@/lib/grants")>()),
  boardsManagedOnlyThrough,
}));

const { PUT, DELETE } = await import("./route");
const { Role } = await import("@/models/role");
const { Grant } = await import("@/models/grant");
const { Invitation } = await import("@/models/invitation");
const { Project } = await import("@/models/project");
const { DEFAULT_ORGANISATION_ID } = await import("@/lib/organisation-field");

const ADMIN = { _id: "507f1f77bcf86cd799439011", username: "root", role: "admin", viaMachineCredential: false };
const LEAD = { _id: "64b0000000000000000000aa", name: "Lead", nameKey: "lead", permissions: ["project.read", "member.manage"], basedOn: "owner" };
const QA = { _id: "64b0000000000000000000bb", name: "QA", nameKey: "qa", permissions: ["project.read", "task.edit"], basedOn: "member" };
const STRANDED = [{ _id: "p1", name: "Orbit", key: "ORB" }];

const call = (handler: typeof PUT, method: string, id: string, { body, query = "" }: { body?: unknown; query?: string } = {}) =>
  handler(
    new Request(`http://localhost/api/roles/${id}${query}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve({ roleId: id }) }
  );

const plan = (name: "free" | "pro") =>
  getOrganisation.mockResolvedValue({ _id: DEFAULT_ORGANISATION_ID, name: "Acme", entitlements: { plan: name, features: [] } });

const matching = (rows: Record<string, unknown>[]) => (filter: unknown) => {
  const text = JSON.stringify(filter);
  const row = rows.find((r) => text.includes(`"${r._id}"`) || text.includes(`"nameKey":"${r.nameKey}"`)) ?? null;
  return { lean: async () => row, select: () => ({ lean: async () => row }) };
};

let grantUse: number;
let grantMoves: ReturnType<typeof vi.fn>;
let roleDelete: ReturnType<typeof vi.fn>;
let roleUpdate: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  plan("pro");
  getAuthUser.mockResolvedValue(ADMIN);
  boardsManagedOnlyThrough.mockResolvedValue([]);
  grantUse = 0;
  vi.spyOn(Role, "findOne").mockImplementation(matching([LEAD, QA]) as never);
  vi.spyOn(Grant, "countDocuments").mockImplementation((async () => grantUse) as never);
  vi.spyOn(Invitation, "countDocuments").mockResolvedValue(0 as never);
  vi.spyOn(Project, "countDocuments").mockResolvedValue(0 as never);
  grantMoves = vi.fn(async () => ({}));
  vi.spyOn(Grant, "updateMany").mockImplementation(grantMoves as never);
  vi.spyOn(Invitation, "updateMany").mockResolvedValue({} as never);
  vi.spyOn(Project, "updateMany").mockResolvedValue({} as never);
  roleDelete = vi.fn(async () => ({ deletedCount: 1 }));
  vi.spyOn(Role, "deleteOne").mockImplementation(roleDelete as never);
  roleUpdate = vi.fn((_filter: unknown, update: { $set: Record<string, unknown> }) => ({ lean: async () => ({ ...LEAD, ...update.$set }) }));
  vi.spyOn(Role, "findOneAndUpdate").mockImplementation(roleUpdate as never);
});

describe("PUT /api/roles/:id (BP-1181)", () => {
  it("renames a role and replaces its permissions", async () => {
    const res = await call(PUT, "PUT", LEAD._id, { body: { name: "Team lead", permissions: ["member.manage", "column.manage"] } });

    expect(res.status).toBe(200);
    expect(roleUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ _id: LEAD._id }),
      { $set: { name: "Team lead", nameKey: "team lead", permissions: ["project.read", "column.manage", "member.manage"] } },
      expect.anything()
    );
  });

  it("refuses to take member management from a role that is all that keeps a board managed", async () => {
    boardsManagedOnlyThrough.mockResolvedValue(STRANDED);

    const res = await call(PUT, "PUT", LEAD._id, { body: { permissions: ["task.edit"] } });

    expect(res.status).toBe(409);
    expect((await res.json()).boards).toEqual(STRANDED);
    expect(boardsManagedOnlyThrough).toHaveBeenCalledWith(expect.anything(), LEAD._id);
    expect(roleUpdate).not.toHaveBeenCalled();
  });

  it("does not ask about managers when member management stays", async () => {
    boardsManagedOnlyThrough.mockResolvedValue(STRANDED);

    expect((await call(PUT, "PUT", LEAD._id, { body: { permissions: ["member.manage", "task.edit"] } })).status).toBe(200);
  });

  it("is refused on a plan without custom roles", async () => {
    plan("free");

    expect((await call(PUT, "PUT", LEAD._id, { body: { name: "X" } })).status).toBe(402);
    expect(roleUpdate).not.toHaveBeenCalled();
  });

  it("answers 404 for a role this organisation does not have", async () => {
    expect((await call(PUT, "PUT", "64b0000000000000000000cc", { body: { name: "X" } })).status).toBe(404);
  });
});

describe("DELETE /api/roles/:id (BP-1181)", () => {
  it("deletes a role nobody holds", async () => {
    const res = await call(DELETE, "DELETE", QA._id);

    expect(res.status).toBe(200);
    expect(roleDelete).toHaveBeenCalledWith(expect.objectContaining({ _id: QA._id }));
    expect(grantMoves).not.toHaveBeenCalled();
  });

  it("refuses to delete a role in use without saying where its holders go", async () => {
    grantUse = 3;

    const res = await call(DELETE, "DELETE", QA._id);

    expect(res.status).toBe(409);
    expect((await res.json()).use).toEqual({ grants: 3, invitations: 0, mappings: 0 });
    expect(roleDelete).not.toHaveBeenCalled();
  });

  it("moves its holders to the role named, before and again after the delete", async () => {
    grantUse = 3;

    const res = await call(DELETE, "DELETE", QA._id, { query: "?moveTo=Member" });

    expect(res.status).toBe(200);
    expect(roleDelete).toHaveBeenCalled();
    expect(grantMoves).toHaveBeenCalledTimes(2);
    expect(grantMoves).toHaveBeenCalledWith(expect.objectContaining({ objectType: "project", relation: QA._id }), { $set: { relation: "member" } });
  });

  it("refuses to move holders onto the role being deleted", async () => {
    grantUse = 3;

    expect((await call(DELETE, "DELETE", QA._id, { query: `?moveTo=${QA._id}` })).status).toBe(400);
    expect(roleDelete).not.toHaveBeenCalled();
  });

  it("refuses a move that leaves a board with nobody to manage its members", async () => {
    grantUse = 1;
    boardsManagedOnlyThrough.mockResolvedValue(STRANDED);

    const res = await call(DELETE, "DELETE", LEAD._id, { query: "?moveTo=member" });

    expect(res.status).toBe(409);
    expect(grantMoves).not.toHaveBeenCalled();
    expect(roleDelete).not.toHaveBeenCalled();
  });

  it("lets a role that manages members go to owner, which manages them too", async () => {
    grantUse = 1;
    boardsManagedOnlyThrough.mockResolvedValue(STRANDED);

    expect((await call(DELETE, "DELETE", LEAD._id, { query: "?moveTo=owner" })).status).toBe(200);
    expect(boardsManagedOnlyThrough).not.toHaveBeenCalled();
  });

  it("is refused to somebody who is not an instance admin", async () => {
    getAuthUser.mockResolvedValue({ ...ADMIN, role: "member" });

    expect((await call(DELETE, "DELETE", QA._id)).status).toBe(403);
    expect(roleDelete).not.toHaveBeenCalled();
  });
});
