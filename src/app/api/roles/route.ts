import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { can } from "@/lib/entitlements";
import { logInstanceAudit } from "@/lib/instanceAudit";
import { entitlementRefusal, withAdmin, withAuth } from "@/lib/middleware";
import { getOrganisation } from "@/lib/organisation";
import { readJsonBody } from "@/lib/request-body";
import { parseRoleDraft, roleUse, type RoleDraft } from "@/lib/role-admin";
import { roleOptions } from "@/lib/roles";

/** Every role a board can grant here: the presets, then the organisation's own. Anyone signed in reads it, to name a grant. */
export const GET = withAuth(async (_request, { user, db }) => {
  await connectDB();
  const [roles, organisation] = await Promise.all([roleOptions(db), getOrganisation(db.organisation)]);
  const admin = user.role === "admin";
  const withUse = admin
    ? await Promise.all(roles.map(async (role) => (role.preset ? role : { ...role, use: await roleUse(db, role.value) })))
    : roles;
  return NextResponse.json({ roles: withUse, available: can(organisation, "roles.custom") });
});

export const POST = withAdmin(async (request, { user, db }) => {
  await connectDB();
  const refusal = await entitlementRefusal(db, "roles.custom");
  if (refusal) return refusal;
  const read = await readJsonBody<unknown>(request);
  if (!read.ok) return read.response;
  const parsed = parseRoleDraft(read.value);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const draft = parsed.value as RoleDraft;

  try {
    const role = await db.Role.create({ ...draft, nameKey: draft.name.toLowerCase(), createdBy: user._id });
    void logInstanceAudit(db, {
      action: "role_created",
      user: user._id,
      actorUsername: user.username,
      target: draft.name,
      detail: `from ${draft.basedOn}: ${draft.permissions.join(", ")}`,
    });
    return NextResponse.json({ _id: String(role._id), ...draft }, { status: 201 });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) {
      return NextResponse.json({ error: `There is already a role called ${draft.name}` }, { status: 409 });
    }
    throw e;
  }
});
