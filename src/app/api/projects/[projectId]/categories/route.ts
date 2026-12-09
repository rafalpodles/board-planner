import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
// A category name lands in the PM's SYSTEM prompt, and any member can write one (BP-321)
import {
  CATEGORY_NAME_MAX_LENGTH,
  hasControlCharacters,
  MAX_CATEGORIES,
} from "@/lib/identifiers";
import { withProjectPermission } from "@/lib/middleware";
import { logProjectAudit } from "@/lib/projectAudit";

export const POST = withProjectPermission("category.edit", async (request, { params, user, db }) => {
  const { projectId } = await params;
  await connectDB();

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const { name, color } = read.value;
  if (
    !name ||
    typeof name !== "string" ||
    !name.trim() ||
    name.trim().length > CATEGORY_NAME_MAX_LENGTH
  ) {
    return NextResponse.json(
      { error: `Category name is required (max ${CATEGORY_NAME_MAX_LENGTH} chars)` },
      { status: 400 }
    );
  }
  if (hasControlCharacters(name)) {
    return NextResponse.json(
      { error: "Category name cannot contain control characters" },
      { status: 400 }
    );
  }

  const project = await db.Project.findById(projectId);
  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  const categories = project.categories || [];
  if (categories.some((c) => c.name.toLowerCase() === name.trim().toLowerCase())) {
    return NextResponse.json({ error: "Category already exists" }, { status: 409 });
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
      return NextResponse.json(
        { error: `A project may have at most ${MAX_CATEGORIES} categories` },
        { status: 400 }
      );
    }
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  logProjectAudit(db, projectId, user._id, "settings_updated", `Category added: ${name.trim()}`);

  return NextResponse.json(added.categories, { status: 201 });
});

export const PATCH = withProjectPermission("category.edit", async (request, { params, user, db }) => {
  const { projectId } = await params;
  await connectDB();

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const { name, newName, color } = read.value;
  if (!name || typeof name !== "string") {
    return NextResponse.json({ error: "name is required" }, { status: 400 });
  }

  const renaming = typeof newName === "string" && newName.trim() && newName.trim() !== name;
  const target = renaming ? newName.trim() : name;
  if (renaming && target.length > CATEGORY_NAME_MAX_LENGTH) {
    return NextResponse.json(
      { error: `Category name is too long (max ${CATEGORY_NAME_MAX_LENGTH} chars)` },
      { status: 400 }
    );
  }
  if (renaming && hasControlCharacters(target)) {
    return NextResponse.json(
      { error: "Category name cannot contain control characters" },
      { status: 400 }
    );
  }

  const project = await db.Project.findById(projectId);
  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  const categories = project.categories || [];
  const current = categories.find((c) => c.name === name);
  if (!current) {
    return NextResponse.json({ error: "Category not found" }, { status: 404 });
  }
  // Nothing here can tell this request's own half-finished rename from somebody else's
  // category, and guessing wrong merges two categories and destroys one. Refuse. A
  // failure part-way leaves a spare category to delete by hand, which is recoverable.
  if (
    renaming &&
    categories.some((c) => c.name !== name && c.name.toLowerCase() === target.toLowerCase())
  ) {
    return NextResponse.json({ error: "Category already exists" }, { status: 409 });
  }

  if (!renaming) {
    if (color) current.color = color;
    await project.save();
    logProjectAudit(db, projectId, user._id, "settings_updated", `Category recoloured: ${name}`);
    return NextResponse.json(project.categories);
  }

  // Tasks store the category by name and are validated against this list, so a rename
  // that is not carried across them does not orphan those tasks quietly — it makes them
  // fail to save. There are no transactions here, so the rename runs through a state
  // where BOTH names are valid: whichever write fails, every task still holds a name the
  // project offers, and re-running the request finishes the job.
  categories.push({
    name: target,
    color: color || current.color,
  } as typeof categories[number]);
  project.categories = categories;
  await project.save();

  await db.Task.updateMany({ project: projectId, category: name }, { $set: { category: target } });

  project.categories = (project.categories || []).filter((c) => c.name !== name);
  for (const template of project.taskTemplates || []) {
    if (template.category === name) template.category = target;
  }
  await project.save();

  logProjectAudit(db, projectId, user._id, "settings_updated", `Category renamed: ${name} → ${target}`);

  return NextResponse.json(project.categories);
});

export const DELETE = withProjectPermission("category.delete", async (request, { params, user, db }) => {
  const { projectId } = await params;
  await connectDB();

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const { name } = read.value;
  if (!name || typeof name !== "string") {
    return NextResponse.json({ error: "name is required" }, { status: 400 });
  }

  const project = await db.Project.findById(projectId);
  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  const categories = project.categories || [];
  const removed = categories.find((c) => c.name === name);
  if (!removed) {
    return NextResponse.json({ error: "Category not found" }, { status: 404 });
  }
  if (categories.length === 1) {
    return NextResponse.json(
      { error: "A project must keep at least one category" },
      { status: 400 }
    );
  }

  const inUse = await db.Task.find({ project: projectId, category: name })
    .select("taskNumber")
    .sort({ taskNumber: 1 })
    .limit(11);
  if (inUse.length > 0) {
    const keys = inUse.slice(0, 10).map((t) => `${project.key}-${t.taskNumber}`);
    const suffix = inUse.length > 10 ? " and more" : "";
    return NextResponse.json(
      { error: `Category "${name}" is still used by ${keys.join(", ")}${suffix}` },
      { status: 400 }
    );
  }

  project.categories = categories.filter((c) => c.name !== name);
  await project.save();

  logProjectAudit(db, projectId, user._id, "settings_updated", `Category removed: ${name}`);

  return NextResponse.json(project.categories);
});
