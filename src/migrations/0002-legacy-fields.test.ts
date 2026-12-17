import { describe, it, expect, vi } from "vitest";
import { Types } from "mongoose";
import { legacyFields } from "./0002-legacy-fields";

type Field = { _id: Types.ObjectId; name: string; options?: { id: string }[] };
type Project = { _id: Types.ObjectId; components?: string[]; labels?: { _id: Types.ObjectId; name: string }[]; customFields: Field[] };
type Task = { _id: Types.ObjectId; project: Types.ObjectId; component?: string; difficulty?: string; labels?: unknown[]; customFieldValues?: Record<string, unknown> };

function fakeDb(project: Project, tasks: Task[]) {
  const query = <T>(rows: () => T) => ({ select: () => ({ lean: async () => rows() }) });
  const pushes: { filter: Record<string, unknown>; fields: Field[] }[] = [];
  const writes: { filter: Record<string, unknown>; set: Record<string, unknown> }[] = [];
  const db = {
    Project: {
      find: () => query(() => [{ ...project, customFields: [...project.customFields] }]),
      findById: () => query(() => ({ ...project, customFields: [...project.customFields] })),
      updateOne: vi.fn(async (filter: Record<string, unknown>, update: { $push: { customFields: { $each: Field[] } } }) => {
        pushes.push({ filter, fields: update.$push.customFields.$each });
        project.customFields.push(...update.$push.customFields.$each);
        return { modifiedCount: 1 };
      }),
    },
    Task: {
      find: (filter: { project: Types.ObjectId }) => query(() => tasks.filter((task) => task.project.equals(filter.project))),
      updateOne: vi.fn(async (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => {
        writes.push({ filter, set: update.$set });
        return { modifiedCount: 1 };
      }),
    },
  };
  return { db: db as never, pushes, writes, project };
}

const fieldId = (project: Project, name: string) => String(project.customFields.find((field) => field.name === name)!._id);

describe("0002-legacy-fields", () => {
  it("seeds only the fields a task still needs, and writes each value under the seeded field", async () => {
    const projectId = new Types.ObjectId();
    const task = { _id: new Types.ObjectId(), project: projectId, component: "Retired", difficulty: "M" };
    const { db, pushes, writes, project } = fakeDb({ _id: projectId, components: ["API"], customFields: [] }, [task]);

    expect(await legacyFields.up(db)).toEqual({ seededProjects: 1, filledTasks: 1, filledValues: 2, keptNewerValues: 0 });

    expect(pushes).toHaveLength(1);
    expect(pushes[0].fields.map((field) => field.name)).toEqual(["Component", "Difficulty"]);
    expect(pushes[0].fields[0].options!.map((option) => option.id)).toEqual(["API", "Retired"]);
    expect(pushes[0].filter).toEqual({
      _id: projectId,
      customFields: { $not: { $elemMatch: { name: { $in: [/^Component$/i, /^Difficulty$/i] } } } },
    });
    const component = fieldId(project, "Component");
    const difficulty = fieldId(project, "Difficulty");
    expect(writes).toEqual([
      { filter: { _id: task._id, [`customFieldValues.${component}`]: { $exists: false } }, set: { [`customFieldValues.${component}`]: "Retired" } },
      { filter: { _id: task._id, [`customFieldValues.${difficulty}`]: { $exists: false } }, set: { [`customFieldValues.${difficulty}`]: "M" } },
    ]);
  });

  it("writes labels as option ids, which are strings", async () => {
    const projectId = new Types.ObjectId();
    const label = new Types.ObjectId();
    const { db, writes, project } = fakeDb(
      { _id: projectId, labels: [{ _id: label, name: "bug" }], customFields: [] },
      [{ _id: new Types.ObjectId(), project: projectId, labels: [label] }]
    );

    await legacyFields.up(db);

    expect(writes[0].set).toEqual({ [`customFieldValues.${fieldId(project, "Labels")}`]: [String(label)] });
  });

  it("leaves a value that is already held under any field, so a renamed field gets no twin", async () => {
    const projectId = new Types.ObjectId();
    const renamed = { _id: new Types.ObjectId(), name: "Module" };
    const { db, pushes, writes } = fakeDb({ _id: projectId, customFields: [renamed] }, [
      { _id: new Types.ObjectId(), project: projectId, component: "API", customFieldValues: { [String(renamed._id)]: "API" } },
    ]);

    expect(await legacyFields.up(db)).toEqual({ seededProjects: 0, filledTasks: 0, filledValues: 0, keptNewerValues: 0 });
    expect(pushes).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("keeps a value a person set since, and counts it", async () => {
    const projectId = new Types.ObjectId();
    const difficulty = { _id: new Types.ObjectId(), name: "difficulty" };
    const { db, writes } = fakeDb({ _id: projectId, customFields: [difficulty] }, [
      { _id: new Types.ObjectId(), project: projectId, difficulty: "S", customFieldValues: { [String(difficulty._id)]: "XL" } },
    ]);

    expect(await legacyFields.up(db)).toMatchObject({ seededProjects: 0, filledValues: 0, keptNewerValues: 1 });
    expect(writes).toEqual([]);
  });

  it("does not bring back a field on a project whose tasks need nothing", async () => {
    const projectId = new Types.ObjectId();
    const { db, pushes } = fakeDb({ _id: projectId, components: ["API"], customFields: [] }, [{ _id: new Types.ObjectId(), project: projectId }]);

    expect(await legacyFields.up(db)).toEqual({ seededProjects: 0, filledTasks: 0, filledValues: 0, keptNewerValues: 0 });
    expect(pushes).toEqual([]);
  });

  it("counts only values this run wrote", async () => {
    const projectId = new Types.ObjectId();
    const { db } = fakeDb({ _id: projectId, customFields: [] }, [{ _id: new Types.ObjectId(), project: projectId, difficulty: "L" }]);
    (db as unknown as { Task: { updateOne: ReturnType<typeof vi.fn> } }).Task.updateOne.mockResolvedValueOnce({ modifiedCount: 0 });

    expect(await legacyFields.up(db)).toMatchObject({ filledTasks: 0, filledValues: 0 });
  });
});
