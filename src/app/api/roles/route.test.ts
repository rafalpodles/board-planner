import { describe, it, expect, vi, beforeEach } from "vitest";

const { getAuthUser, logInstanceAudit, getOrganisation } = vi.hoisted(() => ({
  getAuthUser: vi.fn(),
  logInstanceAudit: vi.fn(),
  getOrganisation: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getAuthUser, RateLimitError: class RateLimitError extends Error {} }));
vi.mock("@/lib/instanceAudit", () => ({ logInstanceAudit }));
vi.mock("@/lib/organisation", async (original) => ({
  ...(await original<typeof import("@/lib/organisation")>()),
  getOrganisation,
}));

const { GET, POST } = await import("./route");
const { Role } = await import("@/models/role");
const { Grant } = await import("@/models/grant");
const { Invitation } = await import("@/models/invitation");
const { Project } = await import("@/models/project");
const { DEFAULT_ORGANISATION_ID } = await import("@/lib/organisation-field");

const ADMIN = { _id: "507f1f77bcf86cd799439011", username: "root", role: "admin", viaMachineCredential: false };
const MEMBER = { _id: "507f1f77bcf86cd799439012", username: "pat", role: "member", viaMachineCredential: false };
const QA = { _id: "64b0000000000000000000aa", name: "QA lead", permissions: ["project.read", "task.edit"], basedOn: "member" };

const call = (handler: typeof GET, method: string, body?: unknown) =>
  handler(
    new Request("http://localhost/api/roles", {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve({}) }
  );

const plan = (name: "free" | "pro") =>
  getOrganisation.mockResolvedValue({ _id: DEFAULT_ORGANISATION_ID, name: "Acme", entitlements: { plan: name, features: [] } });

let create: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  plan("pro");
  vi.spyOn(Role, "find").mockReturnValue({ select: () => ({ sort: () => ({ lean: async () => [QA] }) }) } as never);
  vi.spyOn(Grant, "countDocuments").mockResolvedValue(2 as never);
  vi.spyOn(Invitation, "countDocuments").mockResolvedValue(1 as never);
  vi.spyOn(Project, "countDocuments").mockResolvedValue(0 as never);
  create = vi.fn(async (doc: Record<string, unknown>) => ({ _id: "64b0000000000000000000bb", ...doc }));
  vi.spyOn(Role, "create").mockImplementation(create as never);
});

describe("GET /api/roles (BP-1181)", () => {
  it("lists the presets, then the organisation's roles, with how much each is used for an admin", async () => {
    getAuthUser.mockResolvedValue(ADMIN);

    const body = await (await call(GET, "GET")).json();

    expect(body.available).toBe(true);
    expect(body.roles.map((r: { value: string }) => r.value)).toEqual(["owner", "member", "commenter", "viewer", QA._id]);
    expect(body.roles[4]).toMatchObject({ label: "QA lead", preset: false, use: { grants: 2, invitations: 1, mappings: 0 } });
    expect(body.roles[0].use).toBeUndefined();
  });

  it("names the roles to a member without counting who holds them", async () => {
    getAuthUser.mockResolvedValue(MEMBER);

    const body = await (await call(GET, "GET")).json();

    expect(body.roles[4]).toMatchObject({ label: "QA lead" });
    expect(body.roles[4].use).toBeUndefined();
    expect(Grant.countDocuments).not.toHaveBeenCalled();
  });

  it("says custom roles are not on a Free plan", async () => {
    getAuthUser.mockResolvedValue(ADMIN);
    plan("free");

    expect((await (await call(GET, "GET")).json()).available).toBe(false);
  });
});

describe("POST /api/roles (BP-1181)", () => {
  const draft = { name: "  Release   manager ", permissions: ["task.edit", "column.manage"], basedOn: "member" };

  it("creates a role named as typed, always able to read the board, in catalogue order, and records it", async () => {
    getAuthUser.mockResolvedValue(ADMIN);

    const res = await call(POST, "POST", draft);

    expect(res.status).toBe(201);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Release manager",
        nameKey: "release manager",
        permissions: ["project.read", "task.edit", "column.manage"],
        basedOn: "member",
        createdBy: ADMIN._id,
      })
    );
    expect(logInstanceAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "role_created", target: "Release manager" }));
  });

  it("is refused on a plan without custom roles, with the upgrade answer", async () => {
    getAuthUser.mockResolvedValue(ADMIN);
    plan("free");

    const res = await call(POST, "POST", draft);

    expect(res.status).toBe(402);
    expect(create).not.toHaveBeenCalled();
  });

  it("is refused to somebody who is not an instance admin", async () => {
    getAuthUser.mockResolvedValue(MEMBER);

    expect((await call(POST, "POST", draft)).status).toBe(403);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ["a preset's name", { ...draft, name: "owner" }],
    ["a permission the catalogue has not", { ...draft, permissions: ["task.edit", "root"] }],
    ["no preset to start from", { ...draft, basedOn: "admin" }],
    ["an empty name", { ...draft, name: "  " }],
  ])("refuses %s", async (_what, body) => {
    getAuthUser.mockResolvedValue(ADMIN);

    expect((await call(POST, "POST", body)).status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });

  it("answers 409 for a name another role already has", async () => {
    getAuthUser.mockResolvedValue(ADMIN);
    create.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: 11000 }));

    const res = await call(POST, "POST", draft);

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("There is already a role called Release manager");
  });
});
