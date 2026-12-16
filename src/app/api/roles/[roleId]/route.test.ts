import { describe, it, expect, vi, beforeEach } from "vitest";

const { getAuthUser, logInstanceAudit, getOrganisation, boardsManagedOnlyThrough, managerCounts } = vi.hoisted(() => ({
  managerCounts: vi.fn(),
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
  managerCounts,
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
const TRIAGER = {
  _id: "64b0000000000000000000dd",
  name: "Triager",
  nameKey: "triager",
  permissions: ["project.read", "task.comment", "task.watch", "task.move"],
  basedOn: "owner",
};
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
  managerCounts.mockImplementation(async (ids: string[]) => new Map(ids.map((id) => [id, 1])));
  vi.spyOn(Grant, "find").mockReturnValue({ select: () => ({ lean: async () => [{ _id: "g1", object: "p1" }] }) } as never);
  vi.spyOn(Project, "find").mockReturnValue({ select: () => ({ sort: () => ({ lean: async () => [{ _id: "p1", name: "Orbit" }] }) }) } as never);
  grantUse = 0;
  vi.spyOn(Role, "findOne").mockImplementation(matching([LEAD, QA, TRIAGER]) as never);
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

  it("gives member management back when a board lost its other managers while the role was being saved", async () => {
    boardsManagedOnlyThrough.mockResolvedValueOnce([]).mockResolvedValueOnce(STRANDED);
    const putBack = vi.spyOn(Role, "updateOne").mockResolvedValue({} as never);

    const res = await call(PUT, "PUT", LEAD._id, { body: { name: "Coordinator", permissions: ["task.edit"] } });

    expect(res.status).toBe(409);
    expect(putBack).toHaveBeenCalledWith(
      expect.objectContaining({ _id: LEAD._id, permissions: ["project.read", "task.edit"] }),
      { $set: { permissions: LEAD.permissions } }
    );
    expect(putBack).toHaveBeenCalledWith(expect.objectContaining({ _id: LEAD._id, nameKey: "coordinator" }), { $set: { name: "Lead", nameKey: "lead" } });
    expect(logInstanceAudit).not.toHaveBeenCalled();
  });

  // Another admin may have taken the old name meanwhile: the permissions still go back, and the 409 still names the boards
  it("puts member management back even when the old name was taken in between", async () => {
    boardsManagedOnlyThrough.mockResolvedValueOnce([]).mockResolvedValueOnce(STRANDED);
    const putBack = vi.spyOn(Role, "updateOne").mockImplementation((async (_filter: unknown, update: { $set: Record<string, unknown> }) => {
      if ("name" in update.$set) throw Object.assign(new Error("E11000"), { code: 11000 });
      return {};
    }) as never);

    const res = await call(PUT, "PUT", LEAD._id, { body: { name: "Coordinator", permissions: ["task.edit"] } });

    expect(res.status).toBe(409);
    expect((await res.json()).boards).toEqual(STRANDED);
    expect(putBack).toHaveBeenCalledWith(expect.anything(), { $set: { permissions: LEAD.permissions } });
    expect(putBack).toHaveBeenCalledWith(expect.anything(), { $set: { name: "Lead", nameKey: "lead" } });
  });

  it("does not hide a failure of the name restore other than a name taken meanwhile", async () => {
    boardsManagedOnlyThrough.mockResolvedValueOnce([]).mockResolvedValueOnce(STRANDED);
    vi.spyOn(Role, "updateOne").mockImplementation((async (_filter: unknown, update: { $set: Record<string, unknown> }) => {
      if ("name" in update.$set) throw new Error("connection reset");
      return {};
    }) as never);

    await expect(call(PUT, "PUT", LEAD._id, { body: { name: "Coordinator", permissions: ["task.edit"] } })).rejects.toThrow("connection reset");
  });

  it("restores nothing but the permissions when the request resent the role's own name", async () => {
    boardsManagedOnlyThrough.mockResolvedValueOnce([]).mockResolvedValueOnce(STRANDED);
    const putBack = vi.spyOn(Role, "updateOne").mockResolvedValue({} as never);

    await call(PUT, "PUT", LEAD._id, { body: { name: "Lead", permissions: ["task.edit"] } });

    expect(putBack).toHaveBeenCalledTimes(1);
  });

  it("does not touch the name when the request did not rename", async () => {
    boardsManagedOnlyThrough.mockResolvedValueOnce([]).mockResolvedValueOnce(STRANDED);
    const putBack = vi.spyOn(Role, "updateOne").mockResolvedValue({} as never);

    await call(PUT, "PUT", LEAD._id, { body: { permissions: ["task.edit"] } });

    expect(putBack).toHaveBeenCalledTimes(1);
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
    expect(grantMoves).toHaveBeenCalledTimes(1);
    expect(grantMoves.mock.calls[0].slice(0, 2)).toEqual([
      expect.objectContaining({ relation: QA._id }),
      { $set: { relation: "viewer" } },
    ]);
  });

  // Counted at nobody, given meanwhile: never to the role it started from, which may give more than it did
  it("moves what was given the role after it was counted to the broadest built-in role it holds every permission of", async () => {
    await call(DELETE, "DELETE", LEAD._id);
    expect(grantMoves.mock.calls.at(-1)![1]).toEqual({ $set: { relation: "viewer" } });

    await call(DELETE, "DELETE", TRIAGER._id);
    expect(grantMoves.mock.calls.at(-1)![1]).toEqual({ $set: { relation: "commenter" } });
  });

  it("counts an invitation an acceptance has claimed but not yet spent as holding the role", async () => {
    const counted = vi.spyOn(Invitation, "countDocuments").mockResolvedValue(1 as never);

    const res = await call(DELETE, "DELETE", QA._id);

    expect(res.status).toBe(409);
    expect(counted.mock.calls[0][0]).toMatchObject({
      $or: [{ status: "pending" }, { status: "accepted", acceptedBy: null }],
      "boards.relation": QA._id,
    });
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

  it("moves its holders back, and keeps the role, when a board lost its other managers during the move", async () => {
    grantUse = 1;
    managerCounts.mockResolvedValueOnce(new Map([["p1", 1]])).mockResolvedValueOnce(new Map([["p1", 0]]));

    const res = await call(DELETE, "DELETE", LEAD._id, { query: "?moveTo=member" });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("Orbit");
    expect(grantMoves.mock.calls.at(-1)!.slice(0, 2)).toEqual([
      expect.objectContaining({ _id: { $in: ["g1"] }, relation: "member" }),
      { $set: { relation: LEAD._id } },
    ]);
    expect(Invitation.updateMany).not.toHaveBeenCalled();
    expect(Project.updateMany).not.toHaveBeenCalled();
    expect(roleDelete).not.toHaveBeenCalled();
    // Counted before the move and again after it, or the two would always agree
    const [countedBefore, countedAfter] = managerCounts.mock.invocationCallOrder;
    const moved = grantMoves.mock.invocationCallOrder[0];
    expect(countedBefore).toBeLessThan(moved);
    expect(countedAfter).toBeGreaterThan(moved);
  });

  it("does not hold a board that had no living manager before the move against the delete", async () => {
    grantUse = 1;
    managerCounts.mockResolvedValue(new Map([["p1", 0]]));

    const res = await call(DELETE, "DELETE", LEAD._id, { query: "?moveTo=member" });

    expect(res.status).toBe(200);
    expect(Invitation.updateMany).toHaveBeenCalled();
    expect(roleDelete).toHaveBeenCalled();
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

// A role's permissions reach every grant, invitation and group mapping holding it, which outlive the token (BP-1186)
describe("a role changed from a machine credential", () => {
  beforeEach(() => {
    getAuthUser.mockResolvedValue({ ...ADMIN, viaMachineCredential: true });
    vi.spyOn(Role, "find").mockReturnValue({ select: () => ({ lean: async () => [LEAD, QA, TRIAGER] }) } as never);
  });

  it("is refused a permission the role did not hold, and writes nothing", async () => {
    const res = await call(PUT, "PUT", LEAD._id, { body: { permissions: ["member.manage", "column.manage"] } });

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/may only take permissions away from a role/);
    expect(roleUpdate).not.toHaveBeenCalled();
  });

  it("may take a permission away, or rename the role", async () => {
    expect((await call(PUT, "PUT", TRIAGER._id, { body: { permissions: ["task.comment"] } })).status).toBe(200);
    expect((await call(PUT, "PUT", LEAD._id, { body: { name: "Team lead" } })).status).toBe(200);
    expect(roleUpdate).toHaveBeenCalledTimes(2);
  });

  it("is refused a delete that moves the holders to a role with a permission this one lacked", async () => {
    grantUse = 3;

    const res = await call(DELETE, "DELETE", QA._id, { query: "?moveTo=Member" });

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/only to a role with no permission it lacked/);
    expect(grantMoves).not.toHaveBeenCalled();
    expect(roleDelete).not.toHaveBeenCalled();
  });

  // Sign-in gives the widest mapped role: narrowing a mapped one can hand somebody in two groups the other, wider one
  it("is refused a narrowing of a role a group mapping gives", async () => {
    vi.spyOn(Project, "countDocuments").mockResolvedValue(1 as never);

    const res = await call(PUT, "PUT", TRIAGER._id, { body: { permissions: ["task.comment"] } });

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/role a group mapping gives/);
    expect(roleUpdate).not.toHaveBeenCalled();
  });

  it("may rename a role a group mapping gives, or resend the permissions it holds", async () => {
    vi.spyOn(Project, "countDocuments").mockResolvedValue(1 as never);

    expect((await call(PUT, "PUT", LEAD._id, { body: { name: "Team lead", permissions: ["project.read", "member.manage"] } })).status).toBe(200);
    expect(roleUpdate).toHaveBeenCalledWith(expect.anything(), { $set: expect.objectContaining({ name: "Team lead" }) }, expect.anything());
  });

  it("is refused the delete of a role a group mapping gives, even to a narrower one", async () => {
    vi.spyOn(Project, "countDocuments").mockResolvedValue(1 as never);

    const res = await call(DELETE, "DELETE", QA._id, { query: "?moveTo=Viewer" });

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/role a group mapping gives/);
    expect(roleDelete).not.toHaveBeenCalled();
  });

  it("may delete a role whose holders move to one holding less", async () => {
    grantUse = 3;

    const res = await call(DELETE, "DELETE", QA._id, { query: "?moveTo=Viewer" });

    expect(res.status).toBe(200);
    expect(grantMoves).toHaveBeenCalledWith(expect.objectContaining({ relation: QA._id }), { $set: { relation: "viewer" } });
  });
});
