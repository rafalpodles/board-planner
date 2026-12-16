import { describe, it, expect, vi, beforeEach } from "vitest";
import { DEFAULT_ORGANISATION_ID } from "@/lib/organisation-field";

const getAuthUser = vi.fn();
const grantFind = vi.fn();
const grantFindLean = vi.fn();
const grantFindOne = vi.fn();
const grantFindOneLean = vi.fn();
const grantUpsert = vi.fn();
const grantUpsertLean = vi.fn();
const grantDelete = vi.fn();
const grantDeleteLean = vi.fn();
const grantUpdateOne = vi.fn(async (..._a: unknown[]) => ({}));
const logProjectAudit = vi.fn();
const managerCount = vi.fn();
const userFind = vi.fn();
const userFindLean = vi.fn();
const userFindOne = vi.fn();
const userFindOneSelect = vi.fn();
const check = vi.fn();
const recipientsWithAccess = vi.fn(async (_db?: unknown, _ids?: unknown, _project?: unknown): Promise<string[]> => []);
const notificationDeleteMany = vi.fn(async (_filter?: unknown) => ({ deletedCount: 0 }));
const createNotifications = vi.fn(async (_db: unknown, _params: unknown) => {});
const projectFindOneLean = vi.fn();

const roleFindLean = vi.fn(async (): Promise<unknown[]> => []);
const roleFindOneLean = vi.fn(async (): Promise<unknown> => null);
vi.mock("@/models/role", () => ({
  Role: {
    find: () => ({ select: () => ({ lean: roleFindLean, sort: () => ({ lean: roleFindLean }) }) }),
    findById: () => ({ select: () => ({ lean: roleFindOneLean }) }),
    findOne: () => ({ select: () => ({ lean: roleFindOneLean }) }),
  },
}));
const refuseRoleChange = vi.fn(async (..._a: unknown[]): Promise<unknown> => null);
vi.mock("@/lib/role-grant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/role-grant")>()),
  refuseRoleChange: (...a: unknown[]) => refuseRoleChange(...a),
}));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  getAuthUser,
  RateLimitError: class RateLimitError extends Error {},
}));
vi.mock("@/lib/grants", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/grants")>();
  return { ...actual, check, accessibleProjectIds: vi.fn(), recipientsWithAccess, managerCount };
});
vi.mock("@/models/grant", () => ({
  Grant: {
    find: (...a: unknown[]) => (grantFind(...a), { select: () => ({ lean: grantFindLean }) }),
    findOne: (filter: unknown, ...a: unknown[]) => (grantFindOne(filter, ...a), { select: () => ({ lean: () => grantFindOneLean(filter) }) }),
    findOneAndUpdate: (...a: unknown[]) => (
      grantUpsert(...a), { select: () => ({ lean: grantUpsertLean }) }
    ),
    findOneAndDelete: (...a: unknown[]) => (
      grantDelete(...a), { select: () => ({ lean: grantDeleteLean }) }
    ),
    updateOne: (...a: unknown[]) => grantUpdateOne(...a),
  },
}));
const userExists = vi.fn(async (_filter?: unknown) => ({ _id: "active" }) as unknown);
vi.mock("@/models/user", () => ({
  User: {
    exists: (filter: unknown) => userExists(filter),
    find: (...a: unknown[]) => (userFind(...a), { select: () => ({ sort: () => ({ lean: userFindLean }) }) }),
    findOne: (...a: unknown[]) => (userFindOne(...a), { select: userFindOneSelect }),
  },
}));
vi.mock("@/models/project", () => ({
  Project: { findOne: () => ({ select: () => ({ lean: projectFindOneLean }) }) },
}));
vi.mock("@/lib/in-app-notifications", () => ({
  createNotifications: (db: unknown, params: unknown) => createNotifications(db, params),
}));
vi.mock("@/models/task", () => ({ Task: {} }));
vi.mock("@/lib/projectAudit", () => ({ logProjectAudit }));
vi.mock("@/models/notification", () => ({
  Notification: { deleteMany: (filter: unknown) => notificationDeleteMany(filter) },
}));

const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const { GET, PUT, DELETE } = await import("./route");

const PROJECT = "69a52e3b399b27d3cbb2c5a5";
const params = Promise.resolve({ projectId: PROJECT });

// Real object ids: PUT rejects anything else before it queries (BP-304)
const U1 = "507f1f77bcf86cd799439011";
const U2 = "507f1f77bcf86cd799439012";
const GHOST = "507f1f77bcf86cd799439013";
const W1 = "507f1f77bcf86cd799439014";

function put(body: unknown) {
  return new Request(`http://x/api/projects/${PROJECT}/members`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

// The target's own grant, read before the write and again after a write that found it changed
function targetReads(subject: string, ...relations: (string | null)[]) {
  const queue = [...relations];
  grantFindOneLean.mockImplementation(async (filter?: { subject?: string }) => {
    if (filter?.subject !== subject) return null;
    const relation = queue.length > 1 ? queue.shift() : queue[0];
    return relation === null ? null : { relation };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  getAuthUser.mockResolvedValue({ _id: "o1", role: "member", username: "olga", fullName: "Olga Owner" });
  projectFindOneLean.mockResolvedValue({ name: "Orbit", key: "ORB" });
  check.mockResolvedValue(true);
  grantFindLean.mockResolvedValue([]);
  grantFindOneLean.mockResolvedValue(null);
  userFindLean.mockResolvedValue([]);
  userFindOneSelect.mockResolvedValue({ _id: "u1", role: "member", kind: "human", username: "uma" });
  managerCount.mockResolvedValue(2);
  recipientsWithAccess.mockResolvedValue([]);
  grantUpsertLean.mockResolvedValue(null);
  grantDeleteLean.mockResolvedValue({ relation: "member" });
});

describe("GET members", () => {
  it("labels each user with their relation on this project", async () => {
    userFindLean.mockResolvedValue([
      { _id: "u1", username: "ann", fullName: "Ann", role: "member" },
      { _id: "u2", username: "bo", fullName: "Bo", role: "member" },
    ]);
    grantFindLean.mockResolvedValue([{ subject: "u1", relation: "owner" }]);

    const body = await (await GET(new Request("http://x"), { params })).json();

    expect(body).toEqual([
      { _id: "u1", username: "ann", fullName: "Ann", relation: "owner", source: "manual", instanceAdmin: false, deactivated: false },
      { _id: "u2", username: "bo", fullName: "Bo", relation: null, instanceAdmin: false, deactivated: false },
    ]);
  });

  it("scopes the grant query to this project", async () => {
    await GET(new Request("http://x"), { params });
    expect(grantFind).toHaveBeenCalledWith({ objectType: "project", object: PROJECT, organisation: DEFAULT_ORGANISATION_ID });
  });

  it("never offers worker machine identities as grantable members", async () => {
    await GET(new Request("http://x"), { params });
    expect(userFind).toHaveBeenCalledWith({
      kind: { $ne: "machine" },
      $or: [{ role: "admin" }, { _id: { $in: [] } }],
      organisation: DEFAULT_ORGANISATION_ID,
    });
  });

  it("marks admins, who hold no grants", async () => {
    userFindLean.mockResolvedValue([{ _id: "a1", username: "root", fullName: "Root", role: "admin" }]);
    const body = await (await GET(new Request("http://x"), { params })).json();
    expect(body[0]).toMatchObject({ relation: null, instanceAdmin: true });
  });

  it("queries only granted users (plus admins), not every human account", async () => {
    grantFindLean.mockResolvedValue([{ subject: "u1", relation: "member" }]);
    await GET(new Request("http://x"), { params });
    expect(userFind).toHaveBeenCalledWith({
      kind: { $ne: "machine" },
      $or: [{ role: "admin" }, { _id: { $in: ["u1"] } }],
      organisation: DEFAULT_ORGANISATION_ID,
    });
  });
});

describe("PUT members", () => {
  it("upserts one grant for the named user", async () => {
    const res = await PUT(put({ userId: U1, relation: "owner" }), { params });
    expect(res.status).toBe(200);
    expect(grantUpsert).toHaveBeenCalledWith(
      { subject: U1, objectType: "project", object: PROJECT, relation: { $exists: false }, organisation: DEFAULT_ORGANISATION_ID },
      { $set: { relation: "owner", source: "manual" }, $setOnInsert: { createdBy: "o1" } },
      { upsert: true, returnDocument: "before" }
    );
  });

  // BP-832. Hidden from the pickers is not enough: a client can still send the id
  it("gives a deactivated account no grant", async () => {
    userFindOneSelect.mockResolvedValue({ _id: "u1", role: "member", kind: "human", username: "uma", deactivatedAt: new Date() });

    const res = await PUT(put({ userId: U1, relation: "member" }), { params });

    expect(res.status).toBe(400);
    expect(grantUpsert).not.toHaveBeenCalled();
  });

  it("rejects a relation that is not owner or member", async () => {
    const res = await PUT(put({ userId: U1, relation: "root" }), { params });
    expect(res.status).toBe(400);
    expect(grantUpsert).not.toHaveBeenCalled();
  });

  it("refuses anyone who is not an owner of this project", async () => {
    check.mockResolvedValue(false);
    const res = await PUT(put({ userId: U1, relation: "owner" }), { params });
    expect(res.status).toBe(403);
    expect(grantUpsert).not.toHaveBeenCalled();
  });

  it("404s when the target user does not exist", async () => {
    userFindOneSelect.mockResolvedValue(null);
    const res = await PUT(put({ userId: GHOST, relation: "member" }), { params });
    expect(res.status).toBe(404);
    expect(grantUpsert).not.toHaveBeenCalled();
  });

  it("404s when the target is a machine identity", async () => {
    userFindOneSelect.mockResolvedValue({ _id: W1, role: "member", kind: "machine" });
    const res = await PUT(put({ userId: W1, relation: "member" }), { params });
    expect(res.status).toBe(404);
    expect(grantUpsert).not.toHaveBeenCalled();
  });

  it("allows granting member to someone who was never an owner, even with only one owner on the board", async () => {
    grantFindOneLean.mockResolvedValue(null);
    managerCount.mockResolvedValue(1);
    const res = await PUT(put({ userId: U2, relation: "member" }), { params });
    expect(res.status).toBe(200);
    expect(grantUpsert).toHaveBeenCalledWith(
      { subject: U2, objectType: "project", object: PROJECT, relation: { $exists: false }, organisation: DEFAULT_ORGANISATION_ID },
      { $set: { relation: "member", source: "manual" }, $setOnInsert: { createdBy: "o1" } },
      { upsert: true, returnDocument: "before" }
    );
  });

  it("refuses to demote the last owner", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "owner" });
    managerCount.mockResolvedValue(1);
    const res = await PUT(put({ userId: U1, relation: "member" }), { params });
    expect(res.status).toBe(409);
    expect(grantFindOne).toHaveBeenCalledWith({ subject: U1, objectType: "project", object: PROJECT, organisation: DEFAULT_ORGANISATION_ID });
    expect(grantUpsert).not.toHaveBeenCalled();
  });

  // BP-1181. A role of the organisation's own that manages members counts as an owner did
  it("refuses to take the last manager's custom role that manages members, and allows one that does not", async () => {
    const LEAD = "64b0000000000000000000aa";
    const QA = "64b0000000000000000000bb";
    roleFindLean.mockResolvedValue([
      { _id: LEAD, permissions: ["project.read", "member.manage"] },
      { _id: QA, permissions: ["project.read", "task.edit"] },
    ]);
    managerCount.mockResolvedValue(1);

    targetReads(U2, LEAD);
    expect((await PUT(put({ userId: U2, relation: "member" }), { params })).status).toBe(409);
    expect(grantUpsert).not.toHaveBeenCalled();

    targetReads(U2, QA);
    grantUpsertLean.mockResolvedValue({ relation: QA });
    expect((await PUT(put({ userId: U2, relation: "member" }), { params })).status).toBe(200);
  });

  it("lets one owner demote another, leaving the board with one owner", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "owner" });
    grantUpsertLean.mockResolvedValue({ relation: "owner" });
    managerCount.mockResolvedValue(2);
    const res = await PUT(put({ userId: U2, relation: "member" }), { params });
    expect(res.status).toBe(200);
    expect(grantUpsert).toHaveBeenCalledWith(
      { subject: U2, objectType: "project", object: PROJECT, relation: "owner", organisation: DEFAULT_ORGANISATION_ID },
      { $set: { relation: "member", source: "manual" }, $setOnInsert: { createdBy: "o1" } },
      { upsert: false, returnDocument: "before" }
    );
  });

  // BP-1181. The checks judged the relation read first; a write over another one would be unjudged
  it("writes nothing over a role that changed after it was read, and says so", async () => {
    targetReads(U2, "member", "owner");
    grantUpsertLean.mockResolvedValue(null);

    const res = await PUT(put({ userId: U2, relation: "viewer" }), { params });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/changed while you were saving/);
    expect(grantUpsert.mock.calls[0][0]).toMatchObject({ relation: "member" });
    expect(grantUpsert.mock.calls[0][2]).toMatchObject({ upsert: false });
    expect(logProjectAudit).not.toHaveBeenCalled();
  });

  it("refuses a grant made meanwhile to somebody who had none, unless it already says the same", async () => {
    grantUpsertLean.mockRejectedValue(Object.assign(new Error("dup"), { code: 11000 }));
    targetReads(U2, null, "owner");

    expect((await PUT(put({ userId: U2, relation: "member" }), { params })).status).toBe(409);

    targetReads(U2, null, "member");
    expect((await PUT(put({ userId: U2, relation: "member" }), { params })).status).toBe(200);
  });

  // BP-841. Another owner stepped down, was removed or deactivated by a request that counted this one
  it("puts an owner back when its demotion left the board with no active owner", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "owner" });
    grantUpsertLean.mockResolvedValue({ relation: "owner" });
    managerCount.mockResolvedValueOnce(2).mockResolvedValueOnce(0);

    const res = await PUT(put({ userId: U2, relation: "member" }), { params });

    expect(res.status).toBe(409);
    // An upsert: a concurrent removal may have taken the row this puts back
    expect(grantUpdateOne).toHaveBeenCalledWith(
      { subject: U2, objectType: "project", object: PROJECT, organisation: DEFAULT_ORGANISATION_ID },
      { $set: { relation: "owner", source: "manual" }, $setOnInsert: { createdBy: "o1" } },
      { upsert: true }
    );
    expect(logProjectAudit).not.toHaveBeenCalled();
    expect(createNotifications).not.toHaveBeenCalled();
  });

  it("puts a group-made owner back as a group-made one", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "owner" });
    grantUpsertLean.mockResolvedValue({ relation: "owner", source: "idp" });
    managerCount.mockResolvedValueOnce(2).mockResolvedValueOnce(0);

    await PUT(put({ userId: U2, relation: "member" }), { params });

    expect(grantUpdateOne).toHaveBeenCalledWith(expect.anything(), { $set: { relation: "owner", source: "idp" }, $setOnInsert: { createdBy: "o1" } }, { upsert: true });
  });

  it("records an owner re-created after somebody else removed them meanwhile", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "owner" });
    grantUpsertLean.mockResolvedValue({ relation: "owner" });
    managerCount.mockResolvedValueOnce(2).mockResolvedValueOnce(0);
    grantUpdateOne.mockResolvedValueOnce({ upsertedCount: 1 } as never);
    userFindOneSelect.mockResolvedValue({ _id: U2, role: "member", kind: "human", username: "uma" });

    expect((await PUT(put({ userId: U2, relation: "member" }), { params })).status).toBe(409);
    expect(logProjectAudit).toHaveBeenCalledWith(scopedToDefaultOrganisation(), PROJECT, "o1", "member_added", "uma: no access → owner");
  });

  it("keeps an owner's demotion while another active owner remains after the write", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "owner" });
    grantUpsertLean.mockResolvedValue({ relation: "owner" });
    managerCount.mockResolvedValue(1);
    managerCount.mockResolvedValueOnce(2);

    expect((await PUT(put({ userId: U2, relation: "member" }), { params })).status).toBe(200);
    expect(grantUpdateOne).not.toHaveBeenCalled();
  });

  it("survives a concurrent double submit", async () => {
    grantUpsertLean.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: 11000 }));
    targetReads(U1, null, "owner");
    const res = await PUT(put({ userId: U1, relation: "owner" }), { params });
    expect(res.status).toBe(200);
  });

  // BP-304: {"$ne": null} resolved to an arbitrary user, which both sidestepped the
  // machine-account exclusion and wrote over whichever grant row Mongo returned first —
  // on a board with two owners the last-owner guard never fires.
  it("refuses a Mongo operator in place of a userId", async () => {
    const res = await PUT(put({ userId: { $ne: null }, relation: "member" }), { params });
    expect(res.status).toBe(400);
    expect(userFindOne).not.toHaveBeenCalled();
    expect(grantUpsert).not.toHaveBeenCalled();
  });

  it("refuses a string that is not an object id", async () => {
    const res = await PUT(put({ userId: "not-an-object-id", relation: "member" }), { params });
    expect(res.status).toBe(400);
    expect(grantUpsert).not.toHaveBeenCalled();
  });
});

describe("members and the escalation guard (BP-1181)", () => {
  it("hands the role held and the role asked for to the guard, and answers its refusal without writing", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "member" });
    refuseRoleChange.mockResolvedValueOnce(new Response(JSON.stringify({ error: "no" }), { status: 403 }));

    const res = await PUT(put({ userId: U2, relation: "owner" }), { params });

    expect(res.status).toBe(403);
    expect(refuseRoleChange).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ _id: "o1" }), PROJECT, "member", "owner");
    expect(grantUpsert).not.toHaveBeenCalled();
  });

  it("asks the guard before removing somebody, with the role they hold", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "viewer" });
    refuseRoleChange.mockResolvedValueOnce(new Response(JSON.stringify({ error: "no" }), { status: 403 }));

    const res = await DELETE(new Request(`http://x/api/projects/${PROJECT}/members?userId=${U2}`, { method: "DELETE" }), { params });

    expect(res.status).toBe(403);
    expect(refuseRoleChange).toHaveBeenCalledWith(expect.anything(), expect.anything(), PROJECT, "viewer", null);
    expect(grantDelete).not.toHaveBeenCalled();
  });

  it("refuses a role this organisation does not have", async () => {
    const res = await PUT(put({ userId: U2, relation: "Auditor" }), { params });

    expect(res.status).toBe(400);
    expect(grantUpsert).not.toHaveBeenCalled();
  });
});

describe("DELETE members", () => {
  // BP-841
  it("puts an owner's grant back when its removal left the board with no active owner", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "owner" });
    grantDeleteLean.mockResolvedValue({ relation: "owner", createdBy: "o0" });
    managerCount.mockResolvedValueOnce(2).mockResolvedValueOnce(0);
    const url = `http://x/api/projects/${PROJECT}/members?userId=${U2}`;

    const res = await DELETE(new Request(url, { method: "DELETE" }), { params });

    expect(res.status).toBe(409);
    expect(grantUpdateOne).toHaveBeenCalledWith(
      { subject: U2, objectType: "project", object: PROJECT, organisation: DEFAULT_ORGANISATION_ID },
      { $setOnInsert: { relation: "owner", createdBy: "o0", source: "manual" } },
      { upsert: true }
    );
    expect(logProjectAudit).not.toHaveBeenCalled();
  });

  it("puts a group-made owner's grant back as a group-made one", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "owner" });
    grantDeleteLean.mockResolvedValue({ relation: "owner", createdBy: "o0", source: "idp" });
    managerCount.mockResolvedValueOnce(2).mockResolvedValueOnce(0);

    await DELETE(new Request(`http://x/api/projects/${PROJECT}/members?userId=${U2}`, { method: "DELETE" }), { params });

    expect(grantUpdateOne).toHaveBeenCalledWith(expect.anything(), { $setOnInsert: { relation: "owner", createdBy: "o0", source: "idp" } }, { upsert: true });
  });

  it("makes them owner again when a concurrent write re-added them as a member meanwhile", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "owner" });
    grantDeleteLean.mockResolvedValue({ relation: "owner", createdBy: "o0" });
    grantUpsertLean.mockResolvedValue({ relation: "member" });
    managerCount.mockResolvedValueOnce(2).mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    const url = `http://x/api/projects/${PROJECT}/members?userId=${U2}`;

    expect((await DELETE(new Request(url, { method: "DELETE" }), { params })).status).toBe(409);
    expect(grantUpsert).toHaveBeenLastCalledWith(
      { subject: U2, objectType: "project", object: PROJECT, organisation: DEFAULT_ORGANISATION_ID },
      { $set: { relation: "owner" } }
    );
    // Another request's member grant made owner again: an owner's access granted, so recorded
    await vi.waitFor(() => expect(logProjectAudit).toHaveBeenCalled());
    expect(logProjectAudit).toHaveBeenCalledWith(scopedToDefaultOrganisation(), PROJECT, "o1", "member_role_changed", "uma: member → owner");
  });

  it("keeps an owner's removal while another active owner remains after it", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "owner" });
    grantDeleteLean.mockResolvedValue({ relation: "owner", createdBy: "o0" });
    managerCount.mockResolvedValue(1);
    managerCount.mockResolvedValueOnce(2);
    const url = `http://x/api/projects/${PROJECT}/members?userId=${U2}`;

    expect((await DELETE(new Request(url, { method: "DELETE" }), { params })).status).toBe(200);
    expect(grantUpdateOne).not.toHaveBeenCalled();
  });

  it("removes the grant for the named user", async () => {
    const url = `http://x/api/projects/${PROJECT}/members?userId=${U2}`;
    const res = await DELETE(new Request(url, { method: "DELETE" }), { params });
    expect(res.status).toBe(200);
    expect(grantDelete).toHaveBeenCalledWith({
      subject: U2,
      objectType: "project",
      object: PROJECT,
      relation: { $exists: false },
      organisation: DEFAULT_ORGANISATION_ID,
    });
  });

  it("removes only the role it judged, and says so when that changed meanwhile (BP-1181)", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "member" });
    grantDeleteLean.mockResolvedValue(null);
    const url = `http://x/api/projects/${PROJECT}/members?userId=${U2}`;

    const res = await DELETE(new Request(url, { method: "DELETE" }), { params });

    expect(res.status).toBe(409);
    expect(grantDelete.mock.calls[0][0]).toMatchObject({ relation: "member" });
  });

  // BP-546's shape, one route over and found by the review of that fix: the last-owner check
  // compared the raw query value while the stored subject is lower-case hex, so the same id
  // shouted skipped the 409 — and `Grant.findOneAndDelete` cast it back and removed the row, leaving a
  // board with no owner at all.
  it("refuses to remove the last owner however the id is spelled", async () => {
    managerCount.mockResolvedValue(1);
    grantFindOneLean.mockResolvedValue({ relation: "owner" });
    const url = `http://x/api/projects/${PROJECT}/members?userId=${U2.toUpperCase()}`;
    const res = await DELETE(new Request(url, { method: "DELETE" }), { params });
    expect(res.status).toBe(409);
    expect(grantDelete).not.toHaveBeenCalled();
  });

  it("refuses to remove the last owner", async () => {
    managerCount.mockResolvedValue(1);
    grantFindOneLean.mockResolvedValue({ relation: "owner" });
    const url = `http://x/api/projects/${PROJECT}/members?userId=${U2}`;
    const res = await DELETE(new Request(url, { method: "DELETE" }), { params });
    expect(res.status).toBe(409);
    expect(grantDelete).not.toHaveBeenCalled();
  });

  // BP-832. A deactivated owner is not one of those keeping the board run, and removal is the only
  // way to clear them off it, since giving them a grant is refused
  it("removes a deactivated co-owner beside the one active owner", async () => {
    managerCount.mockResolvedValue(1);
    grantFindOneLean.mockResolvedValue({ relation: "owner" });
    userExists.mockResolvedValueOnce(null);
    const url = `http://x/api/projects/${PROJECT}/members?userId=${U2}`;

    const res = await DELETE(new Request(url, { method: "DELETE" }), { params });

    expect(res.status).toBe(200);
    expect(userExists).toHaveBeenCalledWith({ _id: U2.toLowerCase(), deactivatedAt: null, organisation: DEFAULT_ORGANISATION_ID });
    expect(grantDelete).toHaveBeenCalled();
  });

  // BP-328. The watcher rows stay, so a re-add restores the feed; what does not stay is the
  // backlog already addressed to them, which the read filter would otherwise have to keep
  // refusing forever.
  it("clears the pending notifications this board had queued for them", async () => {
    const url = `http://x/api/projects/${PROJECT}/members?userId=${U2}`;
    await DELETE(new Request(url, { method: "DELETE" }), { params });

    expect(notificationDeleteMany).toHaveBeenCalledWith({
      recipient: U2,
      project: PROJECT,
      organisation: DEFAULT_ORGANISATION_ID,
    });
  });

  // Found by an independent security review of this branch. Access is not the same thing as a
  // grant row — an instance admin reaches every board without one — so deleting the grant of
  // somebody whose access comes from `role: "admin"` removes nothing while still emptying their
  // feed. That made the route a repeatable way for a board owner to silence instance oversight.
  it("leaves the backlog of somebody who still reaches the board without a grant", async () => {
    recipientsWithAccess.mockResolvedValue([U2]);
    const url = `http://x/api/projects/${PROJECT}/members?userId=${U2}`;

    const res = await DELETE(new Request(url, { method: "DELETE" }), { params });

    expect(res.status).toBe(200);
    expect(notificationDeleteMany).not.toHaveBeenCalled();
  });

  it("asks whether they still reach the board before clearing anything", async () => {
    const url = `http://x/api/projects/${PROJECT}/members?userId=${U2}`;
    await DELETE(new Request(url, { method: "DELETE" }), { params });

    expect(recipientsWithAccess).toHaveBeenCalledWith(scopedToDefaultOrganisation(), [U2], PROJECT);
  });

  it("refuses a userId that is not an object id, rather than throwing a 500", async () => {
    const url = `http://x/api/projects/${PROJECT}/members?userId=not-an-object-id`;

    const res = await DELETE(new Request(url, { method: "DELETE" }), { params });

    expect(res.status).toBe(400);
    expect(grantDelete).not.toHaveBeenCalled();
    expect(notificationDeleteMany).not.toHaveBeenCalled();
  });

  // The grant is already gone by the time this runs, so a failure here must not become a failed
  // response — the caller would be told the removal did not happen when it did.
  it("still reports the removal when it cannot tell whether they keep access", async () => {
    recipientsWithAccess.mockRejectedValue(new Error("no database"));
    const url = `http://x/api/projects/${PROJECT}/members?userId=${U2}`;

    const res = await DELETE(new Request(url, { method: "DELETE" }), { params });

    expect(res.status).toBe(200);
    expect(notificationDeleteMany).not.toHaveBeenCalled();
  });

  it("clears nothing when the removal itself was refused", async () => {
    managerCount.mockResolvedValue(1);
    grantFindOneLean.mockResolvedValue({ relation: "owner" });
    const url = `http://x/api/projects/${PROJECT}/members?userId=${U2}`;
    await DELETE(new Request(url, { method: "DELETE" }), { params });

    expect(notificationDeleteMany).not.toHaveBeenCalled();
  });
});

// BP-753: being given a board, or a different role on one, used to arrive in silence
describe("who made a grant (BP-861)", () => {
  const audited = async () => {
    await vi.waitFor(() => expect(logProjectAudit).toHaveBeenCalled());
    return logProjectAudit.mock.calls[0];
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it("says in the member list which grants a group made, and reads a grant older than the field as made by hand", async () => {
    userFindLean.mockResolvedValue([
      { _id: "u1", username: "ann", fullName: "Ann", role: "member" },
      { _id: "u2", username: "bo", fullName: "Bo", role: "member" },
      { _id: "u3", username: "cy", fullName: "Cy", role: "member" },
    ]);
    grantFindLean.mockResolvedValue([
      { subject: "u1", relation: "member", source: "idp" },
      { subject: "u2", relation: "member" },
      { subject: "u3", relation: "owner", source: "manual" },
    ]);

    const body = await (await GET(new Request("http://x"), { params })).json();

    expect(body.map((m: { source: string }) => m.source)).toEqual(["idp", "manual", "manual"]);
  });

  it("makes a grant by hand whatever made it before, so the next sign-in does not undo it", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "member", source: "idp" });
    grantUpsertLean.mockResolvedValue({ relation: "member", source: "idp" });

    await PUT(put({ userId: U1, relation: "owner" }), { params });

    expect(grantUpsert.mock.calls[0][1]).toEqual({ $set: { relation: "owner", source: "manual" }, $setOnInsert: { createdBy: "o1" } });
  });

  it("audits taking a group's grant over by hand, with the role it changed to", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "member", source: "idp" });
    grantUpsertLean.mockResolvedValue({ relation: "member", source: "idp" });

    await PUT(put({ userId: U1, relation: "owner" }), { params });

    expect((await audited())[4]).toBe("uma: member → owner (set by hand; the identity provider's group had set it)");
  });

  it("audits taking it over even when the role stays the same, and tells the person nothing since nothing changed for them", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "member", source: "idp" });
    grantUpsertLean.mockResolvedValue({ relation: "member", source: "idp" });

    await PUT(put({ userId: U1, relation: "member" }), { params });
    await settle();

    expect(logProjectAudit).toHaveBeenCalledTimes(1);
    expect(logProjectAudit.mock.calls[0][4]).toContain("member → member (set by hand");
    expect(createNotifications).not.toHaveBeenCalled();
  });

  it("audits nothing, and notifies nobody, when a grant made by hand is set to the role it holds", async () => {
    grantUpsertLean.mockResolvedValue({ relation: "member", source: "manual" });

    await PUT(put({ userId: U1, relation: "member" }), { params });
    await settle();

    expect(logProjectAudit).not.toHaveBeenCalled();
    expect(createNotifications).not.toHaveBeenCalled();
  });
});

describe("PUT members tells the person", () => {
  const announced = async () => {
    await vi.waitFor(() => expect(createNotifications).toHaveBeenCalled());
    return createNotifications.mock.calls[0][1] as Record<string, unknown>;
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it("that they were added, by whom and as what, with a link to the board", async () => {
    grantUpsertLean.mockResolvedValue(null);

    const res = await PUT(put({ userId: U1, relation: "member" }), { params });

    expect(res.status).toBe(200);
    expect(await announced()).toEqual({
      type: "board_access",
      projectId: PROJECT,
      actorId: "o1",
      recipientIds: [U1],
      title: "Olga Owner added you to Orbit as a member",
      email: {
        kicker: "Added to a board",
        taskKey: "ORB",
        taskTitle: "Orbit",
        taskMeta: "You are a member of this board",
        projectRef: "ORB",
      },
    });
  });

  it("that their role changed, judged by what the write replaced", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "member" });
    grantUpsertLean.mockResolvedValue({ relation: "member" });

    await PUT(put({ userId: U1, relation: "owner" }), { params });

    expect(await announced()).toMatchObject({
      type: "board_access",
      title: "Olga Owner made you an owner of Orbit",
    });
  });

  it("nothing when somebody else's write already gave them the role it asked for", async () => {
    targetReads(U1, null, "member");
    grantUpsertLean.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: 11000 }));

    const res = await PUT(put({ userId: U1, relation: "member" }), { params });
    await settle();

    expect(res.status).toBe(200);
    expect(grantUpsert).toHaveBeenCalled();
    expect(createNotifications).not.toHaveBeenCalled();
  });

  it("nothing when a concurrent grant of the same pair won the insert", async () => {
    grantUpsertLean.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: 11000 }));
    targetReads(U1, null, "owner");

    const res = await PUT(put({ userId: U1, relation: "owner" }), { params });
    await settle();

    expect(res.status).toBe(200);
    expect(createNotifications).not.toHaveBeenCalled();
  });

  it("nothing when the change was refused", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "owner" });
    managerCount.mockResolvedValue(1);

    const res = await PUT(put({ userId: U1, relation: "member" }), { params });
    await settle();

    expect(res.status).toBe(409);
    expect(createNotifications).not.toHaveBeenCalled();
  });

  it("the same person however the id is cased", async () => {
    const res = await PUT(put({ userId: U1.toUpperCase(), relation: "member" }), { params });

    expect(res.status).toBe(200);
    expect(grantUpsert.mock.calls[0][0]).toMatchObject({ subject: U1 });
    expect((await announced()).recipientIds).toEqual([U1]);
  });

  it("by username when the actor has no full name", async () => {
    getAuthUser.mockResolvedValue({ _id: "o1", role: "member", username: "olga", fullName: "" });

    await PUT(put({ userId: U1, relation: "member" }), { params });

    expect((await announced()).title).toBe("olga added you to Orbit as a member");
  });

  it("without naming a board it cannot read, and without a link", async () => {
    projectFindOneLean.mockResolvedValue(null);

    await PUT(put({ userId: U1, relation: "member" }), { params });

    const sent = await announced();
    expect(sent.title).toBe("Olga Owner added you to a board as a member");
    expect(sent.email).toBeUndefined();
  });

  it("still answers 200, notifying nobody and rejecting nothing, when the board read fails", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    projectFindOneLean.mockRejectedValue(new Error("mongo is having a bad afternoon"));
    try {
      const res = await PUT(put({ userId: U1, relation: "member" }), { params });
      await vi.waitFor(() =>
        expect(logged).toHaveBeenCalledWith(
          "Failed to announce a board access change:",
          expect.any(Error)
        )
      );
      await settle();

      expect(res.status).toBe(200);
      expect(createNotifications).not.toHaveBeenCalled();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      logged.mockRestore();
    }
  });
});

/**
 * BP-741. Adding somebody, promoting them and demoting them back reached neither the project's
 * audit log nor the instance's. Each entry says whom it concerned and from what to what; the row's
 * user is who did it. Both are read off the write's own before-image, so a repeat or a race that
 * changed nothing records nothing.
 */
describe("the audit trail of board access", () => {
  const url = `http://x/api/projects/${PROJECT}/members?userId=${U2}`;

  it("records a grant to somebody who had none", async () => {
    await PUT(put({ userId: U2, relation: "member" }), { params });

    await vi.waitFor(() => expect(logProjectAudit).toHaveBeenCalled());
    expect(logProjectAudit).toHaveBeenCalledWith(scopedToDefaultOrganisation(), PROJECT, "o1", "member_added", "uma: no access → member");
  });

  it("records a promotion with where it came from", async () => {
    grantFindOneLean.mockResolvedValue({ relation: "member" });
    grantUpsertLean.mockResolvedValue({ relation: "member" });

    await PUT(put({ userId: U2, relation: "owner" }), { params });

    await vi.waitFor(() => expect(logProjectAudit).toHaveBeenCalled());
    expect(logProjectAudit).toHaveBeenCalledWith(
      scopedToDefaultOrganisation(),
      PROJECT,
      "o1",
      "member_role_changed",
      "uma: member → owner"
    );
  });

  it("records nothing when the grant already held that relation", async () => {
    grantUpsertLean.mockResolvedValue({ relation: "owner" });

    const res = await PUT(put({ userId: U2, relation: "owner" }), { params });

    expect(res.status).toBe(200);
    expect(logProjectAudit).not.toHaveBeenCalled();
  });

  it("records nothing for the losing side of a concurrent double submit", async () => {
    grantUpsertLean.mockRejectedValue(Object.assign(new Error("dup"), { code: 11000 }));
    targetReads(U2, null, "member");

    const res = await PUT(put({ userId: U2, relation: "member" }), { params });

    expect(res.status).toBe(200);
    expect(logProjectAudit).not.toHaveBeenCalled();
  });

  it("records a removal with the relation it took away", async () => {
    grantDeleteLean.mockResolvedValue({ relation: "owner" });

    await DELETE(new Request(url, { method: "DELETE" }), { params });

    await vi.waitFor(() => expect(logProjectAudit).toHaveBeenCalled());
    expect(logProjectAudit).toHaveBeenCalledWith(
      scopedToDefaultOrganisation(),
      PROJECT,
      "o1",
      "member_removed",
      "uma: owner → no access"
    );
  });

  it("records nothing when there was no grant to remove", async () => {
    grantDeleteLean.mockResolvedValue(null);

    const res = await DELETE(new Request(url, { method: "DELETE" }), { params });

    expect(res.status).toBe(200);
    expect(logProjectAudit).not.toHaveBeenCalled();
  });

  // Read before the delete: after it, a failure would answer 500 for a removal that happened, and
  // the retry would find no grant left to record
  it("removes nothing when the name cannot be read", async () => {
    userFindOneSelect.mockRejectedValue(new Error("the read gave up"));

    await DELETE(new Request(url, { method: "DELETE" }), { params }).catch(() => undefined);

    expect(grantDelete).not.toHaveBeenCalled();
    expect(logProjectAudit).not.toHaveBeenCalled();
  });

  it("still names a removal whose account has since been deleted", async () => {
    userFindOneSelect.mockResolvedValue(null);

    await DELETE(new Request(url, { method: "DELETE" }), { params });

    expect(logProjectAudit.mock.calls[0][4]).toBe("a deleted user: member → no access");
  });
});

// A grant outlives the token that made it, so one read off a worker's disk may only take access away (BP-1186)
describe("a machine credential", () => {
  beforeEach(() => {
    getAuthUser.mockResolvedValue({ _id: "o1", role: "member", username: "olga", fullName: "Olga Owner", viaMachineCredential: true });
  });

  it.each([
    ["adds somebody with no grant", null, "viewer"],
    ["raises a member to owner", "member", "owner"],
    ["moves a commenter to a role with a permission they lack", "commenter", "member"],
  ])("is refused when it %s, and writes nothing", async (_case, held, asked) => {
    targetReads(U1, held);

    const res = await PUT(put({ userId: U1, relation: asked }), { params });

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/may only lower a member's role or remove them/);
    expect(grantUpsert).not.toHaveBeenCalled();
    expect(refuseRoleChange).not.toHaveBeenCalled();
  });

  it.each([
    ["lowers an owner to member", "owner", "member"],
    ["lowers a member to viewer", "member", "viewer"],
    ["sends the role already held", "member", "member"],
  ])("may still change a grant when it %s", async (_case, held, asked) => {
    targetReads(U1, held);
    grantUpsertLean.mockResolvedValue({ relation: held });

    const res = await PUT(put({ userId: U1, relation: asked }), { params });

    expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
    expect(grantUpsert).toHaveBeenCalledTimes(1);
  });

  // Made "manual", a group-made grant would stop following the mapping and outlast the person leaving the group
  it.each([
    ["a group-made grant lowered", "owner", "idp", "member"],
    ["a group-made grant sent its own role", "owner", "idp", "owner"],
    ["a grant a person made", "owner", "manual", "member"],
  ])("keeps where %s came from", async (_case, held, source, asked) => {
    grantFindOneLean.mockImplementation(async (filter?: { subject?: string }) => (filter?.subject === U1 ? { relation: held, source } : null));
    grantUpsertLean.mockResolvedValue({ relation: held, source });

    const res = await PUT(put({ userId: U1, relation: asked }), { params });

    expect(res.status).toBe(200);
    expect(grantUpsert.mock.calls[0][1]).toMatchObject({ $set: { relation: asked, source } });
  });

  it("audits a token lowering a group-made grant as a plain change, since it stays the group's", async () => {
    grantFindOneLean.mockImplementation(async (filter?: { subject?: string }) => (filter?.subject === U1 ? { relation: "owner", source: "idp" } : null));
    grantUpsertLean.mockResolvedValue({ relation: "owner", source: "idp" });

    await PUT(put({ userId: U1, relation: "member" }), { params });

    await vi.waitFor(() => expect(logProjectAudit).toHaveBeenCalled());
    expect(logProjectAudit.mock.calls[0][4]).toBe("uma: owner → member");
  });

  const remove = () => DELETE(new Request(`http://x/api/projects/${PROJECT}/members?userId=${U2}`, { method: "DELETE" }), { params });

  it.each([
    ["no group mapping", []],
    ["a group mapping giving no more than the grant", [{ group: "staff", role: "viewer" }, { group: "eng", role: "member" }]],
  ])("may still remove somebody from a board with %s", async (_case, groupRoleMap) => {
    targetReads(U2, "member");
    projectFindOneLean.mockResolvedValue({ name: "Orbit", key: "ORB", groupRoleMap });
    grantDeleteLean.mockResolvedValue({ relation: "member" });

    const res = await remove();

    expect(res.status).toBe(200);
    expect(grantDelete).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a mapping to owner", [{ group: "leads", role: "owner" }]],
    ["one wider mapping among narrower ones", [{ group: "staff", role: "viewer" }, { group: "leads", role: "owner" }]],
  ])("is refused a removal after which %s could give the person more at their next sign-in", async (_case, groupRoleMap) => {
    targetReads(U2, "member");
    projectFindOneLean.mockResolvedValue({ name: "Orbit", key: "ORB", groupRoleMap });

    const res = await remove();

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/group mapping could give them more/);
    expect(grantDelete).not.toHaveBeenCalled();
  });

  it("leaves a person signed in free to remove somebody from a board mapped to a wider role", async () => {
    getAuthUser.mockResolvedValue({ _id: "o1", role: "member", username: "olga", fullName: "Olga Owner", viaMachineCredential: false });
    targetReads(U2, "member");
    projectFindOneLean.mockResolvedValue({ name: "Orbit", key: "ORB", groupRoleMap: [{ group: "leads", role: "owner" }] });
    grantDeleteLean.mockResolvedValue({ relation: "member" });

    expect((await remove()).status).toBe(200);
    expect(grantDelete).toHaveBeenCalledTimes(1);
  });
});
