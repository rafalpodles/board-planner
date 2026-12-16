import { describe, it, expect, vi, beforeEach } from "vitest";
import { Types } from "mongoose";

const projectFindOne = vi.fn();
const projectFindOneAndUpdate = vi.fn();
const projectExists = vi.fn();
const projectUpdateOne = vi.fn();
const taskFind = vi.fn();
const taskUpdateMany = vi.fn();
const logProjectAudit = vi.fn();

vi.mock("@/lib/projectAudit", () => ({ logProjectAudit }));
vi.mock("@/models/project", () => ({
  Project: {
    findOne: projectFindOne,
    findOneAndUpdate: projectFindOneAndUpdate,
    exists: projectExists,
    updateOne: projectUpdateOne,
  },
}));
vi.mock("@/models/task", () => ({ Task: { find: taskFind, updateMany: taskUpdateMany } }));
vi.mock("@/lib/project-write-images", () => ({
  projectWriteImages: (image: object) => ({ before: image, after: { toObject: () => image } }),
}));

const { addColumn, renameColumn, replaceColumns } = await import("./columns");
const { addCategory, updateCategory, deleteCategory } = await import("./categories");
const { addField, updateField, deleteField, addFieldOption } = await import("./custom-fields");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const { DEFAULT_ORGANISATION_ID } = await import("@/lib/organisation-field");
const { DEFAULT_PROJECT_COLUMNS } = await import("@/types");

const db = scopedToDefaultOrganisation();
const PROJECT_ID = "507f1f77bcf86cd799439011";
const FIELD_ID = "6a70afff45d39cd9bc8bb5d3";
const actor = {
  _id: new Types.ObjectId("507f1f77bcf86cd799439099"),
  role: "user",
  organisation: new Types.ObjectId(DEFAULT_ORGANISATION_ID),
} as never;

const lean = (value: unknown) => ({ lean: () => Promise.resolve(value) });
const selectLean = (value: unknown) => ({ select: () => lean(value) });
const tasksFound = (rows: unknown[]) => ({
  select: () => ({ sort: () => ({ limit: () => Promise.resolve(rows) }) }),
});

beforeEach(() => {
  vi.resetAllMocks();
  taskFind.mockReturnValue(tasksFound([]));
  taskUpdateMany.mockResolvedValue({ modifiedCount: 0 });
  projectUpdateOne.mockResolvedValue({ modifiedCount: 0 });
});

describe("columns", () => {
  it("refuses a role the board does not know, before reading the board", async () => {
    const result = await addColumn(db, PROJECT_ID, actor, { label: "QA", role: "nonsense" });

    expect(result).toEqual({ ok: false, status: 400, error: expect.stringContaining("Column role must be one of") });
    expect(projectFindOne).not.toHaveBeenCalled();
  });

  it("adds a column and records the actor in the audit log", async () => {
    const stored = DEFAULT_PROJECT_COLUMNS.map((c) => ({ ...c }));
    projectFindOne.mockReturnValue(selectLean({ columns: stored }));
    projectFindOneAndUpdate.mockImplementation(async (_filter, update: { $push: { columns: unknown } }) => ({
      columns: [...stored, update.$push.columns],
    }));

    const result = await addColumn(db, PROJECT_ID, actor, { label: "QA", role: "review" });

    expect(result.ok && (result.data as { id: string }[]).map((c) => c.id)).toContain("qa");
    expect(logProjectAudit).toHaveBeenCalledWith(db, PROJECT_ID, (actor as { _id: unknown })._id, "settings_updated", expect.stringContaining("Column added: QA"));
  });

  it("answers 404 for a column the board does not have", async () => {
    projectFindOneAndUpdate.mockReturnValue(lean(null));
    projectFindOne.mockReturnValue(selectLean({ columns: DEFAULT_PROJECT_COLUMNS }));

    expect(await renameColumn(db, PROJECT_ID, actor, "nowhere", "New")).toEqual({
      ok: false,
      status: 404,
      error: "Column not found",
    });
  });

  it("refuses to drop a column that still holds tasks, naming them", async () => {
    projectFindOne.mockResolvedValue({ key: "TP", columns: DEFAULT_PROJECT_COLUMNS.map((c) => ({ ...c })), save: vi.fn() });
    taskFind.mockReturnValue(tasksFound([{ taskNumber: 4 }]));
    const kept = DEFAULT_PROJECT_COLUMNS.filter((c) => c.id !== "planned");

    const result = await replaceColumns(db, PROJECT_ID, actor, kept);

    expect(result).toEqual({ ok: false, status: 400, error: 'Column "Planned" still has tasks: TP-4' });
  });

  it("refuses to drop the last done column", async () => {
    projectFindOne.mockResolvedValue({ key: "TP", columns: DEFAULT_PROJECT_COLUMNS.map((c) => ({ ...c })), save: vi.fn() });

    const result = await replaceColumns(db, PROJECT_ID, actor, DEFAULT_PROJECT_COLUMNS.filter((c) => c.role !== "done"));

    expect(result).toEqual({ ok: false, status: 400, error: expect.stringContaining("needs a column meaning Done") });
  });

  it("lets a board that already lacks a done column save another change", async () => {
    const withoutDone = DEFAULT_PROJECT_COLUMNS.filter((c) => c.role !== "done").map((c) => ({ ...c }));
    const doc = { key: "TP", columns: withoutDone, save: vi.fn() };
    projectFindOne.mockResolvedValue(doc);

    const result = await replaceColumns(db, PROJECT_ID, actor, withoutDone.map((c) => (c.id === "planned" ? { ...c, label: "Later" } : c)));

    expect(result.ok).toBe(true);
    expect(doc.save).toHaveBeenCalled();
  });

  it("replaces the columns and records the actor", async () => {
    const doc = { key: "TP", columns: DEFAULT_PROJECT_COLUMNS.map((c) => ({ ...c })), save: vi.fn() };
    projectFindOne.mockResolvedValue(doc);

    const result = await replaceColumns(db, PROJECT_ID, actor, DEFAULT_PROJECT_COLUMNS);

    expect(result.ok).toBe(true);
    expect(logProjectAudit).toHaveBeenCalledWith(db, PROJECT_ID, (actor as { _id: unknown })._id, "settings_updated", expect.stringContaining("Columns updated"));
  });
});

describe("categories", () => {
  const withCategories = (names: string[]) => {
    const doc = { key: "TP", categories: names.map((name) => ({ name, color: "#3b82f6" })), taskTemplates: [], save: vi.fn() };
    projectFindOne.mockResolvedValue(doc);
    return doc;
  };

  it("refuses a duplicate name in any case", async () => {
    withCategories(["bug"]);

    expect(await addCategory(db, PROJECT_ID, actor, { name: "BUG" })).toEqual({
      ok: false,
      status: 409,
      error: "Category already exists",
    });
  });

  const auditedBy = () => logProjectAudit.mock.calls.map((call) => String(call[2]));
  const ACTOR_ID = String((actor as { _id: unknown })._id);

  it("adds a category and records the actor", async () => {
    withCategories(["bug"]);
    projectFindOneAndUpdate.mockImplementation(async (_filter, update: { $push: { categories: { name: string } } }) => ({
      categories: [{ name: "bug" }, update.$push.categories],
    }));

    const result = await addCategory(db, PROJECT_ID, actor, { name: "design" });

    expect(result.ok && (result.data as { name: string }[]).map((c) => c.name)).toEqual(["bug", "design"]);
    expect(auditedBy()).toEqual([ACTOR_ID]);
  });

  it("recolours without a rename, recording the actor", async () => {
    const doc = withCategories(["bug", "doc"]);

    const result = await updateCategory(db, PROJECT_ID, actor, { name: "doc", color: "#000000" });

    expect(result.ok).toBe(true);
    expect(doc.categories[1].color).toBe("#000000");
    expect(doc.categories).toHaveLength(2);
    expect(doc.save).toHaveBeenCalled();
    expect(taskUpdateMany).not.toHaveBeenCalled();
    expect(auditedBy()).toEqual([ACTOR_ID]);
  });

  it("renames, recording the actor", async () => {
    const doc = withCategories(["bug", "doc"]);

    const result = await updateCategory(db, PROJECT_ID, actor, { name: "doc", newName: "docs" });

    expect(result.ok).toBe(true);
    expect(doc.categories[1].name).toBe("docs");
    expect(auditedBy()).toEqual([ACTOR_ID]);
  });

  it("deletes a category, recording the actor", async () => {
    const doc = withCategories(["bug", "doc"]);

    const result = await deleteCategory(db, PROJECT_ID, actor, "doc");

    expect(result.ok).toBe(true);
    expect(doc.categories.map((c) => c.name)).toEqual(["bug"]);
    expect(auditedBy()).toEqual([ACTOR_ID]);
  });

  it("keeps the last category", async () => {
    withCategories(["bug"]);

    expect(await deleteCategory(db, PROJECT_ID, actor, "bug")).toEqual({
      ok: false,
      status: 400,
      error: "A project must keep at least one category",
    });
  });
});

describe("custom fields", () => {
  const dropdown = () => ({
    _id: FIELD_ID,
    name: "Labels",
    fieldType: "multiselect",
    archived: false,
    options: [{ id: "a", value: "A", color: "#64748b", order: 0 }],
  });

  it("refuses an unknown field type", async () => {
    expect(await addField(db, PROJECT_ID, actor, { name: "Size", fieldType: "colour" })).toEqual({
      ok: false,
      status: 400,
      error: "Invalid field type",
    });
  });

  it("refuses to drop an option when the caller may not, asking only when one is dropped", async () => {
    projectFindOne.mockReturnValue(selectLean({ customFields: [dropdown()] }));
    const mayDropOptions = vi.fn(async () => false);

    const result = await updateField(db, PROJECT_ID, actor, FIELD_ID, { options: [] }, mayDropOptions);

    expect(result).toEqual({ ok: false, status: 403, error: expect.stringContaining("does not let you remove an option") });
    expect(mayDropOptions).toHaveBeenCalled();
    expect(projectFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("does not ask about dropping when an edit only renames and adds options", async () => {
    projectFindOne.mockReturnValue(selectLean({ customFields: [dropdown()] }));
    projectFindOneAndUpdate.mockReturnValue(lean({ customFields: [dropdown()] }));
    const mayDropOptions = vi.fn(async () => false);

    const result = await updateField(
      db,
      PROJECT_ID,
      actor,
      FIELD_ID,
      { options: [{ id: "a", value: "Renamed" }, { value: "New" }] },
      mayDropOptions
    );

    expect(result.ok).toBe(true);
    expect(mayDropOptions).not.toHaveBeenCalled();
  });

  it("answers the fields unchanged for an id that is not an ObjectId", async () => {
    projectFindOne.mockReturnValue({ select: () => Promise.resolve({ customFields: [dropdown()] }) });

    const result = await deleteField(db, PROJECT_ID, actor, "not-an-id");

    expect(result).toEqual({ ok: true, data: [dropdown()] });
    expect(projectFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("refuses an option on a field that takes none", async () => {
    projectFindOne.mockReturnValue(selectLean({ customFields: [{ ...dropdown(), fieldType: "number", options: [] }] }));

    expect(await addFieldOption(db, PROJECT_ID, actor, FIELD_ID, { value: "B" })).toEqual({
      ok: false,
      status: 400,
      error: "Only a dropdown or multiselect field has options",
    });
  });

  it("adds an option and records the actor", async () => {
    projectFindOne.mockReturnValue(selectLean({ customFields: [dropdown()] }));
    projectFindOneAndUpdate.mockReturnValue(lean({ customFields: [dropdown()] }));

    const result = await addFieldOption(db, PROJECT_ID, actor, FIELD_ID, { value: "Design" });

    expect(result.ok && result.data.option.value).toBe("Design");
    expect(logProjectAudit).toHaveBeenCalledWith(db, PROJECT_ID, (actor as { _id: unknown })._id, "settings_updated", expect.anything());
  });
});
