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
};

const NONE: ReadonlySet<Permission> = new Set();

export function permissionsOfRelation(relation: GrantRelation | null): ReadonlySet<Permission> {
  return relation && Object.prototype.hasOwnProperty.call(PRESET_ROLES, relation) ? PRESET_ROLES[relation] : NONE;
}

export function isPermission(value: unknown): value is Permission {
  return typeof value === "string" && (PERMISSIONS as readonly string[]).includes(value);
}
