import type { ScopedDb } from "@/lib/db-scope";
import { connectDB } from "@/lib/db";
import { GRANT_RELATIONS, type GrantRelation, type ProjectRole } from "@/types";
import { PERMISSIONS, ROLE_LABELS, ROLE_NAME_MAX, isPermission, type Permission } from "@/lib/permissions";

export interface RoleDraft {
  name: string;
  permissions: Permission[];
  basedOn: GrantRelation;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const PRESET_NAMES = new Set(GRANT_RELATIONS.map((r) => ROLE_LABELS[r].toLowerCase()));

export function parseRoleDraft(body: unknown, partial = false): Parsed<Partial<RoleDraft>> {
  const raw = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const value: Partial<RoleDraft> = {};

  if (raw.name !== undefined || !partial) {
    const name = typeof raw.name === "string" ? raw.name.trim().replace(/\s+/g, " ") : "";
    if (!name || name.length > ROLE_NAME_MAX || /[\x00-\x1f]/.test(name)) {
      return { ok: false, error: `A role's name is 1 to ${ROLE_NAME_MAX} characters` };
    }
    if (PRESET_NAMES.has(name.toLowerCase())) return { ok: false, error: `${name} is the name of a built-in role` };
    value.name = name;
  }

  if (raw.permissions !== undefined || !partial) {
    if (!Array.isArray(raw.permissions) || !raw.permissions.every(isPermission)) {
      return { ok: false, error: "permissions must be a list of permissions from the catalogue" };
    }
    const chosen = new Set<Permission>(["project.read", ...(raw.permissions as Permission[])]);
    value.permissions = PERMISSIONS.filter((p) => chosen.has(p));
  }

  if (raw.basedOn !== undefined || !partial) {
    if (!GRANT_RELATIONS.includes(raw.basedOn as GrantRelation)) {
      return { ok: false, error: "basedOn must be owner, member, commenter or viewer" };
    }
    value.basedOn = raw.basedOn as GrantRelation;
  }
  return { ok: true, value };
}

export interface RoleUse {
  grants: number;
  invitations: number;
  mappings: number;
}

const UNSPENT: Record<string, unknown> = { $or: [{ status: "pending" }, { status: "accepted", acceptedBy: null }] };

export async function roleUse(db: ScopedDb, relation: string): Promise<RoleUse> {
  await connectDB();
  const [grants, invitations, mappings] = await Promise.all([
    db.Grant.countDocuments({ objectType: "project", relation }),
    db.Invitation.countDocuments({ ...UNSPENT, "boards.relation": relation }),
    db.Project.countDocuments({ "groupRoleMap.role": relation }),
  ]);
  return { grants, invitations, mappings };
}

export const inUse = (use: RoleUse) => use.grants + use.invitations + use.mappings > 0;

export async function moveRoleGrants(db: ScopedDb, from: string, to: ProjectRole): Promise<void> {
  await connectDB();
  await db.Grant.updateMany({ objectType: "project", relation: from }, { $set: { relation: to } });
}

export async function moveRoleOffers(db: ScopedDb, from: string, to: ProjectRole): Promise<void> {
  await connectDB();
  await db.Invitation.updateMany(
    { ...UNSPENT, "boards.relation": from },
    { $set: { "boards.$[held].relation": to } },
    { arrayFilters: [{ "held.relation": from }] }
  );
  await db.Project.updateMany(
    { "groupRoleMap.role": from },
    { $set: { "groupRoleMap.$[held].role": to } },
    { arrayFilters: [{ "held.role": from }] }
  );
}

export async function moveRoleHolders(db: ScopedDb, from: string, to: ProjectRole): Promise<void> {
  await moveRoleGrants(db, from, to);
  await moveRoleOffers(db, from, to);
}
