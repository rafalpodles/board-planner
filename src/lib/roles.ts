import { isValidObjectId } from "mongoose";
import type { ScopedDb } from "@/lib/db-scope";
import { connectDB } from "@/lib/db";
import {
  PERMISSIONS,
  PRESET_ROLES,
  ROLE_LABELS,
  ROLE_ORDER,
  isPermission,
  isPresetRelation,
  relationsPermitting,
  type Permission,
} from "@/lib/permissions";
import type { GrantRelation, ProjectRole } from "@/types";

export interface RoleOption {
  value: ProjectRole;
  label: string;
  preset: boolean;
  basedOn: GrantRelation;
  permissions: Permission[];
}

const NONE: ReadonlySet<Permission> = new Set();

const customIds = (relations: Iterable<string | null | undefined>) =>
  [...new Set([...relations].filter((r): r is string => !!r && !isPresetRelation(r) && isValidObjectId(r)))];

/** Every relation's permissions: presets from the catalogue, custom roles from this organisation's documents. */
export async function permissionsOfRelations(
  db: ScopedDb,
  relations: Iterable<string | null | undefined>
): Promise<Map<string, ReadonlySet<Permission>>> {
  const list = [...relations];
  const held = new Map<string, ReadonlySet<Permission>>();
  for (const relation of list) if (isPresetRelation(relation)) held.set(relation, PRESET_ROLES[relation]);
  const ids = customIds(list);
  if (ids.length > 0) {
    await connectDB();
    const roles = await db.Role.find({ _id: { $in: ids } }).select("permissions").lean();
    for (const role of roles) held.set(String(role._id), new Set(role.permissions.filter(isPermission)));
  }
  return held;
}

export async function permissionsOfRelationIn(db: ScopedDb, relation: string | null | undefined): Promise<ReadonlySet<Permission>> {
  if (!relation) return NONE;
  return (await permissionsOfRelations(db, [relation])).get(relation) ?? NONE;
}

/** The relations, presets and this organisation's custom roles, that hold a permission: a grant query's `$in`. */
export async function relationsHolding(db: ScopedDb, permission: Permission): Promise<string[]> {
  await connectDB();
  const custom = await db.Role.find({ permissions: permission }).select("_id").lean();
  return [...relationsPermitting(permission), ...custom.map((role) => String(role._id))];
}

export async function roleOptions(db: ScopedDb): Promise<RoleOption[]> {
  await connectDB();
  const custom = await db.Role.find({}).select("name permissions basedOn").sort({ nameKey: 1 }).lean();
  return [
    ...ROLE_ORDER.map((role) => ({
      value: role,
      label: ROLE_LABELS[role],
      preset: true,
      basedOn: role,
      permissions: PERMISSIONS.filter((p) => PRESET_ROLES[role].has(p)),
    })),
    ...custom.map((role) => ({
      value: String(role._id),
      label: role.name,
      preset: false,
      basedOn: role.basedOn,
      permissions: PERMISSIONS.filter((p) => role.permissions.includes(p)),
    })),
  ];
}

/** Every relation this organisation can grant, by its name in prose: "owner", "qa lead" */
export async function roleLabelMap(db: ScopedDb): Promise<Map<string, string>> {
  return new Map((await roleOptions(db)).map((o) => [o.value, o.preset ? o.value : o.label]));
}

export async function relationLabel(db: ScopedDb, relation: string | null | undefined): Promise<string> {
  if (!relation) return "no role";
  if (isPresetRelation(relation)) return ROLE_LABELS[relation];
  if (!isValidObjectId(relation)) return relation;
  await connectDB();
  const role = await db.Role.findById(relation).select("name").lean();
  return role?.name ?? "a deleted role";
}

export type RoleInput = { ok: true; relation: ProjectRole; custom: boolean } | { ok: false; error: string };

export const ROLE_INPUT_ERROR = "A role must be owner, member, commenter, viewer or the name of one of your organisation's roles";

/** A preset key, a custom role's id, or a custom role's name in any case, as the relation to store. */
export async function resolveRoleInput(db: ScopedDb, value: unknown): Promise<RoleInput> {
  if (typeof value !== "string" || !value.trim()) return { ok: false, error: ROLE_INPUT_ERROR };
  const wanted = value.trim();
  if (isPresetRelation(wanted.toLowerCase())) return { ok: true, relation: wanted.toLowerCase(), custom: false };
  await connectDB();
  const byId = isValidObjectId(wanted) ? await db.Role.findById(wanted).select("_id").lean() : null;
  const role = byId ?? (await db.Role.findOne({ nameKey: wanted.toLowerCase() }).select("_id").lean());
  if (!role) return { ok: false, error: ROLE_INPUT_ERROR };
  return { ok: true, relation: String(role._id), custom: true };
}

export function isCustomRelation(relation: string | null | undefined): boolean {
  return !!relation && !isPresetRelation(relation);
}
