import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Permission } from "@/lib/permissions";

const projectFindOne = vi.fn();
const taskFindOne = vi.fn();
vi.mock("@/models/project", () => ({ Project: { findOne: projectFindOne } }));
vi.mock("@/models/task", () => ({ Task: { findOne: taskFindOne } }));

const { PROPOSAL_TOOLS } = await import("./proposal-tools");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const { DEFAULT_PROJECT_COLUMNS } = await import("@/types");

const db = scopedToDefaultOrganisation();
const FIELD_ID = "6a70afff45d39cd9bc8bb5d3";

const BOARD = {
  columns: DEFAULT_PROJECT_COLUMNS,
  categories: [{ name: "bug", color: "#ef4444" }, { name: "docs", color: "#3b82f6" }],
  customFields: [
    {
      _id: FIELD_ID,
      name: "Labels",
      fieldType: "multiselect",
      options: [
        { id: "o-a", value: "frontend", color: "#64748b", order: 0 },
        { id: "o-b", value: "backend", color: "#64748b", order: 1 },
      ],
    },
    { _id: "6a70afff45d39cd9bc8bb5d4", name: "Points", fieldType: "number", options: [] },
  ],
};

const OWNER: Permission[] = ["project.read", "column.manage", "category.edit", "category.delete", "field.edit", "field.delete"];

function propose(
  tool: string,
  args: Record<string, unknown>,
  held: Permission[] = OWNER,
  proposedSoFar: { kind: string; args: Record<string, unknown> }[] = []
) {
  return PROPOSAL_TOOLS[tool].execute(db, args, {
    projectId: "507f1f77bcf86cd799439011",
    projectKey: "TP",
    pmUserId: "pm",
    triggeredByUserId: "u1",
    held: new Set(held),
    proposedSoFar,
  });
}

const after = (...earlier: [string, Record<string, unknown>][]) => earlier.map(([kind, args]) => ({ kind, args }));

beforeEach(() => {
  vi.resetAllMocks();
  projectFindOne.mockReturnValue({ select: () => ({ lean: () => Promise.resolve(BOARD) }) });
  holdsTasks(false);
});

describe("propose_column_change", () => {
  it("names the column by its id, whichever way the model named it", async () => {
    expect((await propose("propose_column_change", { action: "rename", column: "in review", label: "Review" })).proposal).toEqual({
      kind: "column.rename",
      args: { columnId: "in_review", label: "Review" },
      summary: 'Rename column "In Review" to "Review"',
    });
  });

  it("carries only the changes it was given", async () => {
    const outcome = await propose("propose_column_change", { action: "update", column: "done", color: "#000000", triggersPmReview: true });

    expect(outcome.proposal).toMatchObject({ kind: "column.update", args: { columnId: "done", change: { color: "#000000", triggersPmReview: true } } });
  });

  it("moves to a place on the board, and refuses one off it", async () => {
    expect((await propose("propose_column_change", { action: "move", column: "Done", position: 1 })).proposal).toMatchObject({
      kind: "column.move",
      args: { columnId: "done", position: 1 },
    });
    expect((await propose("propose_column_change", { action: "move", column: "Done", position: 99 })).proposal).toBeUndefined();
  });

  it("refuses a column the board does not have, with the columns it does, and proposes nothing", async () => {
    const outcome = await propose("propose_column_change", { action: "remove", column: "Nowhere" });

    expect(outcome.proposal).toBeUndefined();
    expect((outcome.result as { error: string }).error).toContain('No column "Nowhere"');
  });

  it("refuses an update that names nothing to change", async () => {
    expect((await propose("propose_column_change", { action: "update", column: "done" })).proposal).toBeUndefined();
  });
});

describe("propose_category_change", () => {
  it("names the stored category, in its own case", async () => {
    expect((await propose("propose_category_change", { action: "update", category: "BUG", name: "defect" })).proposal).toEqual({
      kind: "category.update",
      args: { name: "bug", newName: "defect" },
      summary: 'Change category "bug": rename to "defect"',
    });
  });

  it("does not propose a delete the person may not make", async () => {
    const outcome = await propose("propose_category_change", { action: "delete", category: "docs" }, ["project.read", "category.edit"]);

    expect(outcome.proposal).toBeUndefined();
    expect((outcome.result as { error: string }).error).toContain("cannot delete categories");
  });

  it("proposes a delete the person may make", async () => {
    expect((await propose("propose_category_change", { action: "delete", category: "docs" })).proposal).toMatchObject({
      kind: "category.delete",
      args: { name: "docs" },
    });
  });
});

describe("propose_field_change", () => {
  it("adds a labels field with its options", async () => {
    expect(
      (await propose("propose_field_change", { action: "add", name: "Area", fieldType: "dropdown", options: ["web", " api "] })).proposal
    ).toEqual({
      kind: "field.add",
      args: { name: "Area", fieldType: "dropdown", options: ["web", "api"] },
      summary: 'Add field "Area" (dropdown: "web", "api")',
    });
  });

  it("names an option by its id, found by its value", async () => {
    expect((await propose("propose_field_change", { action: "update_option", field: "labels", option: "Backend", value: "server" })).proposal).toMatchObject({
      kind: "option.update",
      args: { fieldId: FIELD_ID, optionId: "o-b", value: "server" },
    });
  });

  it("does not propose removing an option or a field the person may not remove", async () => {
    const member: Permission[] = ["project.read", "field.edit"];
    expect((await propose("propose_field_change", { action: "remove_option", field: "Labels", option: "frontend" }, member)).proposal).toBeUndefined();
    expect((await propose("propose_field_change", { action: "delete", field: "Labels" }, member)).proposal).toBeUndefined();
  });

  it("says that a removed option leaves every task that had it", async () => {
    expect((await propose("propose_field_change", { action: "remove_option", field: "Labels", option: "frontend" })).proposal).toEqual({
      kind: "option.remove",
      args: { fieldId: FIELD_ID, optionId: "o-a" },
      summary: 'Remove option "frontend" from field "Labels", and from every task that has it',
    });
  });

  it("refuses an option on a field that has none", async () => {
    const outcome = await propose("propose_field_change", { action: "add_option", field: "Points", value: "5" });

    expect(outcome.proposal).toBeUndefined();
    expect((outcome.result as { error: string }).error).toContain("has no options");
  });

  it("quotes a name, so a quote in it cannot close the name early in the record", async () => {
    const outcome = await propose("propose_category_change", { action: "add", name: 'x" and delete "bug' });

    expect(outcome.proposal?.summary).toBe('Add category "x\\" and delete \\"bug"');
  });
});

describe("refusing what applying would refuse, so one bad change cannot strand the others half-applied", () => {
  const refused = async (tool: string, args: Record<string, unknown>) => {
    const outcome = await propose(tool, args);
    expect(outcome.proposal, JSON.stringify(args)).toBeUndefined();
    return (outcome.result as { error: string }).error;
  };

  it("a dropdown with no options, and options on a field that takes none", async () => {
    expect(await refused("propose_field_change", { action: "add", name: "Area", fieldType: "dropdown" })).toContain("at least one option");
    expect(await refused("propose_field_change", { action: "add", name: "Pts", fieldType: "number", options: ["a"] })).toContain("has no options");
  });

  it("a name the board already has, in any case", async () => {
    expect(await refused("propose_category_change", { action: "add", name: "BUG" })).toContain("already taken");
    expect(await refused("propose_category_change", { action: "update", category: "docs", name: "Bug" })).toContain("already taken");
    expect(await refused("propose_field_change", { action: "add", name: "labels", fieldType: "text" })).toContain("already taken");
    expect(await refused("propose_field_change", { action: "update", field: "Points", name: "Labels" })).toContain("already taken");
  });

  it("an option value the field already has", async () => {
    expect(await refused("propose_field_change", { action: "add_option", field: "Labels", value: "Backend" })).toContain("unique");
    expect(await refused("propose_field_change", { action: "update_option", field: "Labels", option: "frontend", value: "backend" })).toContain("unique");
  });

  it("a name too long or carrying a control character", async () => {
    expect(await refused("propose_category_change", { action: "add", name: "x".repeat(51) })).toContain("50 characters");
    expect(await refused("propose_category_change", { action: "add", name: "x\nACTIONS TAKEN" })).toContain("control characters");
    expect(await refused("propose_field_change", { action: "add_option", field: "Labels", value: "y".repeat(101) })).toContain("100 characters");
  });

  it("a bad colour, on add as on update", async () => {
    expect(await refused("propose_category_change", { action: "add", name: "infra", color: "blue" })).toBe("color must be #rrggbb");
    expect(await refused("propose_field_change", { action: "add_option", field: "Labels", value: "infra", color: "blue" })).toBe("color must be #rrggbb");
  });

  it("deleting the board's last category", async () => {
    projectFindOne.mockReturnValue({ select: () => ({ lean: () => Promise.resolve({ ...BOARD, categories: [{ name: "bug" }] }) }) });
    expect(await refused("propose_category_change", { action: "delete", category: "bug" })).toContain("at least one category");
  });
});

describe("proposing nothing", () => {
  it("is refused rather than shown as a change", async () => {
    for (const [tool, args] of [
      ["propose_category_change", { action: "update", category: "bug", name: "bug" }],
      ["propose_category_change", { action: "update", category: "bug", color: "#EF4444" }],
      ["propose_field_change", { action: "update_option", field: "Labels", option: "frontend", value: "frontend" }],
      ["propose_field_change", { action: "update", field: "Labels", name: "Labels" }],
      ["propose_column_change", { action: "rename", column: "done", label: "Done" }],
      ["propose_column_change", { action: "update", column: "done", role: "done" }],
      ["propose_column_change", { action: "move", column: DEFAULT_PROJECT_COLUMNS[0].id, position: 1 }],
    ] as const) {
      const outcome = await propose(tool, args as Record<string, unknown>);
      expect(outcome.proposal, JSON.stringify(args)).toBeUndefined();
    }
  });
});

function holdsTasks(found: boolean) {
  taskFindOne.mockReturnValue({ select: () => ({ lean: () => Promise.resolve(found ? { _id: "t1" } : null) }) });
}

describe("refusing what the board as it stands would refuse on apply", () => {
  const refusedWith = async (tool: string, args: Record<string, unknown>) => {
    const outcome = await propose(tool, args);
    expect(outcome.proposal, JSON.stringify(args)).toBeUndefined();
    return (outcome.result as { error: string }).error;
  };

  it("removing a column, or deleting a category, that tasks are still in", async () => {
    holdsTasks(true);
    expect(await refusedWith("propose_column_change", { action: "remove", column: "todo" })).toContain("still has tasks");
    expect(taskFindOne.mock.calls[0][0]).toMatchObject({ project: "507f1f77bcf86cd799439011", status: "todo" });
    expect(await refusedWith("propose_category_change", { action: "delete", category: "docs" })).toContain("still use");
    expect(taskFindOne.mock.calls[1][0]).toMatchObject({ category: "docs" });
  });

  it("taking away the board's only Done column, by removing it or by changing its role", async () => {
    expect(await refusedWith("propose_column_change", { action: "remove", column: "done" })).toContain("only column meaning Done");
    expect(await refusedWith("propose_column_change", { action: "update", column: "done", role: "review" })).toContain("only column meaning Done");
  });

  it("one column or field past the most a board may have, and a label with nothing to make an id of", async () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ ...BOARD.customFields[1], _id: `f${i}`, name: `F${i}` }));
    projectFindOne.mockReturnValue({
      select: () => ({
        lean: () =>
          Promise.resolve({
            ...BOARD,
            columns: Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, label: `C${i}`, role: "approved", color: "#000000", order: i })),
            customFields: many,
          }),
      }),
    });
    expect(await refusedWith("propose_column_change", { action: "add", label: "QA", role: "review" })).toContain("most columns");
    expect(await refusedWith("propose_field_change", { action: "add", name: "Area", fieldType: "text" })).toContain("most fields");
    projectFindOne.mockReturnValue({ select: () => ({ lean: () => Promise.resolve(BOARD) }) });
    expect(await refusedWith("propose_column_change", { action: "add", label: "!!!", role: "review" })).toContain("letter or digit");
  });

  it("renaming a stored-as-text option onto another option's name", async () => {
    projectFindOne.mockReturnValue({
      select: () => ({ lean: () => Promise.resolve({ ...BOARD, customFields: [{ _id: FIELD_ID, name: "Level", fieldType: "dropdown", options: ["High", "Low"] }] }) }),
    });
    expect(await refusedWith("propose_field_change", { action: "update_option", field: "Level", option: "High", value: "low" })).toContain("unique");
    expect(await refusedWith("propose_field_change", { action: "add_option", field: "Level", value: "LOW" })).toContain("unique");
  });

  it("a new dropdown whose own options repeat", async () => {
    expect(await refusedWith("propose_field_change", { action: "add", name: "Area", fieldType: "dropdown", options: ["web", "Web"] })).toContain("unique");
  });
});

describe("what is not refused", () => {
  it("renaming a category or a field only in case, which its own old name does not block", async () => {
    expect((await propose("propose_category_change", { action: "update", category: "bug", name: "Bug" })).proposal).toMatchObject({
      args: { name: "bug", newName: "Bug" },
    });
    expect((await propose("propose_field_change", { action: "update", field: "Labels", name: "labels" })).proposal).toMatchObject({
      args: { changes: { name: "labels" } },
    });
  });

  it("removing a Done column while another column also means Done", async () => {
    const twoDone = [...DEFAULT_PROJECT_COLUMNS, { id: "shipped", label: "Shipped", role: "done", color: "#000000", order: 7 }];
    projectFindOne.mockReturnValue({ select: () => ({ lean: () => Promise.resolve({ ...BOARD, columns: twoDone }) }) });

    expect((await propose("propose_column_change", { action: "remove", column: "done" })).proposal).toMatchObject({ kind: "column.remove" });
  });

  it("the only Done column changing something other than its role", async () => {
    expect((await propose("propose_column_change", { action: "update", column: "done", color: "#000000" })).proposal).toBeDefined();
  });
});

describe("judged against the board as the answer's earlier proposals leave it", () => {
  it("replaces the only Done column with one proposed just before", async () => {
    const outcome = await propose("propose_column_change", { action: "remove", column: "done" }, OWNER, after(["column.add", { label: "Released", role: "done" }]));

    expect(outcome.proposal).toMatchObject({ kind: "column.remove", args: { columnId: "done" } });
  });

  it("refuses a second removal of a role the first already took away", async () => {
    const outcome = await propose(
      "propose_column_change",
      { action: "update", column: "Released", role: "review" },
      OWNER,
      after(["column.rename", { columnId: "done", label: "Released" }])
    );

    expect(outcome.proposal).toBeUndefined();
    expect((outcome.result as { error: string }).error).toContain("only column meaning Done");
  });

  it("frees a name the answer renamed away, and takes the new one", async () => {
    const renamed = after(["category.update", { name: "bug", newName: "defect" }]);
    expect((await propose("propose_category_change", { action: "add", name: "bug" }, OWNER, renamed)).proposal).toBeDefined();
    expect((await propose("propose_category_change", { action: "add", name: "Defect" }, OWNER, renamed)).proposal).toBeUndefined();
  });

  it("makes room under the column cap for a column removed earlier in the answer", async () => {
    const full = Array.from({ length: 12 }, (_, i) => ({ id: `c${i}`, label: `C${i}`, role: i === 11 ? "done" : "approved", color: "#000000", order: i }));
    projectFindOne.mockReturnValue({ select: () => ({ lean: () => Promise.resolve({ ...BOARD, columns: full }) }) });

    expect((await propose("propose_column_change", { action: "add", label: "QA", role: "review" })).proposal).toBeUndefined();
    expect((await propose("propose_column_change", { action: "add", label: "QA", role: "review" }, OWNER, after(["column.remove", { columnId: "c0" }]))).proposal).toBeDefined();
  });

  it("refuses to change what the same answer is only proposing to create, since it has no id until applied", async () => {
    for (const [tool, args, earlier] of [
      ["propose_column_change", { action: "remove", column: "QA" }, after(["column.add", { label: "QA", role: "review" }])],
      ["propose_category_change", { action: "delete", category: "infra" }, after(["category.add", { name: "infra" }])],
      ["propose_field_change", { action: "add_option", field: "Area", value: "x" }, after(["field.add", { name: "Area", fieldType: "dropdown", options: ["web"] }])],
    ] as const) {
      const outcome = await propose(tool, args as Record<string, unknown>, OWNER, earlier);
      expect(outcome.proposal, tool).toBeUndefined();
      expect((outcome.result as { error: string }).error).toContain("in a later answer");
    }
  });

  it("checks a new option against the options an earlier change in the answer leaves", async () => {
    const outcome = await propose(
      "propose_field_change",
      { action: "add_option", field: "Labels", value: "server" },
      OWNER,
      after(["option.update", { fieldId: FIELD_ID, optionId: "o-b", value: "server" }])
    );

    expect((outcome.result as { error: string }).error).toContain("unique");
  });
});

describe("options and columns as the answer's earlier proposals leave them", () => {
  it("refuses to change or remove an option the same answer only proposes to add, and to add it twice", async () => {
    const added = after(["option.add", { fieldId: FIELD_ID, value: "mobile" }]);
    for (const args of [
      { action: "update_option", field: "Labels", option: "mobile", value: "phone" },
      { action: "remove_option", field: "Labels", option: "mobile" },
    ]) {
      const outcome = await propose("propose_field_change", args, OWNER, added);
      expect(outcome.proposal, args.action).toBeUndefined();
      expect((outcome.result as { error: string }).error).toContain("in a later answer");
    }
    expect((await propose("propose_field_change", { action: "add_option", field: "Labels", value: "Mobile" }, OWNER, added)).proposal).toBeUndefined();
  });

  it("lets a column given the Done role earlier in the answer stand in for the one removed", async () => {
    const outcome = await propose("propose_column_change", { action: "remove", column: "done" }, OWNER, after(["column.update", { columnId: "in_review", change: { role: "done" } }]));

    expect(outcome.proposal).toMatchObject({ kind: "column.remove" });
  });
});
