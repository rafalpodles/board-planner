import { describe, it, expect, vi } from "vitest";
import { Types } from "mongoose";
import { legacyFields } from "./0002-legacy-fields";

type Field = { _id: Types.ObjectId; name: string; options: { id: string }[] };
type Task = { _id: Types.ObjectId; component?: string; difficulty?: string; labels?: unknown[]; customFieldValues?: Record<string, unknown> };
type Edit = { task: Types.ObjectId; field: string };

const LABEL = new Types.ObjectId();
const difficulty = (): Field => ({ _id: new Types.ObjectId(), name: "Difficulty", options: ["S", "M", "L", "XL"].map((id) => ({ id })) });
const component = (): Field => ({ _id: new Types.ObjectId(), name: "Component", options: [{ id: "API" }] });
const labels = (): Field => ({ _id: new Types.ObjectId(), name: "Labels", options: [{ id: String(LABEL) }] });

function fakeDb(fields: Field[], tasks: Task[], edits: Edit[] = []) {
  const selects: string[] = [];
  const writes: { filter: Record<string, unknown>; set: Record<string, unknown> }[] = [];
  const pick = (row: Record<string, unknown>, paths: string) =>
    Object.fromEntries(Object.entries(row).filter(([key]) => key === "_id" || paths.split(" ").includes(key)));
  const query = (rows: Record<string, unknown>[]) => ({
    select: (paths: string) => {
      selects.push(paths);
      return { lean: async () => rows.map((row) => pick(row, paths)) };
    },
  });
  const updateOne = vi.fn(async (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => {
    writes.push({ filter, set: update.$set });
    return { modifiedCount: 1 };
  });
  const db = {
    Project: { find: () => query([{ _id: new Types.ObjectId(), customFields: fields }]) },
    Task: { find: () => query(tasks as Record<string, unknown>[]), updateOne },
    ActivityLog: {
      exists: vi.fn(async (filter: Record<string, unknown> & { task: Types.ObjectId; field: RegExp }) =>
        edits.some((edit) =>
          edit.task.equals(filter.task) &&
          filter.field.test(edit.field) &&
          Object.keys(filter).every((key) => key === "task" || key === "field" || key === "organisation")
        )
          ? { _id: 1 }
          : null
      ),
    },
  };
  return { db: db as never, writes, selects, updateOne };
}

describe("0002-legacy-fields", () => {
  it("writes every legacy value under the project's field of that name, labels as option ids", async () => {
    const [d, c, l] = [difficulty(), component(), labels()];
    const task = { _id: new Types.ObjectId(), difficulty: "M", component: "API", labels: [LABEL] };
    const { db, writes } = fakeDb([d, c, l], [task]);

    expect(await legacyFields.up(db)).toEqual({ filledValues: 3, filledTasks: 1, noField: 0, notAnOption: 0, holdsAnotherValue: 0, editedInHistory: 0 });
    expect(writes).toEqual([
      { filter: { _id: task._id, [`customFieldValues.${c._id}`]: { $exists: false } }, set: { [`customFieldValues.${c._id}`]: "API" } },
      { filter: { _id: task._id, [`customFieldValues.${d._id}`]: { $exists: false } }, set: { [`customFieldValues.${d._id}`]: "M" } },
      { filter: { _id: task._id, [`customFieldValues.${l._id}`]: { $exists: false } }, set: { [`customFieldValues.${l._id}`]: [String(LABEL)] } },
    ]);
  });

  it("reads the legacy columns and the field definitions it needs", async () => {
    const { db, selects } = fakeDb([difficulty()], []);
    await legacyFields.up(db);
    expect(selects[0]).toBe("customFields");
    expect(selects[1].split(" ").sort()).toEqual(["component", "customFieldValues", "difficulty", "labels"]);
  });

  it("does not bring back a field the project deleted", async () => {
    const { db, writes } = fakeDb([component()], [{ _id: new Types.ObjectId(), difficulty: "M" }]);

    expect(await legacyFields.up(db)).toMatchObject({ filledValues: 0, noField: 1 });
    expect(writes).toEqual([]);
  });

  it("does not fill a field a person archived", async () => {
    const { db, writes } = fakeDb([{ ...difficulty(), archived: true } as Field], [{ _id: new Types.ObjectId(), difficulty: "M" }]);

    expect(await legacyFields.up(db)).toMatchObject({ filledValues: 0, noField: 1 });
    expect(writes).toEqual([]);
  });

  it("does not write back a value a person cleared, which their task history records under the field's name", async () => {
    const d = difficulty();
    const task = { _id: new Types.ObjectId(), difficulty: "M", customFieldValues: {} };
    const { db, writes } = fakeDb([d], [task], [{ task: task._id, field: "difficulty" }]);

    expect(await legacyFields.up(db)).toMatchObject({ filledValues: 0, editedInHistory: 1 });
    expect(writes).toEqual([]);
  });

  it("keeps a value a person set since", async () => {
    const d = difficulty();
    const { db, writes } = fakeDb([d], [{ _id: new Types.ObjectId(), difficulty: "S", customFieldValues: { [String(d._id)]: "XL" } }]);

    expect(await legacyFields.up(db)).toMatchObject({ filledValues: 0, holdsAnotherValue: 1 });
    expect(writes).toEqual([]);
  });

  it("does not write back an option the project removed", async () => {
    const { db, writes } = fakeDb([component()], [{ _id: new Types.ObjectId(), component: "Retired" }]);

    expect(await legacyFields.up(db)).toMatchObject({ filledValues: 0, notAnOption: 1 });
    expect(writes).toEqual([]);
  });

  it("treats a value already held under any field as carried over, so a renamed field is left alone", async () => {
    const renamed = { ...difficulty(), name: "Size" };
    const { db, writes } = fakeDb([renamed], [{ _id: new Types.ObjectId(), difficulty: "M", customFieldValues: { [String(renamed._id)]: "M" } }]);

    expect(await legacyFields.up(db)).toEqual({ filledValues: 0, filledTasks: 0, noField: 0, notAnOption: 0, holdsAnotherValue: 0, editedInHistory: 0 });
    expect(writes).toEqual([]);
  });

  it("counts only values this run wrote", async () => {
    const { db, updateOne } = fakeDb([difficulty()], [{ _id: new Types.ObjectId(), difficulty: "L" }]);
    updateOne.mockResolvedValueOnce({ modifiedCount: 0 });

    expect(await legacyFields.up(db)).toMatchObject({ filledTasks: 0, filledValues: 0 });
  });
});
