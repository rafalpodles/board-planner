import type { ScopedDb } from "@/lib/db-scope";
import type { Permission } from "@/lib/permissions";
import { PERMISSION_LABELS } from "@/lib/permissions";
import { columnLabelOrRefusal, effectiveColumns } from "@/lib/columns";
import { findColumn, findField } from "@/lib/mcp/board-config";
import { findOption } from "@/lib/mcp/setup-edit";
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

async function board(db: ScopedDb, projectId: string) {
  const project = await db.Project.findById(projectId).select("columns categories customFields").lean();
  return {
    columns: project?.columns ?? [],
    categories: (project?.categories ?? []) as { name: string; color?: string }[],
    fields: (project?.customFields ?? []) as unknown as ApiCustomField[],
  };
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
    if (action === "add") {
      const label = columnLabelOrRefusal(args.label);
      if ("error" in label) return refusal(label.error);
      if (!COLUMN_ROLES.includes(args.role as ColumnRole)) return refusal(`role must be one of: ${COLUMN_ROLES.join(", ")}`);
      const role = args.role as ColumnRole;
      const color = colourOf(args.color);
      return proposed(
        "column.add",
        { label: label.label, role, ...(color ? { color } : {}) },
        `Add column ${quoted(label.label)} (${ROLE_LABELS[role].label})`
      );
    }

    const { columns } = await board(db, ctx.projectId);
    const lookup = resolved(() => findColumn(text(args.column), columns));
    if ("refused" in lookup) return lookup.refused;
    const target = lookup.found;
    const named = `column ${quoted(target.label)}`;

    if (action === "rename") {
      const label = columnLabelOrRefusal(args.label);
      if ("error" in label) return refusal(label.error);
      return proposed("column.rename", { columnId: target.id, label: label.label }, `Rename ${named} to ${quoted(label.label)}`);
    }
    if (action === "update") {
      const change: Record<string, unknown> = {};
      const said: string[] = [];
      if (args.role !== undefined) {
        if (!COLUMN_ROLES.includes(args.role as ColumnRole)) return refusal(`role must be one of: ${COLUMN_ROLES.join(", ")}`);
        change.role = args.role;
        said.push(`role ${ROLE_LABELS[args.role as ColumnRole].label}`);
      }
      if (args.color !== undefined) {
        const color = colourOf(args.color);
        if (!color) return refusal("color must be #rrggbb");
        change.color = color;
        said.push(`colour ${color}`);
      }
      if (typeof args.triggersPmReview === "boolean") {
        change.triggersPmReview = args.triggersPmReview;
        said.push(args.triggersPmReview ? "asks the PM to review a task entering it" : "no PM review on entry");
      }
      if (said.length === 0) return refusal("Name what to change: role, color or triggersPmReview.");
      return proposed("column.update", { columnId: target.id, change }, `Change ${named}: ${said.join(", ")}`);
    }
    if (action === "move") {
      const count = effectiveColumns(columns).length;
      const position = Number(args.position);
      if (!Number.isInteger(position) || position < 1 || position > count) {
        return refusal(`position must be a whole number from 1 to ${count}`);
      }
      return proposed("column.move", { columnId: target.id, position }, `Move ${named} to place ${position} of ${count}`);
    }
    if (action === "remove") {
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
    if (action === "add") {
      const name = text(args.name);
      if (!name) return refusal("name is required");
      const color = colourOf(args.color);
      return proposed("category.add", { name, ...(color ? { color } : {}) }, `Add category ${quoted(name)}`);
    }
    if (action !== "update" && action !== "delete") return refusal("action must be one of: add, update, delete");

    const { categories } = await board(db, ctx.projectId);
    const wanted = text(args.category).toLowerCase();
    const found = categories.find((c) => c.name.trim().toLowerCase() === wanted);
    if (!found) return refusal(`No category ${quoted(text(args.category))}. Categories: ${categories.map((c) => c.name).join(", ") || "none"}`);

    if (action === "delete") {
      return lacking(ctx, "category.delete") ?? proposed("category.delete", { name: found.name }, `Delete category ${quoted(found.name)}`);
    }
    const newName = text(args.name);
    const color = args.color === undefined ? undefined : colourOf(args.color);
    if (args.color !== undefined && !color) return refusal("color must be #rrggbb");
    if (!newName && !color) return refusal("Name what to change: name or color.");
    const said = [newName && newName !== found.name ? `rename to ${quoted(newName)}` : "", color ? `colour ${color}` : ""].filter(Boolean);
    return proposed(
      "category.update",
      { name: found.name, ...(newName && newName !== found.name ? { newName } : {}), ...(color ? { color } : {}) },
      `Change category ${quoted(found.name)}: ${said.join(", ") || "no change"}`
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
    if (action === "add") {
      const name = text(args.name);
      if (!name) return refusal("name is required");
      if (!CUSTOM_FIELD_TYPES.includes(args.fieldType as never)) return refusal(`fieldType must be one of: ${CUSTOM_FIELD_TYPES.join(", ")}`);
      const options = Array.isArray(args.options) ? args.options.map(text).filter(Boolean) : [];
      return proposed(
        "field.add",
        { name, fieldType: args.fieldType, ...(options.length ? { options } : {}) },
        `Add field ${quoted(name)} (${args.fieldType}${options.length ? `: ${options.map(quoted).join(", ")}` : ""})`
      );
    }
    if (!["update", "delete", "add_option", "update_option", "remove_option"].includes(action as string)) {
      return refusal("action must be one of: add, update, delete, add_option, update_option, remove_option");
    }

    const { fields } = await board(db, ctx.projectId);
    const lookup = resolved(() => findField(text(args.field), fields));
    if ("refused" in lookup) return lookup.refused;
    const target = lookup.found;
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
        changes.name = newName;
        said.push(`rename to ${quoted(newName)}`);
      }
      for (const flag of FIELD_FLAGS) {
        if (typeof args[flag] === "boolean") {
          changes[flag] = args[flag];
          said.push(`${flag} ${args[flag] ? "on" : "off"}`);
        }
      }
      if (said.length === 0) return refusal(`Name what to change: name or ${FIELD_FLAGS.join(", ")}.`);
      return proposed("field.update", { fieldId, changes }, `Change ${named}: ${said.join(", ")}`);
    }

    if (!takesOptions) return refusal(`${target.name} is a ${target.fieldType} field and has no options`);
    if (action === "add_option") {
      const value = text(args.value);
      if (!value) return refusal("value is required");
      const color = colourOf(args.color);
      return proposed("option.add", { fieldId, value, ...(color ? { color } : {}) }, `Add option ${quoted(value)} to ${named}`);
    }
    const optionLookup = resolved(() => findOption(text(args.option), target));
    if ("refused" in optionLookup) return optionLookup.refused;
    const option = optionLookup.found;
    if (action === "remove_option") {
      return (
        lacking(ctx, "field.delete") ??
        proposed("option.remove", { fieldId, optionId: option.id }, `Remove option ${quoted(option.value)} from ${named}, and from every task that has it`)
      );
    }
    const value = text(args.value);
    const color = args.color === undefined ? undefined : colourOf(args.color);
    if (args.color !== undefined && !color) return refusal("color must be #rrggbb");
    if (!value && !color) return refusal("Name what to change: value or color.");
    const said = [value && value !== option.value ? `rename to ${quoted(value)}` : "", color ? `colour ${color}` : ""].filter(Boolean);
    return proposed(
      "option.update",
      { fieldId, optionId: option.id, ...(value ? { value } : {}), ...(color ? { color } : {}) },
      `Change option ${quoted(option.value)} of ${named}: ${said.join(", ") || "no change"}`
    );
  },
};

export const PROPOSAL_TOOLS: Record<string, PmTool> = {
  propose_column_change: column,
  propose_category_change: category,
  propose_field_change: field,
};
