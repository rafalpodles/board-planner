import { ApiCustomField, COLUMN_ROLES, ColumnRole, ROLE_LABELS, SortDir, SortField, SortKey } from "@/types";
import { AnyColumn, effectiveColumns } from "./columns";
import { ListColumnId, defaultHidden, sanitizeHidden } from "./list-columns";
import { GroupBy, sanitizeGroupBy } from "./task-grouping";
import { isActivityFilter } from "./task-activity";
import { FieldFilter, orderedOptions, pickedOptions } from "./custom-fields";

export type { FieldFilter };

export interface BoardFilterValues {
  /** Keyed by field id, so the built-in keys stay a closed set */
  fields: Record<string, FieldFilter>;
  assignee: string;
  category: string;
  priority: string;
  status: string;
  dateRange: string;
  /** Id of the epic whose children are shown */
  epic: string;
  /** One of the activity groups, or "any" of them */
  activity: string;
}

export interface PersistedBoardFilters {
  filters: BoardFilterValues;
  sortField: SortKey;
  sortDir: SortDir;
  showFilters: boolean;
  hiddenColumns: ListColumnId[];
  groupBy: GroupBy;
}

/**
 * Sentinel for "has no assignee" in the assignee filter. Not "" — that already means
 * "any assignee" — and the "@" keeps it out of reach of a real username.
 */
export const UNASSIGNED = "@none";

export const UNFILED = "@unfiled";

/** "Me" in the assignee filter, so one saved view shows each person their own tasks */
export const ME = "@me";

export const EMPTY_FILTERS: BoardFilterValues = {
  fields: {},
  assignee: "",
  category: "",
  priority: "",
  status: "",
  dateRange: "",
  epic: "",
  activity: "",
};

/** The built-in keys only — `fields` is a map and is counted separately */
export type BuiltInFilterKey = Exclude<keyof BoardFilterValues, "fields">;

export const FILTER_KEYS = Object.keys(EMPTY_FILTERS).filter(
  (k) => k !== "fields"
) as BuiltInFilterKey[];

export function isFieldFilterSet(filter: FieldFilter | undefined): boolean {
  return !!(filter?.value || filter?.from || filter?.to || filter?.values?.length);
}

/** Drops filters whose field is gone or archived, so none survives where it cannot be cleared */
export function sanitizeFieldFilters(
  raw: unknown,
  customFields: ApiCustomField[]
): Record<string, FieldFilter> {
  if (!raw || typeof raw !== "object") return {};
  const live = new Map(customFields.filter((f) => !f.archived && f.filterable).map((f) => [f._id, f]));
  const result: Record<string, FieldFilter> = {};
  for (const [id, filter] of Object.entries(raw as Record<string, FieldFilter>)) {
    const field = live.get(id);
    if (!field || !filter || typeof filter !== "object") continue;
    const kept =
      field.fieldType === "multiselect"
        ? sanitizeMultiselect(filter, field)
        : sanitizeScalar(filter);
    if (isFieldFilterSet(kept)) result[id] = kept;
  }
  return result;
}

function sanitizeScalar(filter: FieldFilter): FieldFilter {
  const kept: FieldFilter = {};
  for (const key of ["value", "from", "to"] as const) {
    if (typeof filter[key] === "string") kept[key] = filter[key];
  }
  return kept;
}

function sanitizeMultiselect(filter: FieldFilter, field: ApiCustomField): FieldFilter {
  const known = new Set(orderedOptions(field).map((o) => o.id));
  const values = [...new Set(pickedOptions(filter).filter((id) => typeof id === "string" && known.has(id)))];
  return values.length ? { values, mode: filter.mode === "all" ? "all" : "any" } : {};
}

export function statusLabel(value: string): string {
  if (value === UNFILED) return "No column";
  return ROLE_LABELS[value as ColumnRole]?.label ?? value;
}

export function statusOptions(
  columns: AnyColumn[] | null | undefined,
  tasks: { status: string }[] = []
): { value: string; label: string }[] {
  const live = effectiveColumns(columns);
  const seen = new Set<ColumnRole>();
  const options: { value: string; label: string }[] = [];
  for (const column of live) {
    if (seen.has(column.role)) continue;
    seen.add(column.role);
    options.push({ value: column.role, label: statusLabel(column.role) });
  }
  const ids = new Set(live.map((c) => c.id));
  if (tasks.some((t) => !ids.has(t.status))) {
    options.push({ value: UNFILED, label: statusLabel(UNFILED) });
  }
  return options;
}

export interface EpicOption {
  value: string;
  label: string;
  taskNumber: number;
}

type EpicSource = {
  _id: string;
  taskNumber: number;
  title: string;
  parent?: { _id: string; taskNumber: number; title: string } | null;
  relations?: { type: string }[];
};

/**
 * Every task on the board that has children: the ones carrying a `parent_of` link, and the parent
 * each child names. A sprint-scoped board holds an epic's children without the epic, and the
 * second source is what keeps that epic choosable there.
 */
export function epicOptions(tasks: EpicSource[], projectKey = ""): EpicOption[] {
  const epics = new Map<string, { taskNumber: number; title: string }>();
  for (const task of tasks) {
    if (task.parent) epics.set(task.parent._id, task.parent);
    if ((task.relations ?? []).some((r) => r.type === "parent_of")) epics.set(task._id, task);
  }
  return [...epics.entries()]
    .map(([value, epic]) => ({
      value,
      taskNumber: epic.taskNumber,
      label: `${projectKey}-${epic.taskNumber} ${epic.title}`.trim(),
    }))
    .sort((a, b) => a.taskNumber - b.taskNumber);
}

export function statusRoleMap(columns: AnyColumn[] | null | undefined): Map<string, ColumnRole> {
  return new Map(effectiveColumns(columns).map((c) => [c.id, c.role]));
}

export function matchesStatusFilter(
  status: string,
  filter: string,
  roles: Map<string, ColumnRole>
): boolean {
  if (!filter) return true;
  const role = roles.get(status);
  return role ? role === filter : filter === UNFILED;
}

const DEFAULTS: PersistedBoardFilters = {
  filters: EMPTY_FILTERS,
  sortField: "manual",
  sortDir: "asc",
  showFilters: false,
  hiddenColumns: [],
  groupBy: "",
};

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// The standalone "My tasks" toggle became filters.assignee. A stored myTasks:true
// has to carry over, or everyone using it silently loses their filter on upgrade.
export function migratePersistedFilters(
  raw: unknown,
  currentUsername?: string,
  // Passed so a hidden project-field column survives a reload, and an archived
  // field's entry is dropped instead of lingering where nobody can clear it
  customFields: ApiCustomField[] = [],
  // Undefined means "not known yet" and leaves the filter alone; a list means a name
  // outside it was renamed away and the filter has to go with it
  categories?: string[]
): PersistedBoardFilters {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULTS, hiddenColumns: defaultHidden(customFields) };
  }
  const blob = raw as Record<string, unknown>;
  const stored = (blob.filters ?? {}) as Record<string, unknown>;

  const filters = { ...EMPTY_FILTERS };
  for (const key of FILTER_KEYS) filters[key] = str(stored[key]);

  if (categories && filters.category && !categories.includes(filters.category)) {
    filters.category = "";
  }

  if (filters.status !== UNFILED && !COLUMN_ROLES.includes(filters.status as ColumnRole)) {
    filters.status = "";
  }

  if (!isActivityFilter(filters.activity)) filters.activity = "";

  // An explicit assignee is a later, more specific choice than the legacy toggle
  if (blob.myTasks === true && !filters.assignee && currentUsername) {
    filters.assignee = currentUsername;
  }

  filters.fields = sanitizeFieldFilters(
    (blob.filters as Record<string, unknown> | undefined)?.fields,
    customFields
  );

  return {
    filters,
    sortField: (str(blob.sortField) || DEFAULTS.sortField) as SortField,
    sortDir: str(blob.sortDir) === "desc" ? "desc" : "asc",
    showFilters: blob.showFilters === true,
    hiddenColumns: sanitizeHidden(blob.hiddenColumns, customFields),
    groupBy: sanitizeGroupBy(blob.groupBy, customFields),
  };
}

export function countActiveFilters(filters: BoardFilterValues): number {
  const builtIn = FILTER_KEYS.filter((key) => filters[key] !== "").length;
  const fields = Object.values(filters.fields || {}).filter(isFieldFilterSet).length;
  return builtIn + fields;
}
