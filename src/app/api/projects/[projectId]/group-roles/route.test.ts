import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const getAuthUser = vi.fn();
const check = vi.fn();
const logProjectAudit = vi.fn();
const getOrganisation = vi.fn();
const providersFor = vi.fn();
let row: { groupRoleMap?: { group: string; role: string }[] } | null = null;
const updateOne = vi.fn();
const projectExists = vi.fn();

const roleFindLean = vi.fn(async (): Promise<unknown[]> => []);
const roleFindOneLean = vi.fn(async (): Promise<unknown> => null);
const permissionsBeyond = vi.fn(async (..._a: unknown[]): Promise<string[]> => []);
vi.mock("@/lib/role-grant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/role-grant")>()),
  permissionsBeyond: (...a: unknown[]) => permissionsBeyond(...a),
}));
vi.mock("@/models/role", () => ({
  Role: {
    find: () => ({ select: () => ({ lean: roleFindLean, sort: () => ({ lean: roleFindLean }) }) }),
    findById: () => ({ select: () => ({ lean: roleFindOneLean }) }),
    findOne: () => ({ select: () => ({ lean: roleFindOneLean }) }),
  },
}));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getAuthUser, RateLimitError: class RateLimitError extends Error {} }));
vi.mock("@/lib/grants", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/grants")>()), check, accessibleProjectIds: vi.fn() }));
vi.mock("@/lib/projectAudit", () => ({ logProjectAudit }));
vi.mock("@/lib/organisation", () => ({ getOrganisation }));
vi.mock("@/lib/oidc/providers", () => ({ providersFor }));
vi.mock("@/lib/organisation-host", async (importOriginal) => {
  const { scopedToDefaultOrganisation } = await vi.importActual<typeof import("@/lib/db-scope")>("@/lib/db-scope");
  return {
    ...(await importOriginal<typeof import("@/lib/organisation-host")>()),
    organisationOfRequest: async () => ({ kind: "organisation", organisation: scopedToDefaultOrganisation().organisation }),
  };
});
vi.mock("@/models/project", () => ({
  Project: {
    findById: () => ({ select: () => ({ lean: async () => row }) }),
    findOne: () => ({ select: () => ({ lean: async () => row }) }),
    updateOne: (...a: unknown[]) => updateOne(...a),
    exists: (...a: unknown[]) => projectExists(...a),
  },
}));

const { GET, PUT } = await import("./route");

const PROJECT = "69a52e3b399b27d3cbb2c5a5";
const params = Promise.resolve({ projectId: PROJECT });
const put = (body: unknown) => PUT(new Request("http://x", { method: "PUT", body: JSON.stringify(body) }), { params });
const plan = (over: Record<string, unknown> = {}) => getOrganisation.mockResolvedValue({ entitlements: { plan: "pro", features: [], source: "service", ...over } });

beforeEach(() => {
  vi.clearAllMocks();
  row = { groupRoleMap: [] };
  getAuthUser.mockResolvedValue({ _id: "o1", role: "member", username: "olga" });
  check.mockResolvedValue(true);
  providersFor.mockResolvedValue([{ id: "oidc" }]);
  updateOne.mockResolvedValue({ matchedCount: 1 });
  projectExists.mockResolvedValue({ _id: PROJECT });
  plan();
  process.env.ORGANISATION_REQUESTS_PER_MINUTE = "0";
});
afterEach(() => {
  delete process.env.ORGANISATION_DOMAIN;
  delete process.env.ORGANISATION_REQUESTS_PER_MINUTE;
});

describe("GET /api/projects/:id/group-roles (BP-862)", () => {
  it("answers the mapping and whether there is a provider whose groups could be read", async () => {
    row = { groupRoleMap: [{ group: "staff", role: "member" }] };

    expect(await (await GET(new Request("http://x"), { params })).json()).toEqual({ map: [{ group: "staff", role: "member" }], hasProvider: true });

    providersFor.mockResolvedValue([{ id: "google" }]);
    expect((await (await GET(new Request("http://x"), { params })).json()).hasProvider).toBe(false);
  });

  it("is for an owner of the board", async () => {
    check.mockResolvedValue(false);

    expect((await GET(new Request("http://x"), { params })).status).toBe(403);
  });
});

describe("PUT /api/projects/:id/group-roles (BP-862)", () => {
  it("stores the mapping and records it in the board's log", async () => {
    const res = await put({ map: [{ group: "staff", role: "member" }, { group: "leads", role: "owner" }] });

    expect(res.status).toBe(200);
    expect(updateOne).toHaveBeenCalledWith(
      { _id: PROJECT, $or: [{ groupRoleMap: { $size: 0 } }, { groupRoleMap: { $exists: false } }], organisation: expect.anything() },
      { $set: { groupRoleMap: [{ group: "staff", role: "member" }, { group: "leads", role: "owner" }] } }
    );
    expect(logProjectAudit).toHaveBeenCalledWith(expect.anything(), PROJECT, "o1", "settings_updated", "Group roles: staff → member, leads → owner");
  });

  it("clears the mapping with an empty list, provider or not", async () => {
    providersFor.mockResolvedValue([]);

    expect((await put({ map: [] })).status).toBe(200);
    expect(logProjectAudit).toHaveBeenCalledWith(expect.anything(), PROJECT, "o1", "settings_updated", "Group roles: none");
  });

  it("refuses a mapping where there is no provider to read groups from", async () => {
    providersFor.mockResolvedValue([{ id: "google" }]);

    const res = await put({ map: [{ group: "staff", role: "member" }] });

    expect(res.status).toBe(400);
    expect(updateOne).not.toHaveBeenCalled();
  });

  it("refuses what the parser refuses", async () => {
    expect((await put({ map: [{ group: "staff", role: "admin" }] })).status).toBe(400);
    expect((await put({ map: [{ group: "a", role: "member" }, { group: "a", role: "owner" }] })).status).toBe(400);
    expect(updateOne).not.toHaveBeenCalled();
  });

  it("is refused for somebody who does not own the board", async () => {
    check.mockResolvedValue(false);

    expect((await put({ map: [] })).status).toBe(403);
    expect(updateOne).not.toHaveBeenCalled();
  });

  it("in the cloud is part of Pro: the 402 the page upsells on on Free, the mapping stored on Pro", async () => {
    process.env.ORGANISATION_DOMAIN = "board.example";
    plan({ plan: "free" });
    const refused = await put({ map: [{ group: "staff", role: "member" }] });
    expect(refused.status).toBe(402);
    expect(await refused.json()).toMatchObject({ feature: "identity.sso" });
    expect(updateOne).not.toHaveBeenCalled();

    plan();
    expect((await put({ map: [{ group: "staff", role: "member" }] })).status).toBe(200);
  });

  it("404s for a project that is gone", async () => {
    updateOne.mockResolvedValue({ matchedCount: 0 });
    projectExists.mockResolvedValue(null);

    expect((await put({ map: [] })).status).toBe(404);
  });

  it("writes only over the mapping it judged, and answers 409 when somebody changed it meanwhile", async () => {
    row = { groupRoleMap: [{ group: "admins", role: "owner" }, { group: "eng", role: "member" }] };
    updateOne.mockResolvedValue({ matchedCount: 0 });

    const res = await put({ map: [{ group: "admins", role: "owner" }, { group: "eng", role: "viewer" }] });

    expect(res.status).toBe(409);
    expect(updateOne.mock.calls[0][0]).toMatchObject({ groupRoleMap: [{ group: "admins", role: "owner" }, { group: "eng", role: "member" }] });
    expect(logProjectAudit).not.toHaveBeenCalled();
  });
});

describe("PUT /api/projects/:id/group-roles with roles of one's own (BP-1181)", () => {
  const TRIAGER = "64b000000000000000000001";
  const ownerOnly = async (_db: unknown, _u: unknown, _p: unknown, roles: unknown) =>
    (roles as string[]).includes("owner") ? ["project.delete"] : [];

  it("judges only the mappings added, changed or removed, so an owner row left alone does not block the rest", async () => {
    permissionsBeyond.mockImplementation(ownerOnly);
    row = { groupRoleMap: [{ group: "leads", role: "owner" }] };

    const res = await put({ map: [{ group: "leads", role: "owner" }, { group: "qa", role: "commenter" }] });

    expect(res.status).toBe(200);
    expect(permissionsBeyond.mock.calls[0][3]).toEqual(["commenter"]);
  });

  it.each([
    ["removing", [{ group: "qa", role: "viewer" }]],
    ["changing", [{ group: "leads", role: "member" }]],
    ["adding", [{ group: "leads", role: "member" }, { group: "admins", role: "owner" }]],
  ])("refuses %s a mapping to a role the reader does not hold in full", async (_what, map) => {
    permissionsBeyond.mockImplementation(ownerOnly);
    row = { groupRoleMap: [{ group: "leads", role: _what === "adding" ? "member" : "owner" }] };

    const res = await put({ map });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: expect.stringMatching(/every permission you hold/), permissions: ["project.delete"] });
    expect(updateOne).not.toHaveBeenCalled();
  });

  it("asks for the plan before mapping a group to a role of one's own, and not to keep one already mapped", async () => {
    roleFindOneLean.mockResolvedValue({ _id: TRIAGER });
    plan({ plan: "free" });

    const added = await put({ map: [{ group: "qa", role: TRIAGER }] });
    expect(added.status).toBe(402);
    expect(updateOne).not.toHaveBeenCalled();

    row = { groupRoleMap: [{ group: "qa", role: TRIAGER }] };
    expect((await put({ map: [{ group: "qa", role: TRIAGER }, { group: "all", role: "viewer" }] })).status).toBe(200);
  });
});

// A mapping outlives the token that wrote it, so one read off a worker's disk may only take access away (BP-1186)
describe("PUT /api/projects/:id/group-roles from a machine credential", () => {
  beforeEach(() => {
    getAuthUser.mockResolvedValue({ _id: "o1", role: "member", username: "olga", viaMachineCredential: true });
    permissionsBeyond.mockResolvedValue([]);
    row = { groupRoleMap: [{ group: "staff", role: "member" }, { group: "leads", role: "owner" }] };
  });

  it.each([
    ["maps a group that was not", [{ group: "staff", role: "member" }, { group: "leads", role: "owner" }, { group: "guests", role: "viewer" }]],
    ["raises a group's role", [{ group: "staff", role: "owner" }, { group: "leads", role: "owner" }]],
  ])("is refused when it %s, and writes nothing", async (_case, map) => {
    const res = await put({ map });

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/may only remove a group mapping or lower its role/);
    expect(updateOne).not.toHaveBeenCalled();
  });

  it.each([
    ["removes a mapping", [{ group: "leads", role: "owner" }]],
    ["lowers a role", [{ group: "staff", role: "viewer" }, { group: "leads", role: "member" }]],
    ["clears the list", []],
  ])("may still write when it %s", async (_case, map) => {
    const res = await put({ map });

    expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
    expect(updateOne).toHaveBeenCalledTimes(1);
  });
});
