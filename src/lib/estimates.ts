import { ApiCustomField, ApiBoardTask } from "@/types";

export function estimateOf(task: ApiBoardTask, fieldId: string): number {
  const raw = task.customFieldValues?.[fieldId];
  if (typeof raw !== "number" && typeof raw !== "string") return 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

export function sumEstimates(tasks: ApiBoardTask[], fieldId: string): number {
  return tasks.reduce((sum, t) => sum + estimateOf(t, fieldId), 0);
}

// Rounds for display only — never feed this back into anything that stores or sums.
export function roundForDisplay(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : value;
}

type HasCustomFields = { customFields?: ApiCustomField[] | null };

export function estimateFieldName(
  project: HasCustomFields | null | undefined,
  fieldId: string
): string {
  return project?.customFields?.find((f) => f._id === fieldId)?.name ?? "";
}

type HasEstimateField = HasCustomFields & { estimateFieldId?: string | null };

// Mirrors the PUT /api/projects/:id validation (estimateFieldId must name a numeric,
// non-archived field): a designation that no longer resolves — the field was deleted or
// archived outside that route, e.g. by a migration or a direct database edit — must read
// exactly like no designation at all, not like a designation with a zero total.
export function resolveEstimateField(
  project: HasEstimateField | null | undefined
): ApiCustomField | undefined {
  const fieldId = project?.estimateFieldId || "";
  if (!fieldId) return undefined;
  return project?.customFields?.find(
    (f) => f._id === fieldId && f.fieldType === "number" && !f.archived
  );
}
