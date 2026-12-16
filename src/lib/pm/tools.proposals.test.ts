import { describe, it, expect, vi } from "vitest";

vi.mock("@/models/project", () => ({
  Project: { findOne: () => ({ select: () => ({ lean: () => Promise.resolve({ columns: [] }) }) }) },
}));

const { PM_TOOLS } = await import("./tools");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");

const db = scopedToDefaultOrganisation();
const ctx = { projectId: "507f1f77bcf86cd799439011", projectKey: "TP", pmUserId: "pm", triggeredByUserId: "u1" };
const addColumn = (args: Record<string, unknown>) => PM_TOOLS.propose_column_change.execute(db, { action: "add", ...args }, ctx);

describe("propose_column_change adding a column", () => {
  it("proposes the column it was asked for, changing nothing", async () => {
    expect(await addColumn({ label: " QA ", role: "review", color: "#112233" })).toEqual({
      result: expect.objectContaining({ proposed: 'Add column "QA" (Awaiting review)' }),
      proposal: { kind: "column.add", args: { label: "QA", role: "review", color: "#112233" }, summary: 'Add column "QA" (Awaiting review)' },
    });
  });

  it("refuses a colour that is not #rrggbb, rather than proposing a different one", async () => {
    const outcome = await addColumn({ label: "QA", role: "review", color: "red" });

    expect(outcome.proposal).toBeUndefined();
    expect((outcome.result as { error?: string }).error).toBe("color must be #rrggbb");
  });

  it.each([
    ["an empty label", { label: "  ", role: "review" }],
    ["a role the board does not know", { label: "QA", role: "nonsense" }],
  ])("refuses %s, proposing nothing", async (_case, args) => {
    const outcome = await addColumn(args);

    expect(outcome.proposal).toBeUndefined();
    expect((outcome.result as { error?: string }).error).toBeTruthy();
  });
});
