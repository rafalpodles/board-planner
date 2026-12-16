import { NextResponse } from "next/server";
import type { ScopedDb } from "@/lib/db-scope";
import { entitlementRefusal } from "@/lib/middleware";
import { permissionsIn, type IdentifiedSubject } from "@/lib/grants";
import { isPresetRelation, type Permission } from "@/lib/permissions";
import { permissionsOfRelations } from "@/lib/roles";
import type { ProjectRole } from "@/types";

export const ESCALATION_ERROR = "You can only give or take away a role whose every permission you hold on this board yourself";

export async function permissionsBeyond(
  db: ScopedDb,
  user: IdentifiedSubject,
  projectId: string,
  roles: (ProjectRole | null | undefined)[]
): Promise<Permission[]> {
  const wanted = roles.filter((r): r is ProjectRole => !!r);
  if (wanted.length === 0) return [];
  const [held, of] = await Promise.all([permissionsIn(db, user, projectId), permissionsOfRelations(db, wanted)]);
  const mine = new Set<Permission>(held);
  const beyond = new Set<Permission>();
  for (const role of wanted) for (const permission of of.get(role) ?? []) if (!mine.has(permission)) beyond.add(permission);
  return [...beyond];
}

export async function refuseRoleChange(
  db: ScopedDb,
  user: IdentifiedSubject,
  projectId: string,
  from: ProjectRole | null | undefined,
  to: ProjectRole | null | undefined
): Promise<NextResponse | null> {
  if (to && !isPresetRelation(to) && to !== from) {
    const refusal = await entitlementRefusal(db, "roles.custom");
    if (refusal) return refusal;
  }
  const beyond = await permissionsBeyond(db, user, projectId, [from, to]);
  if (beyond.length > 0) return NextResponse.json({ error: ESCALATION_ERROR, permissions: beyond }, { status: 403 });
  return null;
}

export async function roleNarrows(db: ScopedDb, from: ProjectRole | null | undefined, to: ProjectRole): Promise<boolean> {
  if (!from) return false;
  const of = await permissionsOfRelations(db, [from, to]);
  const before = of.get(from);
  const after = of.get(to);
  return !!before && !!after && [...after].every((permission) => before.has(permission));
}
