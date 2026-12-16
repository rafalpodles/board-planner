import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextResponse } from "next/server";
import { WORK_PERMISSIONS, PERMISSIONS, type Permission } from "@/lib/permissions";

const { permissionsIn, entitlementRefusal } = vi.hoisted(() => ({
  permissionsIn: vi.fn(),
  entitlementRefusal: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/grants", async (original) => ({ ...(await original<typeof import("@/lib/grants")>()), permissionsIn }));
vi.mock("@/lib/middleware", async (original) => ({ ...(await original<typeof import("@/lib/middleware")>()), entitlementRefusal }));

const { refuseRoleChange, roleNarrows, ESCALATION_ERROR } = await import("./role-grant");

const AUDITOR = "64b0000000000000000000aa";
const LEAD = "64b0000000000000000000bb";
const ROLES: Record<string, Permission[]> = {
  [AUDITOR]: ["project.read", "project.export"],
  [LEAD]: ["project.read", "member.manage", "task.edit"],
};
const db = {
  organisation: "000000000000000000000001",
  Role: {
    find: (filter: { _id: { $in: string[] } }) => ({
      select: () => ({ lean: async () => filter._id.$in.filter((id) => ROLES[id]).map((id) => ({ _id: id, permissions: ROLES[id] })) }),
    }),
  },
} as never;
const user = { _id: "507f1f77bcf86cd799439011", role: "member" } as never;
const PAYWALL = NextResponse.json({ error: "This feature requires a plan upgrade" }, { status: 402 });

const holding = (permissions: readonly Permission[]) => permissionsIn.mockResolvedValue(new Set(permissions));

beforeEach(() => {
  vi.clearAllMocks();
  entitlementRefusal.mockResolvedValue(null);
});

describe("refuseRoleChange (BP-1181)", () => {
  it("lets somebody holding every permission of both roles move a person between them", async () => {
    holding(PERMISSIONS);
    expect(await refuseRoleChange(db, user, "p1", "member", LEAD)).toBeNull();
  });

  it("refuses to give a role holding a permission the giver lacks, and names it", async () => {
    holding([...WORK_PERMISSIONS, "member.manage"]);

    const res = await refuseRoleChange(db, user, "p1", "viewer", AUDITOR);

    expect(res?.status).toBe(403);
    expect(await res?.json()).toEqual({ error: ESCALATION_ERROR, permissions: ["project.export"] });
  });

  it("refuses to take away a role holding a permission the remover lacks", async () => {
    holding([...WORK_PERMISSIONS, "member.manage"]);

    expect((await refuseRoleChange(db, user, "p1", AUDITOR, null))?.status).toBe(403);
  });

  it("asks for the plan before giving a custom role", async () => {
    holding(PERMISSIONS);
    entitlementRefusal.mockResolvedValue(PAYWALL);

    expect((await refuseRoleChange(db, user, "p1", "member", LEAD))?.status).toBe(402);
    expect(entitlementRefusal).toHaveBeenCalledWith(db, "roles.custom");
  });

  it("lets a person keep, or lose, a custom role after the plan has ended", async () => {
    holding(PERMISSIONS);
    entitlementRefusal.mockResolvedValue(PAYWALL);

    expect(await refuseRoleChange(db, user, "p1", LEAD, LEAD)).toBeNull();
    expect(await refuseRoleChange(db, user, "p1", LEAD, "member")).toBeNull();
    expect(entitlementRefusal).not.toHaveBeenCalled();
  });

  it("grants nothing through a deleted role, so taking it away asks for nothing", async () => {
    holding(["project.read"]);
    expect(await refuseRoleChange(db, user, "p1", "64b0000000000000000000cc", null)).toBeNull();
  });
});

describe("roleNarrows (BP-1186)", () => {
  it.each([
    ["owner", "member", true],
    ["member", "viewer", true],
    ["member", "member", true],
    [LEAD, "viewer", true],
    ["viewer", "member", false],
    ["member", "owner", false],
    [AUDITOR, "viewer", true],
    ["viewer", AUDITOR, false],
    [LEAD, "member", false],
  ])("%s → %s narrows: %s", async (from, to, narrows) => {
    expect(await roleNarrows(db, from, to)).toBe(narrows);
  });

  it("refuses a grant that does not exist yet, which only adds access", async () => {
    expect(await roleNarrows(db, undefined, "viewer")).toBe(false);
    expect(await roleNarrows(db, null, "viewer")).toBe(false);
  });

  it("refuses a move from or to a role nobody can read the permissions of", async () => {
    const GONE = "64b0000000000000000000ff";
    expect(await roleNarrows(db, GONE, "viewer")).toBe(false);
    expect(await roleNarrows(db, "owner", GONE)).toBe(false);
  });
});
