import type { Permission } from "@/lib/permissions";
import type { ProposedOperation } from "./proposals";
import { COLUMN_ROLES, ROLE_LABELS, type ColumnRole } from "@/types";
import { columnLabelOrRefusal } from "@/lib/columns";
import { Types } from "mongoose";
import { PRIORITIES } from "@/types";
import { resolveFieldsByName } from "@/lib/custom-fields";
import { mergeCriteria } from "@/lib/checklist";
import {
  createTask,
  updateTask,
  changeStatus,
  assignTask,
  addComment,
} from "@/lib/task-service";
import { OrToolDefinition } from "./openrouter";
import { unknownParameterMessage, NOTHING_TO_CHANGE } from "@/lib/mcp/strict-input";
import { buildBoardDigest } from "./board-review";
import { getProjectColumns } from "@/lib/columns";
import { whyItWillNotRun } from "@/lib/handover-verdict";
import { echo } from "@/lib/echo";
import { epicClauses, epicProgressFor } from "@/lib/epics";
import { progressLine } from "@/lib/epic-progress";
import type { ApiEpicProgress } from "@/types";
import type { ScopedDb } from "@/lib/db-scope";
import type { IdentifiedSubject } from "@/lib/grants";
import { NOT_ARCHIVED } from "@/lib/task-archive";

export interface PmToolContext {
  projectId: string;
  projectKey: string;
  pmUserId: string;
  /** The user whose turn this is. Equal to pmUserId when nobody is driving it. */
  triggeredByUserId: string;
  /** The person driving the turn, whose role decides what a task they ask for may say; null when nobody is */
  driver?: IdentifiedSubject | null;
}

/**
 * The person on whose instruction the PM is assigning, or null when nobody is.
 *
 * BP-419 made a PM assignment claimable, and the claim's own filter pairs this with
 * `assignee: <machine owner>` — so a machine runs a PM hand-over only when the person who asked
 * for it is the person receiving it. Without this, the PM chat is reachable by any project member
 * (`check(db, user, projectId, "pm.chat")`), and asking it to assign a task to a colleague would start
 * a run on that colleague's machine, carrying text the member wrote. The old filter refused every
 * PM assignment, so that path did not exist before this change and must not be opened by it.
 */
function onWhoseInstruction(ctx: PmToolContext): string | null {
  return ctx.triggeredByUserId && ctx.triggeredByUserId !== ctx.pmUserId
    ? ctx.triggeredByUserId
    : null;
}

/** createTask, carrying whose instruction the PM is acting on — see onWhoseInstruction */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createTaskOnInstruction(db: ScopedDb, ctx: PmToolContext, body: any) {
  return createTask(db, ctx.projectId, ctx.pmUserId, body, onWhoseInstruction(ctx), ctx.driver ?? undefined);
}

export interface PmToolOutcome {
  result: unknown;
  action?: { tool: string; taskKey?: string; summary: string };
  proposal?: ProposedOperation;
}

interface PmTool {
  definition: OrToolDefinition;
  write: boolean;
  permission: Permission;
  /** Changes nothing itself: it puts a change in front of the person driving the turn, who applies it */
  proposes?: boolean;
  execute(db: ScopedDb, args: Record<string, unknown>, ctx: PmToolContext): Promise<PmToolOutcome>;
}

const MAX_TEXT_RESULT = 4000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function resolveTask(db: ScopedDb, ctx: PmToolContext, taskKey: unknown): Promise<{ task: any } | { error: string }> {
  if (typeof taskKey !== "string" || !taskKey.trim()) {
    return { error: "taskKey is required, e.g. " + ctx.projectKey + "-12" };
  }
  const match = taskKey.trim().toUpperCase().match(/-?(\d+)$/);
  if (!match) {
    return { error: `Invalid taskKey format: ${echo(taskKey)}` };
  }
  const task = await db.Task.findOne({ project: ctx.projectId, taskNumber: Number(match[1]) });
  if (!task) {
    return { error: `Task ${echo(taskKey)} not found in this project` };
  }
  return { task };
}

/**
 * Project fields arrive from the model keyed by name; the API only stores ids.
 * Difficulty and Component are ordinary fields since CP-213, so this is the only
 * way the PM can set them.
 */
async function fieldValuesFor(
  db: ScopedDb,
  projectId: string,
  fields: unknown
): Promise<Record<string, unknown> | { error: string }> {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return {};
  const entries = fields as Record<string, unknown>;
  if (!Object.keys(entries).length) return {};
  const project = await db.Project.findById(projectId, "customFields").lean();
  try {
    return resolveFieldsByName(entries, (project?.customFields || []) as never);
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Unknown field" };
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function compactTask(ctx: PmToolContext, t: any, progress?: ApiEpicProgress) {
  return {
    key: `${ctx.projectKey}-${t.taskNumber}`,
    title: t.title,
    status: t.status,
    assignee: t.assignee && typeof t.assignee === "object" ? t.assignee.username : null,
    priority: t.priority,
    ...(progress ? { progress: progressLine(progress) } : {}),
  };
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/**
 * BP-500. The tools whitelist the fields they apply and used to drop the rest without a word, which
 * is the shape BP-497 fixed on the two MCP servers: a model that names `status` here is told the
 * update succeeded and reads its own intention back. The schema the model is given now says
 * `additionalProperties: false`, and this is the half that enforces it.
 */
const PM_TOOL_HINTS: Record<string, string> = {
  status: "the change_status tool",
  assignee: "the assign_task tool",
  checklist: "acceptanceCriteria, a markdown checklist",
  difficulty: "the fields parameter, keyed by field name",
  component: "the fields parameter, keyed by field name",
  customFieldValues: "the fields parameter, keyed by field name",
};

export function refuseUndeclaredArgs(tool: PmTool, args: Record<string, unknown>): string | null {
  const declared =
    (tool.definition.parameters as { properties?: Record<string, unknown> }).properties || {};
  const stray = Object.keys(args).filter((key) => !Object.hasOwn(declared, key));

  return stray.length ? unknownParameterMessage(stray, PM_TOOL_HINTS, tool.write) : null;
}


export const PM_TOOLS: Record<string, PmTool> = {
  list_tasks: {
    write: false,
    permission: "project.read",
    definition: {
      name: "list_tasks",
      description:
        "List tasks in the project (compact: key, title, status, assignee, priority; an epic also says how many of its children are done). Use get_task for full details.",
      parameters: {
        type: "object",
        properties: {
          status: { type: "string", description: "Optional status filter: a column id of this project (see the system prompt)" },
          limit: { type: "number", description: "Max results, default 50, cap 100" },
          parent: { type: "string", description: "Optional: only the children of this task, by key (e.g. CP-12); an epic's key lists the epic's tasks" },
          hasChildren: { type: "boolean", description: "Optional: true lists only tasks that have children (the epics); false only tasks that have none" },
          offset: { type: "number", description: "Skip N results (pagination)" },
        },
        additionalProperties: false,
      },
    },
    async execute(db, args, ctx) {
      const filter: Record<string, unknown> = { project: ctx.projectId, ...NOT_ARCHIVED };
      if (args.hasChildren !== undefined && typeof args.hasChildren !== "boolean") {
        return { result: { error: "hasChildren must be true or false" } };
      }
      let parentId: string | undefined;
      if (args.parent !== undefined) {
        const resolved = await resolveTask(db, ctx, args.parent);
        if ("error" in resolved) return { result: { error: resolved.error } };
        parentId = String(resolved.task._id);
      }
      const epic = await epicClauses(db, ctx.projectId, { parent: parentId, hasChildren: args.hasChildren });
      if ("error" in epic) return { result: { error: epic.error } };
      if (epic.clauses.length) filter.$and = epic.clauses;
      if (args.status !== undefined) {
        // This tool queries Mongo directly, so the route's refusal does not cover it. Columns are
        // project-defined, and an id the board has not got answered `[]` — which a model reports
        // as "there is nothing to do" (BP-511).
        const project = await db.Project.findById(ctx.projectId, "columns").lean();
        const columnIds = getProjectColumns(project).map((c) => c.id);
        if (!columnIds.includes(String(args.status))) {
          return {
            result: {
              error: `Invalid status "${String(args.status).slice(0, 64)}"; project columns: ${columnIds.join(", ")}`,
            },
          };
        }
        filter.status = args.status;
      }
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 100);
      const offset = Math.max(Number(args.offset) || 0, 0);
      const [total, tasks] = await Promise.all([
        db.Task.countDocuments(filter),
        db.Task.find(filter)
          .sort({ taskNumber: -1 })
          .skip(offset)
          .limit(limit)
          .populate("assignee", "username"),
      ]);
      const progress = await epicProgressFor(db, ctx.projectId, tasks.map((t) => String(t._id)));
      return { result: { total, offset, tasks: tasks.map((t) => compactTask(ctx, t, progress.get(String(t._id)))) } };
    },
  },

  get_task: {
    write: false,
    permission: "project.read",
    definition: {
      name: "get_task",
      description: "Get full details of one task by key (e.g. CP-12).",
      parameters: {
        type: "object",
        properties: { taskKey: { type: "string" } },
        required: ["taskKey"],
        additionalProperties: false,
      },
    },
    async execute(db, args, ctx) {
      const resolved = await resolveTask(db, ctx, args.taskKey);
      if ("error" in resolved) return { result: { error: resolved.error } };
      const t = await db.Task.findById(resolved.task._id)
        .populate("assignee", "username fullName")
        .populate("blockedBy", "taskNumber title status category")
        .populate("relations.task", "taskNumber title status category archivedAt");
      if (!t) return { result: { error: "Task not found" } };
      const progress = (await epicProgressFor(db, ctx.projectId, [String(t._id)])).get(String(t._id));
      return {
        result: {
          ...compactTask(ctx, t, progress),
          description: (t.description || "").slice(0, MAX_TEXT_RESULT),
          category: t.category,
          dueDate: t.dueDate,
          checklist: (t.checklist || []).map((c) => ({ text: c.text, done: c.done })),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          blockedBy: (t.blockedBy || []).map((b: any) =>
            b && typeof b === "object" && b.taskNumber
              ? { key: `${ctx.projectKey}-${b.taskNumber}`, title: b.title, status: b.status, category: b.category }
              : null
          ).filter(Boolean),
          recurrence: t.recurrence,
          ...(progress
            ? {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                children: (t.relations || []).flatMap((r: any) =>
                  r.type === "parent_of" && r.task?.taskNumber
                    ? [
                        {
                          key: `${ctx.projectKey}-${r.task.taskNumber}`,
                          title: r.task.title,
                          status: r.task.status,
                          category: r.task.category,
                          ...(r.task.archivedAt ? { archived: true } : {}),
                        },
                      ]
                    : []
                ),
              }
            : {}),
        },
      };
    },
  },

  get_project_stats: {
    write: false,
    permission: "project.read",
    definition: {
      name: "get_project_stats",
      description: "Task counts by status for the project.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    async execute(db, _args, ctx) {
      const rows = await db.Task.aggregate([
        { $match: { project: resolveObjectId(ctx.projectId), ...NOT_ARCHIVED } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]);
      const byStatus: Record<string, number> = {};
      for (const row of rows) byStatus[row._id] = row.count;
      const total = rows.reduce((sum, r) => sum + r.count, 0);
      return { result: { total, byStatus } };
    },
  },

  get_board_digest: {
    write: false,
    permission: "project.read",
    definition: {
      name: "get_board_digest",
      description:
        "Scan the open board for tasks missing acceptance criteria or a description, tasks sitting in the same column for a long time, and likely duplicates by title. Heuristic; confirm with get_task before acting.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    async execute(db, _args, ctx) {
      const digest = await buildBoardDigest(db, ctx.projectId);
      return { result: digest ?? { error: "Project not found" } };
    },
  },

  list_comments: {
    write: false,
    permission: "project.read",
    definition: {
      name: "list_comments",
      description: "List comments on a task (newest last).",
      parameters: {
        type: "object",
        properties: {
          taskKey: { type: "string" },
          limit: { type: "number", description: "Max results, default 20" },
        },
        required: ["taskKey"],
        additionalProperties: false,
      },
    },
    async execute(db, args, ctx) {
      const resolved = await resolveTask(db, ctx, args.taskKey);
      if ("error" in resolved) return { result: { error: resolved.error } };
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50);
      const comments = await db.Comment.find({ task: resolved.task._id })
        .sort({ createdAt: -1 })
        .limit(limit)
        .populate("author", "username");
      return {
        result: comments.reverse().map((c) => ({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          author: c.author && typeof c.author === "object" ? (c.author as any).username : null,
          body: (c.body || "").slice(0, 1000),
          createdAt: c.createdAt,
        })),
      };
    },
  },

  create_task: {
    write: true,
    permission: "task.create",
    definition: {
      name: "create_task",
      description:
        "Create a new task. Tasks are ALWAYS created in the project's backlog-role column; a human approves them onward.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          description: { type: "string" },
          priority: { type: "string", enum: [...PRIORITIES], description: "Default: medium" },
          category: { type: "string", description: "One of the project's configured categories (see the project context; defaults: bug, doc, user-story, idea)" },
          fields: { type: "object", description: "Project fields keyed by name, e.g. { \"Difficulty\": \"M\", \"Component\": \"ui\" }; see the project context for the field list" },
          acceptanceCriteria: { type: "string", description: "Markdown checklist, e.g. '- [ ] item'" },
          assignee: { type: "string", description: "Username, optional" },
        },
        required: ["title"],
        additionalProperties: false,
      },
    },
    async execute(db, args, ctx) {
      const title = str(args.title).trim();
      if (!title) return { result: { error: "title is required" } };
      const resolvedFields = await fieldValuesFor(db, ctx.projectId, args.fields);
      if ("error" in resolvedFields) return { result: { error: resolvedFields.error as string } };
      const createFields = Object.keys(resolvedFields).length
        ? { customFieldValues: resolvedFields }
        : {};
      const result = await createTaskOnInstruction(db, ctx, {
        title,
        description: str(args.description),
        priority: args.priority,
        category: args.category,
        acceptanceCriteria: str(args.acceptanceCriteria),
        ...(createFields as Record<string, unknown>),
        assignee: args.assignee,
        // status omitted on purpose: task-service defaults to the backlog-role
        // column, and the PM must never create outside the backlog
      });
      if (!result.ok) return { result: { error: result.error } };
      const key = `${ctx.projectKey}-${result.data.taskNumber}`;
      return {
        result: { created: key, title: result.data.title, status: result.data.status },
        action: { tool: "create_task", taskKey: key, summary: `Created ${key}: ${title}` },
      };
    },
  },

  update_task: {
    write: true,
    permission: "task.edit",
    definition: {
      name: "update_task",
      description:
        "Update a task's content fields (title, description, priority, category, acceptanceCriteria, dueDate) and its project fields via `fields`. Use change_status / assign_task for status and assignee.",
      parameters: {
        type: "object",
        properties: {
          taskKey: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          priority: { type: "string", enum: [...PRIORITIES] },
          category: { type: "string", description: "One of the project's configured categories (see the project context; defaults: bug, doc, user-story, idea)" },
          fields: { type: "object", description: "Project fields keyed by name, e.g. { \"Difficulty\": \"L\" }. Only the named fields change." },
          acceptanceCriteria: { type: "string" },
          dueDate: { type: "string", description: "YYYY-MM-DD or empty to clear" },
        },
        required: ["taskKey"],
        additionalProperties: false,
      },
    },
    async execute(db, args, ctx) {
      const resolved = await resolveTask(db, ctx, args.taskKey);
      if ("error" in resolved) return { result: { error: resolved.error } };
      const allowed = ["title", "description", "priority", "category", "acceptanceCriteria", "dueDate"];
      const body: Record<string, unknown> = {};
      for (const field of allowed) {
        if (args[field] !== undefined) body[field] = args[field];
      }
      const updates = await fieldValuesFor(db, ctx.projectId, args.fields);
      if ("error" in updates) return { result: { error: updates.error as string } };
      if (typeof body.acceptanceCriteria === "string") {
        // Read against the criteria the task holds, so an unchanged line keeps its id and its tick
        body.checklist = mergeCriteria(body.acceptanceCriteria, (resolved.task.checklist ?? []) as never);
        delete body.acceptanceCriteria;
      }
      if (Object.keys(updates).length) {
        // customFieldValues is replaced wholesale, so the task's other values are
        // merged back in rather than cleared by naming a single field
        const current = (resolved.task.customFieldValues || {}) as Record<string, unknown>;
        const merged = current instanceof Map ? Object.fromEntries(current) : { ...current };
        body.customFieldValues = { ...merged, ...updates };
      }
      if (Object.keys(body).length === 0) {
        return { result: { error: `update_task ${NOTHING_TO_CHANGE}` } };
      }
      const result = await updateTask(db, ctx.projectId, String(resolved.task._id), body, ctx.pmUserId);
      if (!result.ok) return { result: { error: result.error } };
      const key = `${ctx.projectKey}-${result.data.taskNumber}`;
      return {
        result: { updated: key, fields: Object.keys(body) },
        action: { tool: "update_task", taskKey: key, summary: `Updated ${key} (${Object.keys(body).join(", ")})` },
      };
    },
  },

  change_status: {
    write: true,
    permission: "task.move",
    definition: {
      name: "change_status",
      description: "Move a task to another status.",
      parameters: {
        type: "object",
        properties: {
          taskKey: { type: "string" },
          status: { type: "string", description: "A column id of this project's board (see the system prompt)" },
        },
        required: ["taskKey", "status"],
        additionalProperties: false,
      },
    },
    async execute(db, args, ctx) {
      const resolved = await resolveTask(db, ctx, args.taskKey);
      if ("error" in resolved) return { result: { error: resolved.error } };
      const result = await changeStatus(
        db,
        ctx.projectId,
        String(resolved.task._id),
        str(args.status),
        ctx.pmUserId
      );
      if (!result.ok) return { result: { error: result.error } };
      const key = `${ctx.projectKey}-${result.data.taskNumber}`;
      return {
        result: { task: key, status: result.data.status },
        action: { tool: "change_status", taskKey: key, summary: `${key} → ${result.data.status}` },
      };
    },
  },

  assign_task: {
    write: true,
    permission: "task.edit",
    definition: {
      name: "assign_task",
      description: "Assign a task to a user by username, or unassign with null.",
      parameters: {
        type: "object",
        properties: {
          taskKey: { type: "string" },
          username: { type: ["string", "null"], description: "Username or null to unassign" },
        },
        required: ["taskKey", "username"],
        additionalProperties: false,
      },
    },
    async execute(db, args, ctx) {
      const resolved = await resolveTask(db, ctx, args.taskKey);
      if ("error" in resolved) return { result: { error: resolved.error } };
      const username = args.username === null ? null : str(args.username).trim() || null;
      const result = await assignTask(
        db,
        ctx.projectId,
        String(resolved.task._id),
        username,
        ctx.pmUserId,
        onWhoseInstruction(ctx)
      );
      if (!result.ok) return { result: { error: result.error } };
      const key = `${ctx.projectKey}-${result.data.taskNumber}`;
      const assignee =
        result.data.assignee && typeof result.data.assignee === "object"
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ? (result.data.assignee as any).username
          : null;
      if (!assignee) {
        return {
          result: { task: key, assignee: null },
          action: { tool: "assign_task", taskKey: key, summary: `${key} unassigned` },
        };
      }

      // Said in the same breath as the assignment, rather than left to a view nobody reopens
      const blocked = await whyItWillNotRun(db, ctx.projectId, result.data);
      return {
        result: blocked
          ? { task: key, assignee, willRun: false, note: `Assigned, but ${blocked}.` }
          : { task: key, assignee },
        action: {
          tool: "assign_task",
          taskKey: key,
          summary: blocked ? `${key} → @${assignee} (${blocked})` : `${key} → @${assignee}`,
        },
      };
    },
  },

  add_comment: {
    write: true,
    permission: "task.comment",
    definition: {
      name: "add_comment",
      description: "Add a comment to a task.",
      parameters: {
        type: "object",
        properties: {
          taskKey: { type: "string" },
          body: { type: "string" },
        },
        required: ["taskKey", "body"],
        additionalProperties: false,
      },
    },
    async execute(db, args, ctx) {
      const resolved = await resolveTask(db, ctx, args.taskKey);
      if ("error" in resolved) return { result: { error: resolved.error } };
      const result = await addComment(db, ctx.projectId, String(resolved.task._id), str(args.body), {
        id: ctx.pmUserId,
        username: "pm",
      });
      if (!result.ok) return { result: { error: result.error } };
      const key = `${ctx.projectKey}-${resolved.task.taskNumber}`;
      return {
        result: { commented: key },
        action: { tool: "add_comment", taskKey: key, summary: `Commented on ${key}` },
      };
    },
  },
};

const AWAITS_A_PERSON =
  "Nothing has changed yet. The person you are talking to sees this as a proposal in the chat and applies or dismisses it; tell them it awaits their confirmation.";

export function proposalResult(summary: string) {
  return { proposed: summary, note: AWAITS_A_PERSON };
}

PM_TOOLS.propose_column_change = {
  write: true,
  proposes: true,
  permission: "column.manage",
  definition: {
    name: "propose_column_change",
    description:
      "Propose a change to the board's columns. It does not change the board: the person you are talking to applies it from the chat.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add"] },
        label: { type: "string", description: "The new column's label" },
        role: { type: "string", enum: [...COLUMN_ROLES], description: "What the column means to automation" },
        color: { type: "string", description: "#rrggbb, optional" },
      },
      required: ["action", "label", "role"],
      additionalProperties: false,
    },
  },
  async execute(_db, args) {
    const label = columnLabelOrRefusal(args.label);
    if ("error" in label) return { result: { error: label.error } };
    if (!COLUMN_ROLES.includes(args.role as ColumnRole)) {
      return { result: { error: `role must be one of: ${COLUMN_ROLES.join(", ")}` } };
    }
    const role = args.role as ColumnRole;
    const color = typeof args.color === "string" && /^#[0-9a-fA-F]{6}$/.test(args.color) ? args.color : undefined;
    const summary = `Add column ${JSON.stringify(label.label)} (${ROLE_LABELS[role].label})`;
    return {
      result: proposalResult(summary),
      proposal: { kind: "column.add", args: { label: label.label, role, ...(color ? { color } : {}) }, summary },
    };
  },
};

export const PROPOSING_TOOLS: readonly string[] = Object.entries(PM_TOOLS)
  .filter(([, tool]) => tool.proposes)
  .map(([name]) => name);

export function pmToolDefinitions(): OrToolDefinition[] {
  return Object.values(PM_TOOLS).map((t) => t.definition);
}

function resolveObjectId(id: string): Types.ObjectId {
  return new Types.ObjectId(id);
}

/** The built-in tools a person without these permissions may not have the PM use for them. */
export function pmToolsWithheldFrom(held: readonly Permission[]): string[] {
  return Object.entries(PM_TOOLS)
    .filter(([, tool]) => !held.includes(tool.permission))
    .map(([name]) => name);
}
