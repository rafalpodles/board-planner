import type { ScopedDb } from "@/lib/db-scope";
import type { Permission } from "@/lib/permissions";
import { PERMISSION_LABELS } from "@/lib/permissions";
import { columnLabelOrRefusal, effectiveColumns, freeColumnId, LOAD_BEARING_ROLES, MAX_COLUMNS } from "@/lib/columns";
import { MAX_FIELDS } from "@/lib/board-config/custom-fields";
import { findColumn, findField } from "@/lib/mcp/board-config";
import { findOption } from "@/lib/mcp/setup-edit";
import { CATEGORY_NAME_MAX_LENGTH, hasControlCharacters, MAX_CATEGORIES } from "@/lib/identifiers";
import { isOptionField, MAX_FIELD_NAME_LENGTH, normalizeOptions, parseOptions } from "@/lib/custom-fields";
import { COLUMN_ROLES, CUSTOM_FIELD_TYPES, ROLE_LABELS, type ApiCustomField, type ColumnRole } from "@/types";
import type { PmTool, PmToolContext, PmToolOutcome } from "./tools";

const AWAITS_A_PERSON =
  "Nothing has changed yet. The person you are talking to sees this as a proposal in the chat and applies or dismisses it; tell them it awaits their confirmation.";

const COLOUR = /^#[0-9a-fA-F]{6}$/;
const FIELD_FLAGS = ["required", "showOnCard", "showInList", "filterable", "archived"] as const;

const quoted = (text: string) => JSON.stringify(text);
const refusal = (error: string): PmToolOutcome => ({ result: { error } });

function proposed(kind: string, args: Record<string, unknown>, summary: string): PmToolOutcome {
  return { result: { proposed: summary, note: AWAITS_A_PERSON }, proposal: { kind, args, summary } };
}

function lacking(ctx: PmToolContext, permission: Permission): PmToolOutcome | null {
  return ctx.held?.has(permission)
    ? null
    : refusal(
        `The person you are talking to cannot ${PERMISSION_LABELS[permission].toLowerCase()} on this board, so this cannot be proposed. Tell them so.`
      );
}

function resolved<T>(find: () => T): { found: T } | { refused: PmToolOutcome } {
  try {
    return { found: find() };
  } catch (err) {
    return { refused: refusal(err instanceof Error ? err.message : String(err)) };
  }
}

function colourOf(raw: unknown): string | undefined {
  return typeof raw === "string" && COLOUR.test(raw) ? raw : undefined;
}

function text(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

function badName(name: string, what: string, max: number, taken: string[]): string | null {
  if (name.length > max) return `${what} must be ${max} characters or less`;
  if (hasControlCharacters(name)) return `${what} cannot contain control characters`;
  if (taken.some((other) => other.toLowerCase() === name.toLowerCase())) return `${what} ${quoted(name)} is already taken`;
  return null;
}

function colourOrRefusal(raw: unknown): { color?: string } | { refused: PmToolOutcome } {
  if (raw === undefined) return {};
  const color = colourOf(raw);
  return color ? { color } : { refused: refusal("color must be #rrggbb") };
}

async function tasksIn(db: ScopedDb, projectId: string, filter: Record<string, unknown>): Promise<boolean> {
  return (await db.Task.findOne({ project: projectId, ...filter }).select("_id").lean()) !== null;
}

function losesLastOf(columns: { id: string; role: ColumnRole }[], leaving: { id: string; role: ColumnRole }): string | null {
  const loses = LOAD_BEARING_ROLES[leaving.role];
  if (!loses || columns.some((c) => c.id !== leaving.id && c.role === leaving.role)) return null;
  const { label } = ROLE_LABELS[leaving.role];
  return `It is the board's only column meaning ${label}; without one, ${loses}. Propose giving another column that role first.`;
}

type Column = ReturnType<typeof effectiveColumns>[number] & { proposed?: boolean };
type Category = { name: string; color?: string; proposed?: boolean };
type Field = ApiCustomField & { proposed?: boolean };

const PROPOSED_OPTION = "proposed:";
const IN_THIS_ANSWER =
  "is part of a change proposed in this same answer; propose changes to it in a later answer, once the person has applied this one.";

/** The board as it will be once the changes this answer already proposed have been applied, in order */
async function board(db: ScopedDb, ctx: PmToolContext) {
  const project = await db.Project.findById(ctx.projectId).select("columns categories customFields").lean();
  let columns: Column[] = effectiveColumns(project?.columns ?? []).map((c) => ({ ...c }));
  let categories: Category[] = ((project?.categories ?? []) as Category[]).map((c) => ({ ...c }));
  let fields: Field[] = ((project?.customFields ?? []) as unknown as Field[]).map((f) => ({ ...f, options: normalizeOptions(f.options) }));
  const field = (id: unknown) => fields.find((f) => String(f._id) === String(id));

  for (const { kind, args } of ctx.proposedSoFar ?? []) {
    const label = String(args.label ?? "");
    if (kind === "column.add") {
      const id = freeColumnId(label, columns.map((c) => c.id)) ?? label;
      columns.push({ id, label, role: args.role as ColumnRole, color: String(args.color ?? ""), order: columns.length, proposed: true } as Column);
    } else if (kind === "column.rename") {
      columns = columns.map((c) => (c.id === args.columnId ? { ...c, label } : c));
    } else if (kind === "column.update") {
      columns = columns.map((c) => (c.id === args.columnId ? { ...c, ...(args.change as object) } : c));
    } else if (kind === "column.move") {
      const moving = columns.find((c) => c.id === args.columnId);
      if (moving) {
        columns = columns.filter((c) => c !== moving);
        columns.splice(Number(args.position) - 1, 0, moving);
      }
    } else if (kind === "column.remove") {
      columns = columns.filter((c) => c.id !== args.columnId);
    } else if (kind === "category.add") {
      categories.push({ name: String(args.name), proposed: true });
    } else if (kind === "category.update" && args.newName) {
      categories = categories.map((c) => (c.name === args.name ? { ...c, name: String(args.newName), proposed: true } : c));
    } else if (kind === "category.delete") {
      categories = categories.filter((c) => c.name !== args.name);
    } else if (kind === "field.add") {
      const options = normalizeOptions((args.options as string[] | undefined) ?? []);
      fields.push({ _id: `proposed:${String(args.name)}`, name: String(args.name), fieldType: args.fieldType, options, proposed: true } as unknown as Field);
    } else if (kind === "field.update") {
      const changes = args.changes as { name?: string };
      fields = fields.map((f) => (String(f._id) === String(args.fieldId) && changes.name ? { ...f, name: changes.name } : f));
    } else if (kind === "field.delete") {
      fields = fields.filter((f) => String(f._id) !== String(args.fieldId));
    } else if (kind === "option.add") {
      const target = field(args.fieldId);
      const value = String(args.value);
      if (target) target.options = [...target.options, { id: `${PROPOSED_OPTION}${value}`, value, color: String(args.color ?? ""), order: target.options.length }];
    } else if (kind === "option.update" && args.value) {
      const target = field(args.fieldId);
      if (target) target.options = target.options.map((o) => (o.id === args.optionId ? { ...o, value: String(args.value) } : o));
    } else if (kind === "option.remove") {
      const target = field(args.fieldId);
      if (target) target.options = target.options.filter((o) => o.id !== args.optionId);
    }
  }
  columns = columns.map((c, order) => ({ ...c, order }));
  return { columns, categories, fields };
}

const column: PmTool = {
  write: true,
  proposes: true,
  permission: "column.manage",
  definition: {
    name: "propose_column_change",
    description:
      "Propose a change to the board's columns: add one, rename one, change its role, colour or whether a task entering it asks you for a review, move it, or remove it. " +
      "It does not change the board: the person you are talking to applies it from the chat. Call it once per change; changes proposed in one answer are applied together, in order.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "rename", "update", "move", "remove"] },
        column: { type: "string", description: "rename, update, move, remove: the column, by id or label" },
        label: { type: "string", description: "add: the new column's label. rename: its new label" },
        role: { type: "string", enum: [...COLUMN_ROLES], description: "add (required), update: what the column means to automation" },
        color: { type: "string", description: "add, update: #rrggbb" },
        triggersPmReview: { type: "boolean", description: "update: whether a task entering it asks you for a review" },
        position: { type: "integer", minimum: 1, description: "move: its new place, 1 for the leftmost" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  async execute(db, args, ctx) {
    const action = args.action;
    const { columns } = await board(db, ctx);
    const shown = effectiveColumns(columns);
    if (action === "add") {
      const label = columnLabelOrRefusal(args.label);
      if ("error" in label) return refusal(label.error);
      if (shown.length >= MAX_COLUMNS) return refusal(`The board already has the most columns it may, ${MAX_COLUMNS}.`);
      if (!freeColumnId(label.label, shown.map((c) => c.id))) return refusal(`A column label needs a letter or digit; ${quoted(label.label)} has none.`);
      if (!COLUMN_ROLES.includes(args.role as ColumnRole)) return refusal(`role must be one of: ${COLUMN_ROLES.join(", ")}`);
      const role = args.role as ColumnRole;
      const colour = colourOrRefusal(args.color);
      if ("refused" in colour) return colour.refused;
      const color = colour.color;
      return proposed(
        "column.add",
        { label: label.label, role, ...(color ? { color } : {}) },
        `Add column ${quoted(label.label)} (${ROLE_LABELS[role].label})`
      );
    }

    const lookup = resolved(() => findColumn(text(args.column), columns));
    if ("refused" in lookup) return lookup.refused;
    const target = lookup.found;
    if (target.proposed) return refusal(`Column ${quoted(target.label)} ${IN_THIS_ANSWER}`);
    const named = `column ${quoted(target.label)}`;

    if (action === "rename") {
      const label = columnLabelOrRefusal(args.label);
      if ("error" in label) return refusal(label.error);
      if (label.label === target.label) return refusal(`The column is already called ${quoted(target.label)}.`);
      return proposed("column.rename", { columnId: target.id, label: label.label }, `Rename ${named} to ${quoted(label.label)}`);
    }
    if (action === "update") {
      const change: Record<string, unknown> = {};
      const said: string[] = [];
      if (args.role !== undefined && args.role !== target.role) {
        if (!COLUMN_ROLES.includes(args.role as ColumnRole)) return refusal(`role must be one of: ${COLUMN_ROLES.join(", ")}`);
        const lost = losesLastOf(shown, target);
        if (lost) return refusal(lost);
        change.role = args.role;
        said.push(`role ${ROLE_LABELS[args.role as ColumnRole].label}`);
      }
      if (args.color !== undefined) {
        const color = colourOf(args.color);
        if (!color) return refusal("color must be #rrggbb");
        if (color.toLowerCase() !== target.color?.toLowerCase()) {
          change.color = color;
          said.push(`colour ${color}`);
        }
      }
      if (typeof args.triggersPmReview === "boolean" && args.triggersPmReview !== Boolean(target.triggersPmReview)) {
        change.triggersPmReview = args.triggersPmReview;
        said.push(args.triggersPmReview ? "asks the PM to review a task entering it" : "no PM review on entry");
      }
      if (said.length === 0) return refusal("Nothing would change: name a role, color or triggersPmReview the column does not already have.");
      return proposed("column.update", { columnId: target.id, change }, `Change ${named}: ${said.join(", ")}`);
    }
    if (action === "move") {
      const count = effectiveColumns(columns).length;
      const position = Number(args.position);
      if (!Number.isInteger(position) || position < 1 || position > count) {
        return refusal(`position must be a whole number from 1 to ${count}`);
      }
      if (effectiveColumns(columns)[position - 1]?.id === target.id) return refusal(`The column is already in place ${position}.`);
      return proposed("column.move", { columnId: target.id, position }, `Move ${named} to place ${position} of ${count}`);
    }
    if (action === "remove") {
      const lost = losesLastOf(shown, target);
      if (lost) return refusal(lost);
      if (await tasksIn(db, ctx.projectId, { status: target.id })) {
        return refusal(`${quoted(target.label)} still has tasks; they have to be moved out before it can be removed.`);
      }
      return proposed("column.remove", { columnId: target.id }, `Remove ${named}`);
    }
    return refusal("action must be one of: add, rename, update, move, remove");
  },
};

const category: PmTool = {
  write: true,
  proposes: true,
  permission: "category.edit",
  definition: {
    name: "propose_category_change",
    description:
      "Propose adding, renaming, recolouring or deleting a task category. It does not change the board: the person you are talking to applies it from the chat.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "update", "delete"] },
        category: { type: "string", description: "update, delete: the category's current name" },
        name: { type: "string", description: "add: the name. update: the new name" },
        color: { type: "string", description: "add, update: #rrggbb" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  async execute(db, args, ctx) {
    const action = args.action;
    if (action !== "add" && action !== "update" && action !== "delete") return refusal("action must be one of: add, update, delete");
    const { categories } = await board(db, ctx);
    const names = categories.map((c) => c.name);
    if (action === "add") {
      const name = text(args.name);
      if (!name) return refusal("name is required");
      const bad = badName(name, "A category name", CATEGORY_NAME_MAX_LENGTH, names);
      if (bad) return refusal(bad);
      if (categories.length >= MAX_CATEGORIES) return refusal(`The board already has the most categories it may, ${MAX_CATEGORIES}.`);
      const colour = colourOrRefusal(args.color);
      if ("refused" in colour) return colour.refused;
      const color = colour.color;
      return proposed("category.add", { name, ...(color ? { color } : {}) }, `Add category ${quoted(name)}`);
    }
    const wanted = text(args.category).toLowerCase();
    const found = categories.find((c) => c.name.trim().toLowerCase() === wanted);
    if (!found) return refusal(`No category ${quoted(text(args.category))}. Categories: ${categories.map((c) => c.name).join(", ") || "none"}`);
    if (found.proposed) return refusal(`Category ${quoted(found.name)} ${IN_THIS_ANSWER}`);

    if (action === "delete") {
      if (categories.length === 1) return refusal("A board must keep at least one category.");
      if (await tasksIn(db, ctx.projectId, { category: found.name })) {
        return refusal(`Tasks still use ${quoted(found.name)}; they have to be given another category before it can be deleted.`);
      }
      return lacking(ctx, "category.delete") ?? proposed("category.delete", { name: found.name }, `Delete category ${quoted(found.name)}`);
    }
    const asked = text(args.name);
    const newName = asked && asked !== found.name ? asked : "";
    if (newName) {
      const bad = badName(newName, "A category name", CATEGORY_NAME_MAX_LENGTH, names.filter((n) => n !== found.name));
      if (bad) return refusal(bad);
    }
    const colour = colourOrRefusal(args.color);
    if ("refused" in colour) return colour.refused;
    const color = colour.color && colour.color.toLowerCase() !== found.color?.toLowerCase() ? colour.color : undefined;
    if (!newName && !color) return refusal("Nothing would change: name a new name or color.");
    const said = [newName ? `rename to ${quoted(newName)}` : "", color ? `colour ${color}` : ""].filter(Boolean);
    return proposed(
      "category.update",
      { name: found.name, ...(newName ? { newName } : {}), ...(color ? { color } : {}) },
      `Change category ${quoted(found.name)}: ${said.join(", ")}`
    );
  },
};

const field: PmTool = {
  write: true,
  proposes: true,
  permission: "field.edit",
  definition: {
    name: "propose_field_change",
    description:
      "Propose a change to the project's fields (labels are a multiselect field): add, update or delete a field, or add, rename, recolour or remove one of its options. " +
      "It does not change the board: the person you are talking to applies it from the chat. Deleting a field or removing an option erases it from every task that has it.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "update", "delete", "add_option", "update_option", "remove_option"] },
        field: { type: "string", description: "Every action but add: the field, by name or id" },
        name: { type: "string", description: "add: the field's name. update: its new name" },
        fieldType: { type: "string", enum: [...CUSTOM_FIELD_TYPES], description: "add: the field's type" },
        options: { type: "array", items: { type: "string" }, description: "add, for a dropdown or multiselect: its options" },
        option: { type: "string", description: "update_option, remove_option: the option, by its value or id" },
        value: { type: "string", description: "add_option: the option. update_option: its new name" },
        color: { type: "string", description: "add_option, update_option: #rrggbb" },
        ...Object.fromEntries(FIELD_FLAGS.map((flag) => [flag, { type: "boolean", description: "update" }])),
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  async execute(db, args, ctx) {
    const action = args.action;
    if (!["add", "update", "delete", "add_option", "update_option", "remove_option"].includes(action as string)) {
      return refusal("action must be one of: add, update, delete, add_option, update_option, remove_option");
    }
    const { fields } = await board(db, ctx);
    const fieldNames = fields.map((f) => f.name);
    if (action === "add") {
      const name = text(args.name);
      if (!name) return refusal("name is required");
      const bad = badName(name, "A field name", MAX_FIELD_NAME_LENGTH, fieldNames);
      if (bad) return refusal(bad);
      if (fields.length >= MAX_FIELDS) return refusal(`The board already has the most fields it may, ${MAX_FIELDS}.`);
      if (!CUSTOM_FIELD_TYPES.includes(args.fieldType as never)) return refusal(`fieldType must be one of: ${CUSTOM_FIELD_TYPES.join(", ")}`);
      const options = Array.isArray(args.options) ? args.options.map(text) : [];
      if (isOptionField({ fieldType: args.fieldType as ApiCustomField["fieldType"] })) {
        if (options.length === 0) return refusal(`A ${args.fieldType} field needs at least one option.`);
        const parsed = parseOptions(options);
        if (parsed.error) return refusal(parsed.error);
      } else if (options.length) {
        return refusal(`A ${args.fieldType} field has no options.`);
      }
      return proposed(
        "field.add",
        { name, fieldType: args.fieldType, ...(options.length ? { options } : {}) },
        `Add field ${quoted(name)} (${args.fieldType}${options.length ? `: ${options.map(quoted).join(", ")}` : ""})`
      );
    }
    const lookup = resolved(() => findField(text(args.field), fields));
    if ("refused" in lookup) return lookup.refused;
    const target = lookup.found;
    if ((target as Field).proposed) return refusal(`Field ${quoted(target.name)} ${IN_THIS_ANSWER}`);
    const fieldId = String(target._id);
    const named = `field ${quoted(target.name)}`;
    const takesOptions = target.fieldType === "dropdown" || target.fieldType === "multiselect";

    if (action === "delete") {
      return lacking(ctx, "field.delete") ?? proposed("field.delete", { fieldId }, `Delete ${named} and every task's value in it`);
    }
    if (action === "update") {
      const changes: Record<string, unknown> = {};
      const said: string[] = [];
      const newName = text(args.name);
      if (newName && newName !== target.name) {
        const bad = badName(newName, "A field name", MAX_FIELD_NAME_LENGTH, fieldNames.filter((n) => n !== target.name));
        if (bad) return refusal(bad);
        changes.name = newName;
        said.push(`rename to ${quoted(newName)}`);
      }
      for (const flag of FIELD_FLAGS) {
        if (typeof args[flag] === "boolean" && args[flag] !== Boolean(target[flag])) {
          changes[flag] = args[flag];
          said.push(`${flag} ${args[flag] ? "on" : "off"}`);
        }
      }
      if (said.length === 0) return refusal(`Nothing would change: name a new name, or one of ${FIELD_FLAGS.join(", ")} the field does not already have.`);
      return proposed("field.update", { fieldId, changes }, `Change ${named}: ${said.join(", ")}`);
    }

    if (!takesOptions) return refusal(`${target.name} is a ${target.fieldType} field and has no options`);
    if (action === "add_option") {
      const value = text(args.value);
      if (!value) return refusal("value is required");
      const current = normalizeOptions(target.options);
      const parsed = parseOptions([...current, value], current);
      if (parsed.error) return refusal(parsed.error);
      const colour = colourOrRefusal(args.color);
      if ("refused" in colour) return colour.refused;
      const color = colour.color;
      return proposed("option.add", { fieldId, value, ...(color ? { color } : {}) }, `Add option ${quoted(value)} to ${named}`);
    }
    const optionLookup = resolved(() => findOption(text(args.option), target));
    if ("refused" in optionLookup) return optionLookup.refused;
    const option = optionLookup.found;
    if (option.id.startsWith(PROPOSED_OPTION)) return refusal(`Option ${quoted(option.value)} ${IN_THIS_ANSWER}`);
    if (action === "remove_option") {
      return (
        lacking(ctx, "field.delete") ??
        proposed("option.remove", { fieldId, optionId: option.id }, `Remove option ${quoted(option.value)} from ${named}, and from every task that has it`)
      );
    }
    const asked = text(args.value);
    const value = asked && asked !== option.value ? asked : "";
    if (value) {
      const current = normalizeOptions(target.options);
      const parsed = parseOptions(current.map((o) => (o.id === option.id ? { ...o, value } : o)), current);
      if (parsed.error) return refusal(parsed.error);
    }
    const colour = colourOrRefusal(args.color);
    if ("refused" in colour) return colour.refused;
    const color = colour.color && colour.color.toLowerCase() !== option.color?.toLowerCase() ? colour.color : undefined;
    if (!value && !color) return refusal("Nothing would change: name a new value or color.");
    const said = [value ? `rename to ${quoted(value)}` : "", color ? `colour ${color}` : ""].filter(Boolean);
    return proposed(
      "option.update",
      { fieldId, optionId: option.id, ...(value ? { value } : {}), ...(color ? { color } : {}) },
      `Change option ${quoted(option.value)} of ${named}: ${said.join(", ")}`
    );
  },
};

export const PROPOSAL_TOOLS: Record<string, PmTool> = {
  propose_column_change: column,
  propose_category_change: category,
  propose_field_change: field,
};
