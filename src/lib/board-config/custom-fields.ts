import type { ScopedDb } from "@/lib/db-scope";
import type { ICustomFieldOption } from "@/types";
import { CUSTOM_FIELD_TYPES, CustomFieldType } from "@/types";
import type { IdentifiedSubject } from "@/lib/grants";
import { logProjectAudit } from "@/lib/projectAudit";
import { hasControlCharacters } from "@/lib/identifiers";
import { customFieldChanges } from "@/lib/settings-audit";
import { projectWriteImages } from "@/lib/project-write-images";
import { canonicalObjectId } from "@/lib/object-id";
import {
  droppedOptionIds,
  isOptionField,
  MAX_FIELD_NAME_LENGTH,
  MAX_OPTIONS,
  normalizeOptions,
  optionIdsDropped,
  optionValueRemoval,
  parseOptions,
  sameFieldName,
} from "@/lib/custom-fields";
import { refused, type ConfigResult } from "./result";

export const MAX_FIELDS = 50;

const FLAGS = ["required", "showOnCard", "showInList", "filterable", "archived"] as const;

// Only while it still points at this field when the write runs
async function clearEstimateField(db: ScopedDb, projectId: string, fieldId: string): Promise<boolean> {
  const cleared = await db.Project.updateOne(
    { _id: projectId, estimateFieldId: fieldId },
    { $set: { estimateFieldId: "" } }
  );
  return cleared.modifiedCount > 0;
}

export async function addField(
  db: ScopedDb,
  projectId: string,
  actor: IdentifiedSubject,
  input: Record<string, unknown>
): Promise<ConfigResult<unknown>> {
  const { name, fieldType, options, required: isRequired, showOnCard, showInList, filterable } = input ?? {};

  if (!name || typeof name !== "string" || !name.trim()) return refused("Field name is required", 400);
  if (name.trim().length > MAX_FIELD_NAME_LENGTH) {
    return refused(`Field name must be ${MAX_FIELD_NAME_LENGTH} characters or less`, 400);
  }
  if (hasControlCharacters(name)) return refused("Field name cannot contain control characters", 400);
  if (!fieldType || !CUSTOM_FIELD_TYPES.includes(fieldType as CustomFieldType)) {
    return refused("Invalid field type", 400);
  }

  let parsedOptions: ReturnType<typeof parseOptions>["options"] = [];
  if (isOptionField({ fieldType: fieldType as CustomFieldType })) {
    if (!Array.isArray(options) || options.length === 0) {
      return refused("This field type needs at least one option", 400);
    }
    const parsed = parseOptions(options);
    if (parsed.error) return refused(parsed.error, 400);
    parsedOptions = parsed.options;
  }

  const project = await db.Project.findById(projectId);
  if (!project) return refused("Project not found", 404);

  const fields = project.customFields || [];
  if (fields.some((f) => f.name.toLowerCase() === name.trim().toLowerCase())) {
    return refused("Field with this name already exists", 409);
  }

  // The ceiling goes in the write's own filter, not in a count read against the document
  // above: every concurrent racer sees the same pre-write length, so a check up there
  // bounds nothing — the same fix already applied to the webhook writers (BP-719).
  // The name as well: the check above read the list, and another add may have taken it since
  const updated = await db.Project.findOneAndUpdate(
    {
      _id: projectId,
      [`customFields.${MAX_FIELDS - 1}`]: { $exists: false },
      customFields: { $not: { $elemMatch: { name: sameFieldName(name.trim()) } } },
    },
    {
      $push: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        customFields: {
          name: name.trim(),
          fieldType,
          options: parsedOptions,
          required: !!isRequired,
          // A new field lands at the end of the form rather than jumping to the top
          order: fields.length,
          showOnCard: !!showOnCard,
          showInList: !!showInList,
          filterable: !!filterable,
          archived: false,
        } as any,
      },
    },
    { returnDocument: "after" }
  );
  if (!updated) {
    // A miss is the ceiling, the name taken since the read, or the project deleted in between,
    // and the three answer differently
    const current = await db.Project.findById(projectId).select("customFields").lean();
    if (!current) return refused("Project not found", 404);
    if ((current.customFields || []).length >= MAX_FIELDS) {
      return refused(`Maximum ${MAX_FIELDS} custom fields per project`, 400);
    }
    return refused("Field with this name already exists", 409);
  }

  logProjectAudit(db, projectId, actor._id, "settings_updated", `Custom field added: ${name.trim()} (${fieldType})`);

  return { ok: true, data: updated.customFields };
}

export async function updateField(
  db: ScopedDb,
  projectId: string,
  actor: IdentifiedSubject,
  rawFieldId: string,
  body: Record<string, unknown>,
  mayDropOptions: () => Promise<boolean>
): Promise<ConfigResult<unknown>> {
  const fieldId = canonicalObjectId(rawFieldId);
  if (!fieldId) return refused("Field not found", 404);
  const project = await db.Project.findById(projectId).select("customFields").lean();
  if (!project) return refused("Project not found", 404);

  const field = (project.customFields || []).find((f) => String(f._id) === fieldId);
  if (!field) return refused("Field not found", 404);

  const changes: Record<string, unknown> = {};
  if (body.name !== undefined) {
    const name = String(body.name).trim();
    if (!name) return refused("Field name is required", 400);
    if (name.length > MAX_FIELD_NAME_LENGTH) {
      return refused(`Field name must be ${MAX_FIELD_NAME_LENGTH} characters or less`, 400);
    }
    if (hasControlCharacters(name)) return refused("Field name cannot contain control characters", 400);
    // Only a new name is checked and written: a form re-sends the stored one on every save, and
    // writing it back would undo a rename that landed since the read
    if (name !== field.name) {
      const clash = (project.customFields || []).some(
        (f) => String(f._id) !== fieldId && f.name.toLowerCase() === name.toLowerCase()
      );
      if (clash) return refused("Field with this name already exists", 409);
      changes.name = name;
    }
  }

  // Dropping a saved option erases it from every task, like the field.delete-gated DELETE route; archiving keeps values
  if (
    body.options !== undefined &&
    isOptionField(field) &&
    optionIdsDropped(normalizeOptions(field.options), body.options) &&
    !(await mayDropOptions())
  ) {
    return refused("Your role on this board does not let you remove an option a field already has", 403);
  }

  if (body.options !== undefined && isOptionField(field)) {
    // Existing options are passed in so an edit keeps their ids, which is what
    // holds a renamed option onto every task that has it
    const parsed = parseOptions(body.options, normalizeOptions(field.options));
    if (parsed.error) return refused(parsed.error, 400);
    changes.options = parsed.options!;
  }

  for (const flag of FLAGS) {
    if (body[flag] !== undefined) changes[flag] = !!body[flag];
  }
  if (body.order !== undefined && Number.isFinite(Number(body.order))) {
    changes.order = Number(body.order);
  }

  // This field's own paths only: saving the whole list put back a field added or edited meanwhile.
  // A new name is checked in the write too, since another rename may have taken it since the read.
  const renamed = changes.name !== undefined;
  const before = await db.Project.findOneAndUpdate(
    {
      _id: projectId,
      "customFields._id": fieldId,
      ...(renamed
        ? {
            customFields: {
              $not: { $elemMatch: { _id: { $ne: fieldId }, name: sameFieldName(changes.name as string) } },
            },
          }
        : {}),
    },
    {
      $set: Object.fromEntries(Object.entries(changes).map(([key, value]) => [`customFields.$.${key}`, value])),
    },
    { returnDocument: "before" }
  ).lean();
  if (!before) {
    if (renamed) {
      const current = await db.Project.findById(projectId).select("customFields").lean();
      if ((current?.customFields || []).some((f) => String(f._id) === fieldId)) {
        return refused("Field with this name already exists", 409);
      }
    }
    return refused("Field not found", 404);
  }

  const index = before.customFields.findIndex((f) => String(f._id) === fieldId);
  const was = before.customFields[index];
  // An archived field vanishes from every picker while the designation would survive,
  // so archiving strands the pointer exactly like deleting the field does.
  const estimateCleared =
    (changes.archived ?? was.archived) === true && (await clearEstimateField(db, projectId, fieldId));

  const dropped = changes.options ? droppedOptionIds(was.options, changes.options as ICustomFieldOption[]) : [];
  if (dropped.length > 0) {
    const { filter, update } = optionValueRemoval(fieldId, was.fieldType, dropped);
    await db.Task.updateMany({ project: projectId, ...filter }, update);
  }

  const lines = customFieldChanges(was, { ...was, ...changes });
  if (estimateCleared) lines.push(`Estimate Field: ${was.name} → none`);
  if (lines.length > 0) logProjectAudit(db, projectId, actor._id, "settings_updated", lines);

  const { after } = projectWriteImages(
    before,
    Object.fromEntries(Object.entries(changes).map(([key, value]) => [`customFields.${index}.${key}`, value]))
  );
  return { ok: true, data: after.toObject().customFields };
}

export async function deleteField(
  db: ScopedDb,
  projectId: string,
  actor: IdentifiedSubject,
  rawFieldId: string
): Promise<ConfigResult<unknown>> {
  const fieldId = canonicalObjectId(rawFieldId);
  if (!fieldId) {
    const project = await db.Project.findById(projectId).select("customFields");
    if (!project) return refused("Project not found", 404);
    return { ok: true, data: project.customFields };
  }

  const before = await db.Project.findOneAndUpdate(
    { _id: projectId },
    { $pull: { customFields: { _id: fieldId } } },
    { returnDocument: "before" }
  ).lean();
  if (!before) return refused("Project not found", 404);

  const removed = (before.customFields || []).find((f) => String(f._id) === fieldId);
  const estimateCleared = await clearEstimateField(db, projectId, fieldId);

  await db.Task.updateMany({ project: projectId }, { $unset: { [`customFieldValues.${fieldId}`]: "" } });

  if (removed) {
    logProjectAudit(db, projectId, actor._id, "settings_updated", [
      `Custom field removed: ${removed.name}`,
      ...(estimateCleared ? [`Estimate Field: ${removed.name} → none`] : []),
    ]);
  }

  const { after } = projectWriteImages(before, {
    customFields: (before.customFields || []).filter((f) => f !== removed),
  });
  return { ok: true, data: after.toObject().customFields };
}

// Adds one option to the end of a dropdown or multiselect field in one update. updateField takes the
// whole list, and an editor that sends it back with one more row undoes an option added since it
// read. Nothing here can remove or reorder an option, so no task value is put at risk.
export async function addFieldOption(
  db: ScopedDb,
  projectId: string,
  actor: IdentifiedSubject,
  rawFieldId: string,
  input: { value?: unknown; color?: unknown } | null
): Promise<ConfigResult<{ option: ICustomFieldOption; field: unknown }>> {
  const fieldId = canonicalObjectId(rawFieldId);
  if (!fieldId) return refused("Field not found", 404);

  if (typeof input?.value !== "string") return refused("Every option needs a value", 400);
  const parsed = parseOptions([{ value: input.value, color: typeof input.color === "string" ? input.color : undefined }]);
  if (parsed.error) return refused(parsed.error, 400);

  const project = await db.Project.findById(projectId).select("customFields").lean();
  if (!project) return refused("Project not found", 404);
  const field = (project.customFields || []).find((f) => String(f._id) === fieldId);
  if (!field) return refused("Field not found", 404);
  if (!isOptionField(field)) return refused("Only a dropdown or multiselect field has options", 400);

  const existing = normalizeOptions(field.options);
  const option = { ...parsed.options![0], order: existing.length };
  const taken = (id: string, value: string) =>
    existing.some((o) => o.id === id || o.value.trim().toLowerCase() === value.toLowerCase());
  if (taken(option.id, option.value)) {
    return refused(`"${option.value}" is already an option of ${field.name}`, 409);
  }

  // The ceiling and the name are in the write's own filter: the read above is a snapshot, and two
  // adds racing would both pass it. A pre-CP-211 option is a bare string, so it is matched as one too
  const sameValue = sameFieldName(option.value);
  const before = await db.Project.findOneAndUpdate(
    {
      _id: projectId,
      customFields: {
        $elemMatch: {
          _id: fieldId,
          [`options.${MAX_OPTIONS - 1}`]: { $exists: false },
          $nor: [{ options: { $elemMatch: { value: sameValue } } }, { options: { $elemMatch: sameValue } }],
        },
      },
    },
    { $push: { "customFields.$.options": option } },
    { returnDocument: "before" }
  ).lean();
  if (!before) {
    const current = await db.Project.findById(projectId).select("customFields").lean();
    const now = (current?.customFields || []).find((f) => String(f._id) === fieldId);
    if (!now) return refused("Field not found", 404);
    if (normalizeOptions(now.options).length >= MAX_OPTIONS) return refused(`At most ${MAX_OPTIONS} options`, 400);
    return refused(`"${option.value}" is already an option of ${field.name}`, 409);
  }

  const was = before.customFields.find((f) => String(f._id) === fieldId)!;
  const after = { ...was, options: [...normalizeOptions(was.options), option] };
  const lines = customFieldChanges(was, after);
  if (lines.length > 0) logProjectAudit(db, projectId, actor._id, "settings_updated", lines);

  return { ok: true, data: { option, field: after } };
}
