import type { GrantRelation } from "@/types";

export const WORK_PERMISSIONS = [
  "project.read",
  "task.create",
  "task.edit",
  "task.move",
  "task.archive",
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

export const PRESET_ROLES: Record<GrantRelation, ReadonlySet<Permission>> = {
  owner: new Set<Permission>(PERMISSIONS),
  member: new Set<Permission>(WORK_PERMISSIONS),
  commenter: new Set<Permission>(["project.read", "task.comment", "task.watch"]),
  viewer: new Set<Permission>(["project.read"]),
};

const NONE: ReadonlySet<Permission> = new Set();

export function permissionsOfRelation(relation: GrantRelation | null): ReadonlySet<Permission> {
  return relation && Object.prototype.hasOwnProperty.call(PRESET_ROLES, relation) ? PRESET_ROLES[relation] : NONE;
}

export const ROLE_ORDER: readonly GrantRelation[] = ["owner", "member", "commenter", "viewer"];

export const ROLE_LABELS: Record<GrantRelation, string> = {
  owner: "Owner",
  member: "Member",
  commenter: "Commenter",
  viewer: "Viewer",
};

const ROLE_SUMMARIES: Record<GrantRelation, string> = {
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

export function roleWithArticle(role: GrantRelation): string {
  return `${role === "owner" ? "an" : "a"} ${role}`;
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
