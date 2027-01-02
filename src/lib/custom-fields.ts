import {
  DEFAULT_OPTION_COLOR,
  ICustomField,
  ICustomFieldOption,
  OPTION_FIELD_TYPES,
} from "@/types";
import { hasControlCharacters } from "@/lib/identifiers";
import { escapeRegex } from "@/lib/escape-regex";
import { echo } from "@/lib/echo";

/** An option value reaches the PM's system prompt, and had no limit at all before BP-321 */
export const MAX_OPTION_VALUE_LENGTH = 100;

type LegacyOption = string | Partial<ICustomFieldOption>;

/**
 * A field defined before CP-211 carries plain strings. Its option `id` becomes that
 * same string, so every value already stored on a task stays valid and no task data
 * has to be rewritten. Renaming later moves `value` and leaves `id` alone.
 */
export function normalizeOptions(options: LegacyOption[] | undefined): ICustomFieldOption[] {
  return (options || []).map((option, index) => {
    if (typeof option === "string") {
      return { id: option, value: option, color: DEFAULT_OPTION_COLOR, order: index };
    }
    const value = option.value ?? option.id ?? "";
    return {
      id: option.id ?? value,
      value,
      color: option.color || DEFAULT_OPTION_COLOR,
      order: option.order ?? index,
    };
  });
}

type LegacyField = Partial<ICustomField> & {
  fieldType: ICustomField["fieldType"];
  options?: LegacyOption[];
};

export function normalizeField(field: LegacyField, index = 0): ICustomField {
  return {
    ...field,
    options: normalizeOptions(field.options),
    required: field.required ?? false,
    order: field.order ?? index,
    showOnCard: field.showOnCard ?? false,
    showInList: field.showInList ?? false,
    filterable: field.filterable ?? false,
    archived: field.archived ?? false,
  } as ICustomField;
}

export function normalizeFields(fields: unknown[] | undefined): ICustomField[] {
  return (fields || []).map((field, index) => normalizeField(field as LegacyField, index));
}

// Generic over the field shape: the same ordering serves the Mongoose documents and
// the API objects, which differ only in the type of `_id`
type Orderable = { order?: number; archived?: boolean };

/** Form order, with archived fields last so they cannot bury a live one */
export function sortedFields<T extends Orderable>(definitions: T[]): T[] {
  return [...definitions].sort((a, b) => {
    if (!!a.archived !== !!b.archived) return a.archived ? 1 : -1;
    return (a.order ?? 0) - (b.order ?? 0);
  });
}

export function activeFields<T extends Orderable>(definitions: T[]): T[] {
  return definitions.filter((f) => !f.archived);
}

export function isOptionField(field: { fieldType: ICustomField["fieldType"] }): boolean {
  return OPTION_FIELD_TYPES.includes(field.fieldType);
}

function optionIds(field: ICustomField): Set<string> {
  return new Set(normalizeOptions(field.options).map((o) => o.id));
}

export function validateCustomFieldValues(
  values: Record<string, unknown>,
  definitions: ICustomField[]
): { valid: boolean; error?: string } {
  const fieldMap = new Map(definitions.map((f) => [f._id.toString(), f]));

  for (const [key, val] of Object.entries(values)) {
    const field = fieldMap.get(key);
    if (!field) {
      return { valid: false, error: `Unknown custom field: ${key}` };
    }

    // An archived field's values are history: kept, and no longer policed
    if (field.archived) continue;
    if (val === null || val === undefined || val === "") continue;

    switch (field.fieldType) {
      case "number":
        if (typeof val !== "number" || isNaN(val)) {
          return { valid: false, error: `${field.name} must be a number` };
        }
        break;
      case "checkbox":
        if (typeof val !== "boolean") {
          return { valid: false, error: `${field.name} must be a boolean` };
        }
        break;
      case "dropdown": {
        const ids = optionIds(field);
        if (typeof val !== "string" || !ids.has(val)) {
          return { valid: false, error: `${field.name} must be one of its options` };
        }
        break;
      }
      case "multiselect": {
        const ids = optionIds(field);
        if (!Array.isArray(val) || val.some((v) => typeof v !== "string" || !ids.has(v))) {
          return { valid: false, error: `${field.name} must be a list of its options` };
        }
        break;
      }
      case "text":
      case "date":
        if (typeof val !== "string") {
          return { valid: false, error: `${field.name} must be a string` };
        }
        if (val.length > 5000) {
          return { valid: false, error: `${field.name} is too long` };
        }
        break;
    }
  }

  for (const def of definitions) {
    // Archiving beats required: a field nobody can fill must not block every save
    if (!def.required || def.archived) continue;
    const val = values[def._id.toString()];
    const empty =
      val === undefined || val === null || val === "" || (Array.isArray(val) && val.length === 0);
    if (empty) {
      return { valid: false, error: `${def.name} is required` };
    }
  }

  return { valid: true };
}

/**
 * Strip values whose field no longer exists. Archived fields are kept on purpose —
 * before CP-211, removing a definition silently wiped that value from every task on
 * its next save, which is the loss archiving exists to prevent.
 */
export function sanitizeCustomFieldValues(
  values: Record<string, unknown>,
  definitions: ICustomField[]
): Record<string, unknown> {
  const validIds = new Set(definitions.map((f) => f._id.toString()));
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(values)) {
    if (validIds.has(key)) {
      result[key] = val;
    }
  }
  return result;
}

/**
 * The option id for a value written the way a human or a model would write it, or
 * undefined when the field does not offer it. Unlike resolveFieldsByName this never
 * throws: a model's guess at an option is a suggestion, not a command.
 */
export function matchOptionValue(
  field: { options?: LegacyOption[] } | undefined,
  value: unknown
): string | undefined {
  if (!field || value === null || value === undefined || value === "") return undefined;
  const text = String(value).trim().toLowerCase();
  if (!text) return undefined;
  const options = normalizeOptions(field.options);
  const match =
    options.find((o) => o.id.toLowerCase() === text) ||
    options.find((o) => o.value.trim().toLowerCase() === text);
  return match?.id;
}

/** Options in their configured order; dropdown and multiselect both render from this */
export function orderedOptions(field: { options?: LegacyOption[] }): ICustomFieldOption[] {
  return normalizeOptions(field.options).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

export const MAX_FIELD_NAME_LENGTH = 100;

// The same rule as every other name check here, `toLowerCase()`, spelled for a query
export function sameFieldName(name: string) {
  return { $regex: `^${escapeRegex(name)}$`, $options: "i" };
}
export const MAX_OPTIONS = 100;

export function droppedOptionIds(before: LegacyOption[] | undefined, after: ICustomFieldOption[]): string[] {
  const kept = new Set(after.map((option) => option.id));
  return normalizeOptions(before)
    .map((option) => option.id)
    .filter((id) => !kept.has(id));
}

/** Takes `ids` off every task that holds one: pulled from a multiselect, unset from a dropdown */
export function optionValueRemoval(fieldId: string, fieldType: ICustomField["fieldType"], ids: string[]) {
  const path = `customFieldValues.${fieldId}`;
  const filter = { [path]: { $in: ids } };
  return fieldType === "multiselect"
    ? { filter, update: { $pull: { [path]: { $in: ids } } } }
    : { filter, update: { $unset: { [path]: "" } } };
}

function heldOptions(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  return value === undefined || value === null || value === "" ? [] : [String(value)];
}

/** Repeats on `stored` what turned `shown` into `next`, leaving every other option it holds alone */
export function withSameOptionChange(shown: unknown, next: string[], stored: unknown): string[] {
  const had = new Set(heldOptions(shown));
  const wanted = new Set(next);
  const kept = heldOptions(stored).filter((id) => wanted.has(id) || !had.has(id));
  return [...new Set([...kept, ...next.filter((id) => !had.has(id))])];
}

export type FieldChanges = Record<string, { from: unknown; to: unknown }>;

/** Per field, the options a change names whatever else the two sides hold */
export type TouchedOptions = Record<string, string[]>;

export function touchedOptions(changes: FieldChanges): TouchedOptions {
  return Object.fromEntries(
    Object.entries(changes)
      .filter(([, { to }]) => Array.isArray(to))
      .map(([id, { from, to }]) => [id, [...new Set([...heldOptions(from), ...heldOptions(to)])]])
  );
}

function optionChange(before: unknown, after: unknown[], alsoTouched: string[] = []) {
  const had = heldOptions(before);
  const has = heldOptions(after);
  const touched = new Set([...had.filter((id) => !has.includes(id)), ...has.filter((id) => !had.includes(id)), ...alsoTouched]);
  return { from: [...touched].filter((id) => !has.includes(id)), to: has.filter((id) => touched.has(id)) };
}

/** What turns `before` into `after`; a list names only the options that differ, or that `touched` says to state */
export function fieldChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  touched: TouchedOptions = {}
): FieldChanges {
  const changes: FieldChanges = {};
  for (const [id, value] of Object.entries(after)) {
    const from = before[id] ?? null;
    if (Array.isArray(value)) {
      const change = optionChange(from, value, touched[id]);
      if (change.from.length + change.to.length > 0) changes[id] = change;
    } else if (JSON.stringify(from) !== JSON.stringify(value ?? null)) {
      changes[id] = { from, to: value ?? null };
    }
  }
  return changes;
}

/** `held` with each change made to it: a list gains and loses single options, any other value is replaced */
export function applyFieldChanges(changes: FieldChanges, held: Record<string, unknown>): Record<string, unknown> {
  const changed = Object.entries(changes).map(([id, { from, to }]) => [
    id,
    Array.isArray(to) ? withSameOptionChange(from, to, held[id]) : to,
  ]);
  return { ...held, ...Object.fromEntries(changed) };
}

export function isFieldChanges(value: unknown): value is FieldChanges {
  const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  return isMap(value) && Object.values(value).every((change) => isMap(change) && "to" in change);
}

export function optionIdsDropped(existing: ICustomFieldOption[], input: unknown): boolean {
  if (!Array.isArray(input)) return false;
  const kept = new Set(
    input.map((raw) => (raw && typeof raw === "object" ? (raw as Partial<ICustomFieldOption>).id : undefined))
  );
  return existing.some((option) => !kept.has(option.id));
}

/**
 * Turns whatever the editor posted into storable options. Strings are accepted so
 * the API keeps working for older clients; each one becomes its own id, matching
 * how pre-CP-211 options migrate.
 */
export function parseOptions(
  input: unknown,
  existing: ICustomFieldOption[] = []
): { options?: ICustomFieldOption[]; error?: string } {
  if (!Array.isArray(input)) return { error: "Options must be a list" };

  const byId = new Map(existing.map((o) => [o.id, o]));
  const options: ICustomFieldOption[] = [];

  for (const [index, raw] of input.entries()) {
    const source = typeof raw === "string" ? { value: raw } : (raw as Partial<ICustomFieldOption>);
    const value = String(source?.value ?? "").trim();
    if (!value) return { error: "Every option needs a value" };
    // Both because this reaches the PM's system prompt and any member can write it (BP-321): it had
    // no length limit at all, and nothing stopped a newline starting a line of its own there.
    if (value.length > MAX_OPTION_VALUE_LENGTH) {
      return { error: `An option value must be ${MAX_OPTION_VALUE_LENGTH} characters or less` };
    }
    if (hasControlCharacters(value)) {
      return { error: "An option value cannot contain control characters" };
    }
    // Keep the id of an option that already exists, or every task loses it on rename.
    // `||` not `??`: the editor sends "" for a row the user just added, and ?? keeps
    // an empty string — which then reads as "no value" everywhere downstream, and
    // collides with the next new option on the uniqueness check.
    const id = source?.id && byId.has(source.id) ? source.id : source?.id || newOptionId(value);
    options.push({
      id,
      value,
      color: source?.color || byId.get(id)?.color || DEFAULT_OPTION_COLOR,
      order: index,
    });
  }

  if (options.length > MAX_OPTIONS) return { error: `At most ${MAX_OPTIONS} options` };
  if (new Set(options.map((o) => o.id)).size !== options.length) {
    return { error: "Options must be unique" };
  }
  if (new Set(options.map((o) => o.value.toLowerCase())).size !== options.length) {
    return { error: "Option names must be unique" };
  }
  return { options };
}

function newOptionId(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24);
  return `${slug || "opt"}-${Math.random().toString(36).slice(2, 8)}`;
}

export interface FieldBadge {
  key: string;
  label: string;
  color?: string;
}

/**
 * Badges for the fields a project marked `showOnCard`. Option-backed fields carry
 * their option's colour; the rest read as "Name: value", because a bare value on a
 * card says nothing about which field it came from.
 */
export function cardBadges(
  values: Record<string, unknown> | undefined,
  fields: { _id: string; name: string; fieldType: ICustomField["fieldType"];
            options?: LegacyOption[]; showOnCard?: boolean; archived?: boolean }[]
): FieldBadge[] {
  const badges: FieldBadge[] = [];

  for (const field of fields) {
    if (!field.showOnCard || field.archived) continue;
    const value = values?.[field._id];
    if (value === undefined || value === null || value === "") continue;

    if (field.fieldType === "dropdown" || field.fieldType === "multiselect") {
      const byId = new Map(normalizeOptions(field.options).map((o) => [o.id, o]));
      const ids = Array.isArray(value) ? (value as string[]) : [String(value)];
      for (const id of ids) {
        const option = byId.get(id);
        // An id with no option left is history, not a badge
        if (option) badges.push({ key: `${field._id}:${id}`, label: option.value, color: option.color });
      }
      continue;
    }

    if (field.fieldType === "checkbox") {
      if (value === true) badges.push({ key: field._id, label: field.name });
      continue;
    }

    badges.push({ key: field._id, label: `${field.name}: ${String(value)}` });
  }

  return badges;
}

/** Range for number and date fields, several options for a multiselect, `value` for every other type */
export interface FieldFilter {
  value?: string;
  from?: string;
  to?: string;
  values?: string[];
  mode?: "any" | "all";
}

/** The options a multiselect filter asks for; the single `value` older filters stored still counts */
export function pickedOptions(filter: FieldFilter | undefined): string[] {
  const values = Array.isArray(filter?.values)
    ? filter.values.filter((v): v is string => typeof v === "string")
    : [];
  if (values.length) return values;
  return typeof filter?.value === "string" && filter.value ? [filter.value] : [];
}

/**
 * Whether a task passes one field's filter. Ranges are inclusive and open-ended:
 * a `from` with no `to` means "at least this", which is how people read it.
 */
export function matchesFieldFilter(
  value: unknown,
  filter: FieldFilter,
  field: { fieldType: ICustomField["fieldType"] }
): boolean {
  const { value: wanted, from, to } = filter;

  if (field.fieldType === "multiselect") {
    const picked = pickedOptions(filter);
    if (picked.length === 0) return true;
    const held = Array.isArray(value) ? value : [];
    return filter.mode === "all"
      ? picked.every((id) => held.includes(id))
      : picked.some((id) => held.includes(id));
  }

  if (field.fieldType === "number" || field.fieldType === "date") {
    if (!from && !to) return true;
    if (value === undefined || value === null || value === "") return false;
    const at = field.fieldType === "number" ? Number(value) : new Date(String(value)).getTime();
    if (Number.isNaN(at)) return false;
    if (from) {
      const lower = field.fieldType === "number" ? Number(from) : new Date(from).getTime();
      if (at < lower) return false;
    }
    if (to) {
      const upper = field.fieldType === "number" ? Number(to) : new Date(to).getTime();
      if (at > upper) return false;
    }
    return true;
  }

  if (!wanted) return true;

  switch (field.fieldType) {
    case "checkbox":
      return String(!!value) === wanted;
    case "dropdown":
      return value === wanted;
    default:
      return String(value ?? "").toLowerCase().includes(wanted.toLowerCase());
  }
}

export function matchesAllFieldFilters(
  values: Record<string, unknown> | undefined,
  filters: Record<string, FieldFilter>,
  definitions: { _id: string; fieldType: ICustomField["fieldType"] }[]
): boolean {
  const byId = new Map(definitions.map((f) => [f._id, f]));
  for (const [fieldId, filter] of Object.entries(filters || {})) {
    const field = byId.get(fieldId);
    // A filter whose field vanished is stale, not a reason to hide every task
    if (!field) continue;
    if (!matchesFieldFilter(values?.[fieldId], filter, field)) return false;
  }
  return true;
}

/** A field's value as one line of text. No field name — a table header already carries it. */
export function fieldCellText(
  values: Record<string, unknown> | undefined,
  field: { _id: string; fieldType: ICustomField["fieldType"]; options?: LegacyOption[] }
): string {
  const value = values?.[field._id];
  if (value === undefined || value === null || value === "") return "";

  if (field.fieldType === "dropdown" || field.fieldType === "multiselect") {
    const byId = new Map(normalizeOptions(field.options).map((o) => [o.id, o.value]));
    const ids = Array.isArray(value) ? (value as string[]) : [String(value)];
    return ids.map((id) => byId.get(id)).filter(Boolean).join(", ");
  }
  if (field.fieldType === "checkbox") return value === true ? "Yes" : "No";
  return String(value);
}

type LabelField = {
  _id: unknown;
  fieldType: ICustomField["fieldType"];
  options?: LegacyOption[];
  archived?: boolean;
};

/** For each live multiselect, the ids of the options whose name contains the text */
export function labelMatches(
  fields: LabelField[] | undefined,
  query: string
): { fieldId: string; ids: string[] }[] {
  const wanted = query.trim().toLowerCase();
  if (!wanted) return [];
  const matches: { fieldId: string; ids: string[] }[] = [];
  for (const field of fields ?? []) {
    if (field.archived || field.fieldType !== "multiselect") continue;
    const ids = normalizeOptions(field.options)
      .filter((o) => o.value.toLowerCase().includes(wanted))
      .map((o) => o.id);
    if (ids.length) matches.push({ fieldId: String(field._id), ids });
  }
  return matches;
}

/** Whether a label of the task has a name containing the text, which is how a board's search finds one */
export function taskMatchesLabelSearch(
  values: Record<string, unknown> | undefined,
  matches: { fieldId: string; ids: string[] }[]
): boolean {
  return matches.some(({ fieldId, ids }) => {
    const held = values?.[fieldId];
    return Array.isArray(held) && held.some((id) => ids.includes(String(id)));
  });
}

/** The same test as a query, to sit among the `$or` clauses of a text search */
export function labelSearchClauses(
  fields: LabelField[] | undefined,
  query: string
): Record<string, unknown>[] {
  return labelMatches(fields, query).map(({ fieldId, ids }) => ({
    [`customFieldValues.${fieldId}`]: { $in: ids },
  }));
}

export interface FieldChange {
  name: string;
  before: string;
  after: string;
}

export type StoredFieldValues = Record<string, unknown> | Map<string, unknown> | undefined;

/**
 * Mongoose hands `customFieldValues` back as a Map on a hydrated document and as a plain
 * object on a lean read. An update returns the first and reads the second, so a diff across
 * the two sees every value as absent unless both are brought to the same shape.
 */
export function asValueRecord(values: StoredFieldValues): Record<string, unknown> {
  return values instanceof Map ? Object.fromEntries(values) : values ?? {};
}

type DiffableField = {
  _id: string | { toString(): string };
  name: string;
  fieldType: ICustomField["fieldType"];
  options?: LegacyOption[];
};

/**
 * One entry per field whose *displayed* value changed. Keyed on the field's name rather
 * than its id, and on `fieldCellText` rather than the raw value, so an entry reads
 * "Difficulty: M → L" instead of naming two ObjectIds nobody recognises. History written
 * this way survives a later rename of the field or of its options, because it stored what
 * the value said at the time rather than a pointer to what it says now.
 */
export function customFieldActivityChanges(
  before: StoredFieldValues,
  after: StoredFieldValues,
  fields: DiffableField[]
): FieldChange[] {
  const from = asValueRecord(before);
  const to = asValueRecord(after);
  const changes: FieldChange[] = [];
  for (const field of fields) {
    const resolved = { ...field, _id: String(field._id) };
    const was = displayedValue(from, resolved);
    const now = displayedValue(to, resolved);
    if (was !== now) changes.push({ name: field.name, before: was, after: now });
  }
  return changes;
}

/**
 * What the task actually shows for one field. A multiselect is stored in the order the options
 * were picked but rendered in the project's own order, so un-picking and re-picking one option
 * rewrites the array without changing anything a reader can see — and comparing the stored order
 * would log that as a change.
 */
export function displayedValue(
  values: Record<string, unknown>,
  field: DiffableField & { _id: string }
): string {
  const stored = values[field._id];

  // A checkbox nobody has touched renders as "No", exactly like one that was ticked and
  // unticked, so reading the untouched one as blank would log a change to the state it is
  // already showing.
  if (field.fieldType === "checkbox") {
    return fieldCellText({ [field._id]: stored === true }, field);
  }

  if (!Array.isArray(stored)) return fieldCellText(values, field);

  const rank = new Map(orderedOptions(field).map((option, index) => [option.id, index]));
  const inOptionOrder = [...stored].sort(
    (a, b) => (rank.get(String(a)) ?? 0) - (rank.get(String(b)) ?? 0)
  );
  return fieldCellText({ [field._id]: inOptionOrder }, field);
}

/**
 * Turns `{ "Owoce": "Apples" }` into `{ <fieldId>: <optionId> }`. An MCP client
 * knows a field by the name a human gave it, never by its id, so the generic
 * `fields` parameter is resolved here rather than at every call site.
 *
 * Throws rather than silently dropping: a caller that names a field wrong should
 * hear about it, not watch the value vanish.
 */
export function resolveFieldsByName(
  input: Record<string, unknown>,
  definitions: { _id: string; name: string; fieldType: ICustomField["fieldType"]; options?: LegacyOption[]; archived?: boolean }[]
): Record<string, unknown> {
  const byName = new Map(
    definitions.filter((f) => !f.archived).map((f) => [f.name.toLowerCase(), f])
  );
  const values: Record<string, unknown> = {};

  for (const [name, raw] of Object.entries(input || {})) {
    const field = byName.get(name.trim().toLowerCase());
    if (!field) {
      throw new Error(
        `Unknown field "${echo(name)}". Available: ${[...byName.values()].map((f) => f.name).join(", ") || "none"}`
      );
    }

    if (field.fieldType === "dropdown" || field.fieldType === "multiselect") {
      const options = normalizeOptions(field.options);
      const resolve = (value: unknown) => {
        const text = String(value).trim().toLowerCase();
        // Accept the option's own id too, so a client can round-trip what it read
        const match =
          options.find((o) => o.id.toLowerCase() === text) ||
          options.find((o) => o.value.trim().toLowerCase() === text);
        if (!match) {
          throw new Error(
            `"${echo(value)}" is not an option of ${field.name}. Available: ${options.map((o) => o.value).join(", ")}`
          );
        }
        return match.id;
      };
      values[field._id] =
        field.fieldType === "multiselect"
          ? (Array.isArray(raw) ? raw : [raw]).map(resolve)
          : resolve(raw);
      continue;
    }

    if (field.fieldType === "number") {
      const num = Number(raw);
      if (Number.isNaN(num)) throw new Error(`${field.name} must be a number`);
      values[field._id] = num;
      continue;
    }
    if (field.fieldType === "checkbox") {
      values[field._id] = raw === true || raw === "true";
      continue;
    }
    values[field._id] = String(raw);
  }

  return values;
}
