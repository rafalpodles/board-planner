import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));

const { resolveRoleInput, relationsHolding, permissionsOfRelations, relationLabel, ROLE_INPUT_ERROR } = await import("./roles");

const QA = { _id: "64b0000000000000000000aa", name: "QA lead", nameKey: "qa lead", permissions: ["project.read", "task.edit", "not.a.permission"] };
const one = (row: unknown) => ({ select: () => ({ lean: async () => row }) });
const db = {
  Role: {
    findById: (id: string) => one(id === QA._id ? QA : null),
    findOne: (filter: { nameKey: string }) => one(filter.nameKey === QA.nameKey ? QA : null),
    find: (filter: { permissions?: string; _id?: { $in: string[] } }) =>
      one(
        filter._id
          ? [QA].filter((r) => filter._id!.$in.includes(r._id))
          : [QA].filter((r) => r.permissions.includes(filter.permissions!))
      ),
  },
} as never;

describe("resolveRoleInput (BP-1181)", () => {
  it.each([
    ["a preset", "member", "member", false],
    ["a preset in any case", " Viewer ", "viewer", false],
    ["a custom role by id", QA._id, QA._id, true],
    ["a custom role by its name in any case", "  QA LEAD ", QA._id, true],
  ])("takes %s", async (_what, input, relation, custom) => {
    expect(await resolveRoleInput(db, input)).toEqual({ ok: true, relation, custom });
  });

  it.each([
    ["a name no role has", "Auditor"],
    ["an id no role has", "64b0000000000000000000ff"],
    ["nothing", "  "],
    ["something that is not text", { $ne: null }],
  ])("refuses %s", async (_what, input) => {
    expect(await resolveRoleInput(db, input)).toEqual({ ok: false, error: ROLE_INPUT_ERROR });
  });
});

describe("what a custom role holds (BP-1181)", () => {
  it("counts a custom role among the relations holding a permission it has", async () => {
    expect(await relationsHolding(db, "task.edit")).toEqual(["owner", "member", QA._id]);
    expect(await relationsHolding(db, "member.manage")).toEqual(["owner"]);
  });

  it("reads a custom role's permissions, dropping any the catalogue no longer has", async () => {
    const held = await permissionsOfRelations(db, ["viewer", QA._id, "64b0000000000000000000ff"]);
    expect([...held.get(QA._id)!]).toEqual(["project.read", "task.edit"]);
    expect(held.get("viewer")?.has("task.edit")).toBe(false);
    expect(held.has("64b0000000000000000000ff")).toBe(false);
  });

  it("names a preset, a custom role and a deleted one", async () => {
    expect(await relationLabel(db, "commenter")).toBe("Commenter");
    expect(await relationLabel(db, QA._id)).toBe("QA lead");
    expect(await relationLabel(db, "64b0000000000000000000ff")).toBe("a deleted role");
  });
});
