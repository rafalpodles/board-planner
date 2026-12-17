import type { Types } from "mongoose";
import type { DataMigration } from "@/lib/migrations";
import { LEGACY_FIELD_NAMES, findLegacyField, type LegacyFieldKey } from "@/lib/legacy-fields";

type StoredField = { _id: Types.ObjectId; name: string; archived?: boolean; options?: { id: string }[] };
type StoredProject = { _id: Types.ObjectId; customFields?: StoredField[] };
type StoredTask = {
  _id: Types.ObjectId;
  component?: string;
  difficulty?: string;
  labels?: unknown[];
  customFieldValues?: Record<string, unknown>;
};

const KEYS = Object.keys(LEGACY_FIELD_NAMES) as LegacyFieldKey[];

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function offered(field: StoredField, value: unknown): boolean {
  const ids = new Set((field.options ?? []).map((option) => String(option.id)));
  return (Array.isArray(value) ? value : [value]).every((id) => ids.has(String(id)));
}

function legacyValue(task: StoredTask, key: LegacyFieldKey): unknown {
  if (key === "labels") return (task.labels ?? []).length > 0 ? task.labels!.map(String) : undefined;
  return task[key] || undefined;
}

export const legacyFields: DataMigration = {
  id: "0002-legacy-fields",
  phase: "after",
  async up(db) {
    const counts = { filledValues: 0, filledTasks: 0, noField: 0, notAnOption: 0, holdsAnotherValue: 0, editedInHistory: 0 };
    const projects = await db.Project.find({}).select("customFields").lean<StoredProject[]>();

    for (const project of projects) {
      const tasks = await db.Task.find({ project: project._id })
        .select("component difficulty labels customFieldValues")
        .lean<StoredTask[]>();

      for (const task of tasks) {
        const held = Object.values(task.customFieldValues ?? {});
        const pending = KEYS.flatMap((key) => {
          const value = legacyValue(task, key);
          return value === undefined || held.some((stored) => same(stored, value)) ? [] : [{ key, value }];
        });
        if (pending.length === 0) continue;

        let filled = 0;
        for (const { key, value } of pending) {
          const field = findLegacyField(project.customFields, key);
          if (!field || field.archived) {
            counts.noField += 1;
            continue;
          }
          if (!offered(field, value)) {
            counts.notAnOption += 1;
            continue;
          }
          const fieldId = String(field._id);
          if (task.customFieldValues?.[fieldId] !== undefined) {
            counts.holdsAnotherValue += 1;
            continue;
          }
          const edited = await db.ActivityLog.exists({ task: task._id, field: new RegExp(`^${escape(field.name)}$`, "i") });
          if (edited) {
            counts.editedInHistory += 1;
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
