import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { connectDB } from "@/lib/db";
import type { ScopedDb } from "@/lib/db-scope";
import { boardsManagedOnlyThrough, managerCounts } from "@/lib/grants";
import { logInstanceAudit } from "@/lib/instanceAudit";
import { entitlementRefusal, withAdmin } from "@/lib/middleware";
import { isPresetRelation, largestPresetWithin } from "@/lib/permissions";
import { readJsonBody } from "@/lib/request-body";
import { inUse, moveRoleGrants, moveRoleHolders, moveRoleOffers, parseRoleDraft, roleUse } from "@/lib/role-admin";
import { permissionsOfRelationIn, relationLabel, resolveRoleInput } from "@/lib/roles";
import { machineRefusal } from "@/lib/machine-refusal";
import { roleNarrows } from "@/lib/role-grant";

// A role's permissions reach every grant, invitation and group mapping holding it, which outlive the token (BP-1186)
const ONLY_NARROWS = "A token or connection may only take permissions away from a role; adding one needs an administrator signed in";
// Sign-in gives the widest mapped role, so narrowing a mapped one can hand a person in two groups the other, wider one
const MAPPED = "A token or connection cannot change the permissions of a role a group mapping gives, or delete it; an administrator signed in does that";
const mappedAnywhere = async (db: ScopedDb, roleId: string) => (await db.Project.countDocuments({ "groupRoleMap.role": roleId })) > 0;

const NOT_FOUND = () => NextResponse.json({ error: "Role not found" }, { status: 404 });

function lastManager(boards: { name: string }[]) {
  return NextResponse.json(
    {
      error: `Nobody else could manage the members of ${boards.map((b) => b.name).join(", ")}. Give somebody there a role that can, first.`,
      boards,
    },
    { status: 409 }
  );
}

async function restoreName(db: ScopedDb, roleId: string, renamedKey: string, role: { name: string; nameKey: string }) {
  try {
    await db.Role.updateOne({ _id: roleId, nameKey: renamedKey }, { $set: { name: role.name, nameKey: role.nameKey } });
  } catch (e) {
    if ((e as { code?: number }).code !== 11000) throw e;
  }
}

export const PUT = withAdmin(async (request, { params, user, db }) => {
  const { roleId } = await params;
  if (!isValidObjectId(roleId)) return NOT_FOUND();
  await connectDB();
  const refusal = await entitlementRefusal(db, "roles.custom");
  if (refusal) return refusal;
  const read = await readJsonBody<unknown>(request);
  if (!read.ok) return read.response;
  const parsed = parseRoleDraft(read.value, true);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const { name, permissions } = parsed.value;

  const role = await db.Role.findById(roleId).lean();
  if (!role) return NOT_FOUND();
  if (user.viaMachineCredential && permissions?.some((permission) => !role.permissions.includes(permission))) {
    return machineRefusal(user, ONLY_NARROWS)!;
  }
  const permissionsChange = !!permissions && (permissions.length !== role.permissions.length || role.permissions.some((p) => !permissions.includes(p)));
  if (user.viaMachineCredential && permissionsChange && (await mappedAnywhere(db, roleId))) return machineRefusal(user, MAPPED)!;
  const stopsManaging = !!permissions && role.permissions.includes("member.manage") && !permissions.includes("member.manage");
  if (stopsManaging) {
    const stranded = await boardsManagedOnlyThrough(db, roleId);
    if (stranded.length > 0) return lastManager(stranded);
  }

  try {
    const updated = await db.Role.findOneAndUpdate(
      { _id: roleId },
      { $set: { ...(name ? { name, nameKey: name.toLowerCase() } : {}), ...(permissions ? { permissions } : {}) } },
      { returnDocument: "after" }
    ).lean();
    if (!updated) return NOT_FOUND();
    // BP-841: another board's last other manager may have gone between the check and this write
    if (stopsManaging) {
      const stranded = await boardsManagedOnlyThrough(db, roleId);
      if (stranded.length > 0) {
        await db.Role.updateOne({ _id: roleId, permissions: updated.permissions }, { $set: { permissions: role.permissions } });
        if (name && name !== role.name) await restoreName(db, roleId, updated.nameKey, role);
        return lastManager(stranded);
      }
    }
    void logInstanceAudit(db, {
      action: "role_updated",
      user: user._id,
      actorUsername: user.username,
      target: updated.name,
      detail: [name && name !== role.name ? `renamed from ${role.name}` : "", permissions ? `permissions: ${updated.permissions.join(", ")}` : ""]
        .filter(Boolean)
        .join("; "),
    });
    return NextResponse.json({ _id: String(updated._id), name: updated.name, permissions: updated.permissions, basedOn: updated.basedOn });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) {
      return NextResponse.json({ error: `There is already a role called ${name}` }, { status: 409 });
    }
    throw e;
  }
});

export const DELETE = withAdmin(async (request, { params, user, db }) => {
  const { roleId } = await params;
  if (!isValidObjectId(roleId)) return NOT_FOUND();
  await connectDB();
  const role = await db.Role.findById(roleId).lean();
  if (!role) return NOT_FOUND();

  const use = await roleUse(db, roleId);
  const rawMoveTo = new URL(request.url).searchParams.get("moveTo");
  let moveTo: string | null = null;
  if (inUse(use)) {
    if (!rawMoveTo) {
      return NextResponse.json({ error: `${role.name} is in use. Choose the role its holders move to.`, use }, { status: 409 });
    }
    const target = await resolveRoleInput(db, rawMoveTo);
    if (!target.ok || target.relation === roleId) {
      return NextResponse.json({ error: "moveTo must be another role" }, { status: 400 });
    }
    if (!isPresetRelation(target.relation)) {
      const refusal = await entitlementRefusal(db, "roles.custom");
      if (refusal) return refusal;
    }
    moveTo = target.relation;
    if (user.viaMachineCredential && use.mappings > 0) return machineRefusal(user, MAPPED)!;
    if (user.viaMachineCredential && !(await roleNarrows(db, roleId, moveTo))) {
      return machineRefusal(user, "A token or connection may move a deleted role's holders only to a role with no permission it lacked")!;
    }
    const stopsManaging = role.permissions.includes("member.manage") && !(await permissionsOfRelationIn(db, moveTo)).has("member.manage");
    if (stopsManaging) {
      const stranded = await boardsManagedOnlyThrough(db, roleId);
      if (stranded.length > 0) return lastManager(stranded);
    }
    const held = stopsManaging ? await db.Grant.find({ objectType: "project", relation: roleId }).select("_id object").lean() : [];
    const heldBoards = [...new Set(held.map((g) => String(g.object)))];
    const before = held.length > 0 ? await managerCounts(db, heldBoards) : new Map<string, number>();
    await moveRoleGrants(db, roleId, moveTo);
    // BP-841: a board's last other manager may have gone between the check and the move
    if (held.length > 0) {
      const after = await managerCounts(db, heldBoards);
      const lost = heldBoards.filter((id) => (before.get(id) ?? 0) > 0 && (after.get(id) ?? 0) === 0);
      if (lost.length > 0) {
        await db.Grant.updateMany({ _id: { $in: held.map((g) => g._id) }, relation: moveTo }, { $set: { relation: roleId } });
        const boards = await db.Project.find({ _id: { $in: lost } }).select("name").sort({ name: 1 }).lean();
        return lastManager(boards.map((b) => ({ name: b.name })));
      }
    }
    await moveRoleOffers(db, roleId, moveTo);
  }

  await db.Role.deleteOne({ _id: roleId });
  await moveRoleHolders(db, roleId, moveTo ?? largestPresetWithin(role.permissions));

  void logInstanceAudit(db, {
    action: "role_deleted",
    user: user._id,
    actorUsername: user.username,
    target: role.name,
    detail: moveTo
      ? `${use.grants} people, ${use.invitations} invitations and ${use.mappings} group mappings moved to ${(await relationLabel(db, moveTo)).toLowerCase()}`
      : "held by nobody",
  });
  return NextResponse.json({ ok: true, moved: moveTo ? use : null });
});
