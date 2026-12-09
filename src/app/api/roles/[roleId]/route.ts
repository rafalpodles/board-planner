import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { connectDB } from "@/lib/db";
import { boardsManagedOnlyThrough } from "@/lib/grants";
import { logInstanceAudit } from "@/lib/instanceAudit";
import { entitlementRefusal, withAdmin } from "@/lib/middleware";
import { isPresetRelation } from "@/lib/permissions";
import { readJsonBody } from "@/lib/request-body";
import { inUse, moveRoleHolders, parseRoleDraft, roleUse } from "@/lib/role-admin";
import { permissionsOfRelationIn, relationLabel, resolveRoleInput } from "@/lib/roles";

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
  if (permissions && role.permissions.includes("member.manage") && !permissions.includes("member.manage")) {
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

/** A role nobody holds goes at once; one in use needs `moveTo`, where its holders, invitations and group mappings go. */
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
    if (role.permissions.includes("member.manage") && !(await permissionsOfRelationIn(db, moveTo)).has("member.manage")) {
      const stranded = await boardsManagedOnlyThrough(db, roleId);
      if (stranded.length > 0) return lastManager(stranded);
    }
    await moveRoleHolders(db, roleId, moveTo);
  }

  await db.Role.deleteOne({ _id: roleId });
  // A grant made to it between the move and the delete would point at nothing, which grants nothing; moved too
  if (moveTo) await moveRoleHolders(db, roleId, moveTo);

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
