/**
 * BP-1159: take off every task the ids of dropdown and multiselect options that its field no longer
 * has. Removing an option left its id on the tasks that held it until BP-1159.
 *
 * Usage (a dry run is the default):
 *   MONGODB_URI=... npx tsx scripts/strip-removed-option-values.ts
 *   MONGODB_URI=... npx tsx scripts/strip-removed-option-values.ts --apply
 *
 * Against production, through a tunnel: see scripts/cleanup-orphan-grants.ts. Safe to re-run.
 */
import mongoose from "mongoose";
import { resolveUri, dbName } from "./mongo-uri";
import { normalizeOptions, optionValueRemoval } from "../src/lib/custom-fields";
import type { ICustomField } from "../src/types";

const APPLY = process.argv.includes("--apply");

async function main() {
  const { uri, source } = resolveUri();
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, ...(dbName() ? { dbName: dbName() } : {}) });
  const db = mongoose.connection.db;
  if (!db) throw new Error("No database handle");
  console.log(`Connected via ${source} to database "${db.databaseName}"${APPLY ? "" : " (dry run)"}`);

  const projects = db.collection("projects").find({}, { projection: { key: 1, customFields: 1 } });
  let total = 0;
  for await (const project of projects) {
    for (const field of (project.customFields ?? []) as ICustomField[]) {
      if (field.fieldType !== "dropdown" && field.fieldType !== "multiselect") continue;
      const fieldId = String(field._id);
      const kept = new Set(normalizeOptions(field.options).map((option) => option.id));
      const held = await db.collection("tasks").distinct(`customFieldValues.${fieldId}`, { project: project._id });
      const stale = held.filter((value): value is string => typeof value === "string" && value !== "" && !kept.has(value));
      if (stale.length === 0) continue;

      const { filter, update } = optionValueRemoval(fieldId, field.fieldType, stale);
      const tasks = await db.collection("tasks").countDocuments({ project: project._id, ...filter });
      total += tasks;
      console.log(`${project.key} · ${field.name}: ${stale.join(", ")} on ${tasks} task(s)`);
      if (APPLY) await db.collection("tasks").updateMany({ project: project._id, ...filter }, update as mongoose.mongo.UpdateFilter<mongoose.mongo.Document>);
    }
  }

  console.log(APPLY ? `\nRemoved from ${total} task(s).` : `\n${total} task(s) affected. Re-run with --apply to remove them.`);
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
