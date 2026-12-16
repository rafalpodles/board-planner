import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { parseGroupRoleMap } from "@/lib/group-role-map";
import { entitlementRefusal, withProjectPermission } from "@/lib/middleware";
import { providersFor } from "@/lib/oidc/providers";
import { organisationDomain } from "@/lib/organisation-host";
import { logProjectAudit } from "@/lib/projectAudit";
import { readJsonBody } from "@/lib/request-body";
import { isPresetRelation } from "@/lib/permissions";
import { relationLabel, resolveRoleInput } from "@/lib/roles";
import { ESCALATION_ERROR, permissionsBeyond } from "@/lib/role-grant";
import { machineRefusal } from "@/lib/machine-refusal";
import { groupRoleMapWidens } from "@/lib/oidc/group-roles";
import type { GroupRole } from "@/types";

/**
 * Which identity provider groups give which role on this board. Whether there is a provider whose groups it could
 * read is part of the answer, so the page can leave the card out where there is nothing to map.
 */
export const GET = withProjectPermission("member.manage", async (_request, { params, db }) => {
  await connectDB();
  const { projectId } = await params;
  const project = await db.Project.findById(projectId).select("groupRoleMap").lean();
  const hasProvider = (await providersFor(db)).some((p) => p.id === "oidc");
  return NextResponse.json({ map: (project?.groupRoleMap ?? []).map(({ group, role }) => ({ group, role })), hasProvider });
});

export const PUT = withProjectPermission("member.manage", async (request, { params, user, db }) => {
  await connectDB();
  const { projectId } = await params;
  const read = await readJsonBody<unknown>(request);
  if (!read.ok) return read.response;
  const parsed = parseGroupRoleMap(read.value);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const map: GroupRole[] = [];
  for (const { group, role } of parsed.value) {
    const resolved = await resolveRoleInput(db, role);
    if (!resolved.ok) return NextResponse.json({ error: resolved.error }, { status: 400 });
    map.push({ group, role: resolved.relation });
  }
  const before = (await db.Project.findById(projectId).select("groupRoleMap").lean())?.groupRoleMap ?? [];
  if (user.viaMachineCredential && (await groupRoleMapWidens(db, before, map))) {
    return machineRefusal(user, "A token or connection may only remove a group mapping or lower its role; one that could give anybody more access needs a person signed in")!;
  }
  const mappedRoles = new Set(before.map((m) => m.role));
  if (map.some((m) => !isPresetRelation(m.role) && !mappedRoles.has(m.role))) {
    const refusal = await entitlementRefusal(db, "roles.custom");
    if (refusal) return refusal;
  }
  const pair = (m: GroupRole) => `${m.group}\u0000${m.role}`;
  const kept = new Set(before.map(pair));
  const after = new Set(map.map(pair));
  const changed = [...before.filter((m) => !after.has(pair(m))), ...map.filter((m) => !kept.has(pair(m)))];
  const beyond = await permissionsBeyond(db, user, projectId, changed.map((m) => m.role));
  if (beyond.length > 0) return NextResponse.json({ error: ESCALATION_ERROR, permissions: beyond }, { status: 403 });

  // In the cloud the groups come from the organisation's own provider, which is part of Pro
  if (organisationDomain() !== null) {
    const refusal = await entitlementRefusal(db, "identity.sso");
    if (refusal) return refusal;
  }
  if (map.length > 0 && !(await providersFor(db)).some((p) => p.id === "oidc")) {
    return NextResponse.json({ error: "Set up an OpenID Connect provider first: groups come from its ID token" }, { status: 400 });
  }

  const judged = before.length > 0 ? { groupRoleMap: before } : { $or: [{ groupRoleMap: { $size: 0 } }, { groupRoleMap: { $exists: false } }] };
  const updated = await db.Project.updateOne({ _id: projectId, ...judged }, { $set: { groupRoleMap: map } });
  if (updated.matchedCount === 0) {
    if (!(await db.Project.exists({ _id: projectId }))) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    return NextResponse.json({ error: "The group mappings changed while you were saving. Reload the page and try again." }, { status: 409 });
  }
  void logProjectAudit(
    db,
    projectId,
    String(user._id),
    "settings_updated",
    `Group roles: ${map.length ? (await Promise.all(map.map(async ({ group, role }) => `${group} → ${(await relationLabel(db, role)).toLowerCase()}`))).join(", ") : "none"}`
  );
  return NextResponse.json({ map, hasProvider: true });
});
