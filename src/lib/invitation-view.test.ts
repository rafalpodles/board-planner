import { describe, it, expect, vi } from "vitest";
import { Types } from "mongoose";
import type { ScopedDb } from "@/lib/db-scope";

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));

const { toApiInvitations } = await import("./invitation-view");

const PROJECT = new Types.ObjectId();
const INVITER = new Types.ObjectId();
const TRIAGER = new Types.ObjectId();
const GONE = new Types.ObjectId();

function chain(rows: unknown[]) {
  const q = { select: () => q, sort: () => q, lean: async () => rows };
  return q;
}

const db = {
  Project: { find: () => chain([{ _id: PROJECT, key: "TP", name: "Test" }]) },
  User: { find: () => chain([{ _id: INVITER, username: "grace", fullName: "Grace" }]) },
  Role: { find: () => chain([{ _id: TRIAGER, name: "Triager", permissions: ["project.read"], basedOn: "member" }]) },
} as unknown as ScopedDb;

const invitation = (relation: string) => ({
  _id: new Types.ObjectId(),
  email: "ada@example.com",
  role: "member" as const,
  boards: [{ project: PROJECT, relation, addedBy: INVITER }],
  invitedBy: INVITER,
  expiresAt: new Date("2030-01-01"),
  createdAt: new Date("2029-12-01"),
});

describe("toApiInvitations (BP-1181)", () => {
  it.each([
    ["owner", "Owner"],
    [String(TRIAGER), "Triager"],
    [String(GONE), "A deleted role"],
  ])("names the role %s as %s", async (relation, roleName) => {
    const [view] = await toApiInvitations(db, [invitation(relation) as never]);

    expect(view.boards).toEqual([{ project: String(PROJECT), key: "TP", name: "Test", relation, roleName }]);
  });
});
