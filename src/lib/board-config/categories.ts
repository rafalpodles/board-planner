import type { ScopedDb } from "@/lib/db-scope";
import type { IdentifiedSubject } from "@/lib/grants";
// A category name lands in the PM's SYSTEM prompt, and any member can write one (BP-321)
import { CATEGORY_NAME_MAX_LENGTH, hasControlCharacters, MAX_CATEGORIES } from "@/lib/identifiers";
import { columnFor } from "@/lib/columns";
import { logProjectAudit } from "@/lib/projectAudit";
import type { ColumnEditor } from "./columns";
import { refused, type ConfigResult } from "./result";

export async function addCategory(
  db: ScopedDb,
  projectId: string,
  actor: IdentifiedSubject,
  input: { name?: unknown; color?: unknown }
): Promise<ConfigResult<unknown>> {
  const { name, color } = input ?? {};
  if (!name || typeof name !== "string" || !name.trim() || name.trim().length > CATEGORY_NAME_MAX_LENGTH) {
    return refused(`Category name is required (max ${CATEGORY_NAME_MAX_LENGTH} chars)`, 400);
  }
  if (hasControlCharacters(name)) return refused("Category name cannot contain control characters", 400);

  const project = await db.Project.findById(projectId);
  if (!project) return refused("Project not found", 404);

  const categories = project.categories || [];
  if (categories.some((c) => c.name.toLowerCase() === name.trim().toLowerCase())) {
    return refused("Category already exists", 409);
  }

  // The ceiling goes in the write's own filter, not in a count read against the document above:
  // every concurrent racer sees the same pre-write length, so a check up there bounds nothing.
  // This is the only operation that grows the array, so bounding it bounds the array (BP-716).
  // The push is atomic for the same reason the webhook writers are (BP-407) — it no longer
  // re-sends the whole array, which would clobber a rename landing at the same moment.
  const added = await db.Project.findOneAndUpdate(
    { _id: projectId, [`categories.${MAX_CATEGORIES - 1}`]: { $exists: false } },
    { $push: { categories: { name: name.trim(), color: color || "#3b82f6" } } },
    { returnDocument: "after" }
  );
  if (!added) {
    // The project was read a moment ago, so ordinarily a miss here is the ceiling — but it can
    // also mean the project was deleted in between, and the two answer differently (BP-719).
    if (await db.Project.exists({ _id: projectId })) {
      return refused(`A project may have at most ${MAX_CATEGORIES} categories`, 400);
    }
    return refused("Project not found", 404);
  }

  logProjectAudit(db, projectId, actor._id, "settings_updated", `Category added: ${name.trim()}`);

  return { ok: true, data: added.categories };
}

export async function updateCategory(
  db: ScopedDb,
  projectId: string,
  actor: ColumnEditor,
  input: { name?: unknown; newName?: unknown; color?: unknown }
): Promise<ConfigResult<unknown>> {
  const { name, newName, color } = input ?? {};
  if (!name || typeof name !== "string") return refused("name is required", 400);

  const renaming = typeof newName === "string" && newName.trim() && newName.trim() !== name;
  const target = renaming ? (newName as string).trim() : name;
  if (renaming && target.length > CATEGORY_NAME_MAX_LENGTH) {
    return refused(`Category name is too long (max ${CATEGORY_NAME_MAX_LENGTH} chars)`, 400);
  }
  if (renaming && hasControlCharacters(target)) {
    return refused("Category name cannot contain control characters", 400);
  }

  const project = await db.Project.findById(projectId);
  if (!project) return refused("Project not found", 404);

  const categories = project.categories || [];
  const current = categories.find((c) => c.name === name);
  if (!current) return refused("Category not found", 404);
  // Nothing here can tell this request's own half-finished rename from somebody else's
  // category, and guessing wrong merges two categories and destroys one. Refuse. A
  // failure part-way leaves a spare category to delete by hand, which is recoverable.
  if (renaming && categories.some((c) => c.name !== name && c.name.toLowerCase() === target.toLowerCase())) {
    return refused("Category already exists", 409);
  }

  // The old name, added again, would be a category the rule no longer names
  const rule = renaming && actor.viaMachineCredential ? (project.columnRules ?? []).find((one) => one.categories.includes(name)) : undefined;
  if (rule) {
    const column = columnFor(project, rule.column)?.label ?? rule.column;
    return refused(`Category "${name}" is named by a rule of the column "${column}", so a token or connection may not rename it. A person does it in the app.`, 403);
  }

  if (!renaming) {
    if (color) current.color = color as string;
    await project.save();
    logProjectAudit(db, projectId, actor._id, "settings_updated", `Category recoloured: ${name}`);
    return { ok: true, data: project.categories };
  }

  // Tasks store the category by name and are validated against this list, so a rename
  // that is not carried across them does not orphan those tasks quietly — it makes them
  // fail to save. There are no transactions here, so the rename runs through a state
  // where BOTH names are valid: whichever write fails, every task still holds a name the
  // project offers, and re-running the request finishes the job.
  categories.push({
    name: target,
    color: color || current.color,
  } as (typeof categories)[number]);
  project.categories = categories;
  // A rule names its categories too, and both names while both are in use, or a task renamed first would
  // be outside it for a moment
  const ruled = (project.columnRules ?? []).filter((rule) => rule.categories.includes(name));
  for (const rule of ruled) rule.categories = [...rule.categories, target];
  await project.save();

  await db.Task.updateMany({ project: projectId, category: name }, { $set: { category: target } });

  project.categories = (project.categories || []).filter((c) => c.name !== name);
  for (const template of project.taskTemplates || []) {
    if (template.category === name) template.category = target;
  }
  for (const rule of ruled) rule.categories = rule.categories.filter((c) => c !== name);
  await project.save();

  logProjectAudit(db, projectId, actor._id, "settings_updated", `Category renamed: ${name} → ${target}`);

  return { ok: true, data: project.categories };
}

export async function deleteCategory(
  db: ScopedDb,
  projectId: string,
  actor: IdentifiedSubject,
  name: unknown
): Promise<ConfigResult<unknown>> {
  if (!name || typeof name !== "string") return refused("name is required", 400);

  const project = await db.Project.findById(projectId);
  if (!project) return refused("Project not found", 404);

  const categories = project.categories || [];
  const removed = categories.find((c) => c.name === name);
  if (!removed) return refused("Category not found", 404);
  if (categories.length === 1) return refused("A project must keep at least one category", 400);

  // Taken off the rule with it, the same name added again would be a category the rule no longer covers
  const rule = (project.columnRules ?? []).find((one) => one.categories.includes(name));
  if (rule) {
    const column = columnFor(project, rule.column)?.label ?? rule.column;
    return refused(`Category "${name}" is named by a rule of the column "${column}". Take it out of the rule first.`, 400);
  }

  const inUse = await db.Task.find({ project: projectId, category: name })
    .select("taskNumber")
    .sort({ taskNumber: 1 })
    .limit(11);
  if (inUse.length > 0) {
    const keys = inUse.slice(0, 10).map((t) => `${project.key}-${t.taskNumber}`);
    const suffix = inUse.length > 10 ? " and more" : "";
    return refused(`Category "${name}" is still used by ${keys.join(", ")}${suffix}`, 400);
  }

  project.categories = categories.filter((c) => c.name !== name);
  await project.save();

  logProjectAudit(db, projectId, actor._id, "settings_updated", `Category removed: ${name}`);

  return { ok: true, data: project.categories };
}
