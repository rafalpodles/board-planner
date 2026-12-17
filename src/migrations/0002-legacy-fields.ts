import { Types } from "mongoose";
import type { DataMigration } from "@/lib/migrations";
import { LEGACY_FIELD_NAMES, legacyFieldSeeds, migratedValuesFor, withValuesInUse } from "@/lib/legacy-fields";
import type { ApiCustomField, ApiLabel } from "@/types";

type StoredProject = {
  _id: Types.ObjectId;
  components?: string[];
  labels?: ApiLabel[];
  customFields?: { _id: Types.ObjectId; name: string }[];
};

type StoredTask = {
  _id: Types.ObjectId;
  component?: string;
  difficulty?: string;
  labels?: unknown[];
  customFieldValues?: Record<string, unknown>;
};

type LegacyValues = { component?: string; difficulty?: string; labels?: string[] };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function notCarriedOver(task: StoredTask): LegacyValues {
  const held = Object.values(task.customFieldValues ?? {});
  const carried = (value: unknown) => held.some((stored) => same(stored, value));
  const labels = (task.labels ?? []).map(String);
  return {
    ...(task.component && !carried(task.component) ? { component: task.component } : {}),
    ...(task.difficulty && !carried(task.difficulty) ? { difficulty: task.difficulty } : {}),
    ...(labels.length > 0 && !carried(labels) ? { labels } : {}),
  };
}

export const legacyFields: DataMigration = {
  id: "0002-legacy-fields",
  phase: "after",
  async up(db) {
    const counts = { seededProjects: 0, filledTasks: 0, filledValues: 0, keptNewerValues: 0 };
    const projects = await db.Project.find({}).select("components labels customFields").lean<StoredProject[]>();

    for (const project of projects) {
      const tasks = await db.Task.find({ project: project._id })
        .select("component difficulty labels customFieldValues")
        .lean<StoredTask[]>();
      const pending = tasks
        .map((task) => ({ task, values: notCarriedOver(task) }))
        .filter(({ values }) => Object.keys(values).length > 0);
      if (pending.length === 0) continue;

      const needed = new Set<string>(pending.flatMap(({ values }) => Object.keys(values).map((key) => LEGACY_FIELD_NAMES[key as keyof LegacyValues])));
      const existing = project.customFields ?? [];
      const missing = legacyFieldSeeds(project)
        .filter((seed) => needed.has(seed.name))
        .filter((seed) => !existing.some((field) => field.name.toLowerCase() === seed.name.toLowerCase()))
        .map((seed) =>
          seed.name === LEGACY_FIELD_NAMES.component
            ? withValuesInUse(seed, pending.map(({ values }) => values.component ?? ""))
            : seed
        );
      if (missing.length > 0) {
        const seeded = await db.Project.updateOne(
          { _id: project._id, customFields: { $not: { $elemMatch: { name: { $in: missing.map((seed) => new RegExp(`^${seed.name}$`, "i")) } } } } },
          { $push: { customFields: { $each: missing.map((seed) => ({ ...seed, _id: new Types.ObjectId() })) } } }
        );
        counts.seededProjects += seeded.modifiedCount;
      }

      const current = await db.Project.findById(project._id).select("customFields").lean<StoredProject>();
      const fields = (current?.customFields ?? []).map((field) => ({ ...field, _id: String(field._id) })) as unknown as ApiCustomField[];

      for (const { task, values } of pending) {
        let filled = 0;
        for (const [fieldId, value] of Object.entries(migratedValuesFor(values, fields))) {
          if (task.customFieldValues?.[fieldId] !== undefined) {
            counts.keptNewerValues += 1;
            continue;
          }
          const written = await db.Task.updateOne(
            { _id: task._id, [`customFieldValues.${fieldId}`]: { $exists: false } },
            { $set: { [`customFieldValues.${fieldId}`]: value } }
          );
          filled += written.modifiedCount;
        }
        counts.filledValues += filled;
        if (filled > 0) counts.filledTasks += 1;
      }
    }
    return counts;
  },
};
