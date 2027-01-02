import type { GrantRelation } from "@/types";

export const WORK_PERMISSIONS = [
  "project.read",
  "task.create",
  "task.edit",
  "task.edit.own",
  "task.edit.assigned",
  "task.move",
  "task.archive",
  "task.delete.own",
  "task.comment",
  "task.watch",
  "run.manage",
  "sprint.edit",
  "field.edit",
  "category.edit",
  "template.edit",
  "view.edit",
  "ai.use",
  "pm.chat",
  "repository.sync",
] as const;

export const ADMINISTRATION_PERMISSIONS = [
  "project.settings",
  "project.delete",
  "project.export",
  "project.import",
  "task.delete",
  "sprint.delete",
  "field.delete",
  "category.delete",
  "template.delete",
  "view.share",
  "column.manage",
  "column.override",
  "member.manage",
  "integration.manage",
  "pm.manage",
  "audit.read",
  "worker.manage",
  "agent.manage",
] as const;

export const PERMISSIONS = [...WORK_PERMISSIONS, ...ADMINISTRATION_PERMISSIONS] as const;

export type Permission = (typeof PERMISSIONS)[number];
export type WorkPermission = (typeof WORK_PERMISSIONS)[number];

const ADMINISTRATION: ReadonlySet<string> = new Set<string>(ADMINISTRATION_PERMISSIONS);

export function isAdministration(permission: string): boolean {
  return ADMINISTRATION.has(permission);
}

const PERSONAL_TASK_PERMISSIONS: ReadonlySet<Permission> = new Set<Permission>([
  "task.edit.own",
  "task.edit.assigned",
  "task.delete.own",
]);

export const PRESET_ROLES: Record<GrantRelation, ReadonlySet<Permission>> = {
  owner: new Set<Permission>(PERMISSIONS),
  member: new Set<Permission>(WORK_PERMISSIONS.filter((p) => !PERSONAL_TASK_PERMISSIONS.has(p))),
  commenter: new Set<Permission>(["project.read", "task.comment", "task.watch"]),
  viewer: new Set<Permission>(["project.read"]),
};

const NONE: ReadonlySet<Permission> = new Set();

export function isPresetRelation(value: unknown): value is GrantRelation {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(PRESET_ROLES, value);
}

/** What a stored grant may hold: a preset key, or a custom role's id (BP-1181) */
export function isStorableRelation(value: unknown): boolean {
  return isPresetRelation(value) || (typeof value === "string" && /^[0-9a-f]{24}$/.test(value));
}

export const STORED_RELATION = { validator: isStorableRelation, message: "A role is a preset or a custom role's id" };

/** A preset's permissions; a custom role's are read from its document (src/lib/roles.ts). */
export function permissionsOfRelation(relation: string | null): ReadonlySet<Permission> {
  return isPresetRelation(relation) ? PRESET_ROLES[relation] : NONE;
}

export const PERMISSION_LABELS: Record<Permission, string> = {
  "project.read": "See the board and its tasks",
  "task.create": "Create tasks",
  "task.edit": "Edit tasks",
  "task.edit.own": "Edit, move and archive the tasks they created",
  "task.edit.assigned": "Edit, move, archive and reassign the tasks assigned to them",
  "task.move": "Move tasks between columns and approve their pull requests",
  "task.archive": "Archive and restore tasks",
  "task.delete.own": "Delete the tasks they created, while in a backlog column",
  "task.comment": "Comment on tasks",
  "task.watch": "Watch tasks",
  "run.manage": "Accept agent runs",
  "sprint.edit": "Plan and edit sprints",
  "field.edit": "Add and edit custom fields",
  "category.edit": "Add and edit categories",
  "template.edit": "Add and edit templates",
  "view.edit": "Save their own views",
  "ai.use": "Use AI Assist and summaries",
  "pm.chat": "Chat with the PM agent",
  "repository.sync": "Sync pull requests",
  "project.settings": "Rename the board and change its general settings",
  "project.delete": "Delete the board",
  "project.export": "Export the board",
  "project.import": "Import tasks",
  "task.delete": "Delete tasks",
  "sprint.delete": "Delete sprints",
  "field.delete": "Delete custom fields and their options",
  "category.delete": "Delete categories",
  "template.delete": "Delete templates",
  "view.share": "Share views with the whole board",
  "column.manage": "Change the columns and their rules",
  "column.override": "Move a task past a column's rules, giving a reason",
  "member.manage": "Decide who has access, and with which role",
  "integration.manage": "Manage integrations and their tokens",
  "pm.manage": "Set up the PM agent",
  "audit.read": "Read the board's audit log",
  "worker.manage": "Manage worker machines and agent runs",
  "agent.manage": "Manage the board's agents",
};

export const ROLE_NAME_MAX = 60;

export const ROLE_ORDER: readonly GrantRelation[] = ["owner", "member", "commenter", "viewer"];

export function largestPresetWithin(permissions: Iterable<string>): GrantRelation {
  const held = new Set(permissions);
  return ROLE_ORDER.find((preset) => [...PRESET_ROLES[preset]].every((p) => held.has(p))) ?? "viewer";
}

export const ROLE_LABELS: Record<GrantRelation, string> = {
  owner: "Owner",
  member: "Member",
  commenter: "Commenter",
  viewer: "Viewer",
};

export const ROLE_SUMMARIES: Record<GrantRelation, string> = {
  owner: "can also change the board's settings",
  member: "works on tasks and sprints",
  commenter: "reads the board and comments",
  viewer: "reads the board",
};

export function roleOptions(described = false): { value: GrantRelation; label: string }[] {
  return ROLE_ORDER.map((role) => ({
    value: role,
    label: described ? `${ROLE_LABELS[role]}: ${ROLE_SUMMARIES[role]}` : ROLE_LABELS[role],
  }));
}

/** "an owner", "a viewer", or a custom role by its name: "the QA lead role" */
export function roleWithArticle(role: string, label?: string): string {
  if (isPresetRelation(role)) return `${role === "owner" ? "an" : "a"} ${role}`;
  return `the ${label ?? "custom"} role`;
}

export function relationsPermitting(permission: Permission): GrantRelation[] {
  return (Object.keys(PRESET_ROLES) as GrantRelation[]).filter((relation) => PRESET_ROLES[relation].has(permission));
}

export function holds(
  project: { permissions?: readonly string[] } | null | undefined,
  permission: Permission
): boolean {
  return !!project?.permissions?.includes(permission);
}

export function isPermission(value: unknown): value is Permission {
  return typeof value === "string" && (PERMISSIONS as readonly string[]).includes(value);
}

export type TaskAction = "edit" | "move" | "archive" | "delete";

export const TASK_ACTION_PERMISSIONS: Record<TaskAction, Permission> = {
  edit: "task.edit",
  move: "task.move",
  archive: "task.archive",
  delete: "task.delete",
};

export interface TaskStanding {
  own: boolean;
  assigned: boolean;
  inBacklog: boolean;
}

function asSet(held: Iterable<string>): ReadonlySet<string> {
  return held instanceof Set ? (held as ReadonlySet<string>) : new Set(held);
}

function mayAsAssignee(permissions: ReadonlySet<string>, action: TaskAction, task: TaskStanding): boolean {
  return action !== "delete" && task.assigned && permissions.has("task.edit.assigned");
}

export function mayOnTask(held: Iterable<string>, action: TaskAction, task: TaskStanding): boolean {
  const permissions = asSet(held);
  if (permissions.has(TASK_ACTION_PERMISSIONS[action])) return true;
  if (mayAsAssignee(permissions, action, task)) return true;
  if (!task.own) return false;
  return action === "delete" ? permissions.has("task.delete.own") && task.inBacklog : permissions.has("task.edit.own");
}

/** Allowed, and only because the task is in the caller's hands: the write must still find it there. */
export function mayOnlyAsAssignee(held: Iterable<string>, action: TaskAction, task: TaskStanding): boolean {
  const permissions = asSet(held);
  return (
    mayAsAssignee(permissions, action, task) &&
    !mayOnTask([...permissions].filter((p) => p !== "task.edit.assigned"), action, task)
  );
}

/** Whoever holds one of these may be handed a task. */
export const TAKES_ASSIGNMENTS: readonly Permission[] = ["task.edit", "task.edit.assigned"];

export function userIdOf(ref: unknown): string | null {
  if (ref === null || ref === undefined) return null;
  if (ref && typeof ref === "object" && "_id" in ref) return String((ref as { _id: unknown })._id);
  return String(ref);
}

export function creationRights(held: Iterable<string>): { place: boolean; assign: boolean } {
  const permissions = new Set(held);
  const own = permissions.has("task.edit.own");
  return { place: own || permissions.has("task.move"), assign: own || permissions.has("task.edit") };
}
