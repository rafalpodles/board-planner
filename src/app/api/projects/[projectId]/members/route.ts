import { NextResponse } from "next/server";
import { Types, isValidObjectId } from "mongoose";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { audienceFilterFrom, managerCount, recipientsWithAccess } from "@/lib/grants";
import { auditAccess, announceAccess } from "@/lib/board-access";
import { permissionsOfRelations, resolveRoleInput } from "@/lib/roles";
import { refuseRoleChange, roleNarrows } from "@/lib/role-grant";
import { groupRoleUncovers } from "@/lib/oidc/group-roles";
import { machineRefusal } from "@/lib/machine-refusal";
import type { ScopedDb } from "@/lib/db-scope";
import type { GrantSource, ProjectRole } from "@/types";

const LAST_MANAGER = "A board must keep at least one person who can manage its members";
const CHANGED_MEANWHILE = "Their access changed while you were saving. Reload the page and try again.";
const ONLY_NARROWS = "A token or connection may only lower a member's role or remove them; adding somebody or raising a role needs a person signed in";

async function managing(db: ScopedDb, ...roles: (ProjectRole | null | undefined)[]): Promise<(role: ProjectRole | null | undefined) => boolean> {
  const held = await permissionsOfRelations(db, roles);
  return (role) => !!role && !!held.get(role)?.has("member.manage");
}

export const GET = withProjectPermission("member.manage", async (_request, { params, db }) => {
  await connectDB();
  const { projectId } = await params;

  const grants = await db.Grant.find({ objectType: "project", object: projectId })
    .select("subject relation source")
    .lean();

  // The same filter the assignable-users endpoint builds on, rather than a second copy of the
  // same $or: this list and that one are answers to the same question and must not drift. Built
  // from the rows already in hand, so the grants are read once per request rather than twice.
  const users = await db.User.find({
    ...audienceFilterFrom(grants.map((g) => g.subject)),
    kind: { $ne: "machine" },
  })
    .select("username fullName role deactivatedAt")
    .sort({ username: 1 })
    .lean();

  const byUser = new Map(grants.map((g) => [String(g.subject), g.relation]));
  const sourceOf = new Map(grants.map((g) => [String(g.subject), g.source ?? "manual"]));

  return NextResponse.json(
    users.map((u) => ({
      _id: String(u._id),
      username: u.username,
      fullName: u.fullName,
      relation: byUser.get(String(u._id)) ?? null,
      source: sourceOf.get(String(u._id)),
      instanceAdmin: u.role === "admin",
      deactivated: !!u.deactivatedAt,
    }))
  );
});

export const PUT = withProjectPermission("member.manage", async (request, { params, user, db }) => {
  const { projectId } = await params;
  const body = (await request.json().catch(() => null)) ?? {};
  const { userId: rawUserId, relation: rawRelation } = body as { userId?: string; relation?: unknown };

  if (typeof rawUserId !== "string" || !isValidObjectId(rawUserId)) {
    return NextResponse.json({ error: "userId and a relation are required" }, { status: 400 });
  }
  await connectDB();
  const resolved = await resolveRoleInput(db, rawRelation);
  if (!resolved.ok) return NextResponse.json({ error: resolved.error }, { status: 400 });
  const relation = resolved.relation;
  // Normalised for the same reason as DELETE: an upper-case id is the same row to BSON and a
  // different string to everything downstream that compares ids as strings
  const userId = new Types.ObjectId(rawUserId).toString();

  const target = await db.User.findById(userId).select("_id role kind username deactivatedAt");
  if (!target || target.kind === "machine") {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }
  // Removing a deactivated account's grant stays open; giving it one does not (BP-832)
  if (target.deactivatedAt) {
    return NextResponse.json({ error: `${target.username} is deactivated` }, { status: 400 });
  }

  const current = await db.Grant.findOne({ subject: userId, objectType: "project", object: projectId })
    .select("relation source")
    .lean();
  // A grant outlives the token that made it, so a token read off a worker's disk may only take access away (BP-1186)
  if (user.viaMachineCredential && !(await roleNarrows(db, current?.relation, relation))) return machineRefusal(user, ONLY_NARROWS)!;
  // Made "manual", a group-made grant would stop following the group mapping, and outlast the person leaving the group
  const source: GrantSource = user.viaMachineCredential ? (current?.source ?? "manual") : "manual";
  const refused = await refuseRoleChange(db, user, projectId, current?.relation, relation);
  if (refused) return refused;
  const manages = await managing(db, current?.relation, relation);
  if (manages(current?.relation) && !manages(relation) && (await managerCount(db, projectId)) <= 1) {
    return NextResponse.json({ error: LAST_MANAGER }, { status: 409 });
  }

  let before: { relation: ProjectRole; source?: GrantSource } | null;
  let lostTheInsert = false;
  try {
    // A person's decision wins over a group mapping: the grant is theirs from here on, and the next sign-in does not undo it
    // Only over the relation the checks above judged: one changed meanwhile was never judged
    before = await db.Grant.findOneAndUpdate(
      { subject: userId, objectType: "project", object: projectId, relation: current ? current.relation : { $exists: false } },
      { $set: { relation, source }, $setOnInsert: { createdBy: user._id } },
      { upsert: !current, returnDocument: "before" }
    )
      .select("relation source")
      .lean();
  } catch (e) {
    if ((e as { code?: number }).code !== 11000) throw e;
    before = null;
    lostTheInsert = true;
  }
  if (lostTheInsert || (current && !before)) {
    // Somebody else's write landed first: theirs if it already says what this one asked, else unjudged
    const now = await db.Grant.findOne({ subject: userId, objectType: "project", object: projectId }).select("relation").lean();
    if (now?.relation === relation) return NextResponse.json({ ok: true, relation });
    return NextResponse.json({ error: CHANGED_MEANWHILE }, { status: 409 });
  }

  // Counted again after the write: another owner stepping down, removed or deactivated at the same
  // moment counted this one as still an owner, as this one counted them (BP-841)
  const managedBefore = before ? (await managing(db, before.relation))(before.relation) : false;
  if (before && managedBefore && !manages(relation) && (await managerCount(db, projectId)) === 0) {
    // An upsert, since a concurrent removal may have taken the row this would put back
    const restored = await db.Grant.updateOne(
      { subject: userId, objectType: "project", object: projectId },
      { $set: { relation: before.relation, source: before.source ?? "manual" }, $setOnInsert: { createdBy: user._id } },
      { upsert: true }
    );
    // Re-created after somebody else removed it: a manager's access granted, so it is recorded
    if (restored.upsertedCount > 0) auditAccess(db, projectId, user._id, target.username, undefined, before.relation);
    return NextResponse.json({ error: LAST_MANAGER }, { status: 409 });
  }

  const takenOver = before?.source === "idp" && source === "manual";
  const changed = before?.relation !== relation;
  if (changed || takenOver) auditAccess(db, projectId, user._id, target.username, before?.relation, relation, takenOver);
  if (changed) {
    void announceAccess(db, {
      projectId,
      recipientId: userId,
      actorId: String(user._id),
      actorName: user.fullName || user.username,
      relation,
      added: !before,
    });
  }

  return NextResponse.json({ ok: true, relation });
});

export const DELETE = withProjectPermission("member.manage", async (request, { params, user, db }) => {
  const { projectId } = await params;
  const userId = new URL(request.url).searchParams.get("userId");
  if (!userId) {
    return NextResponse.json({ error: "userId is required" }, { status: 400 });
  }
  // PUT validates this and DELETE did not, so anything unparseable reached the grant delete and
  // left the handler as a CastError-shaped 500.
  if (!isValidObjectId(userId)) {
    return NextResponse.json({ error: "userId must be an object id" }, { status: 400 });
  }
  // Normalised once, because the check below compares this against a stored subject as strings and
  // BSON accepts a hex id in either case: the same id shouted was a different string and the same
  // row, so it skipped the last-owner refusal while the delete cast it back and removed the grant.
  // Same defect as BP-546, one route over, and reachable here by any board owner.
  const subject = new Types.ObjectId(userId).toString();

  await connectDB();
  const held = await db.Grant.findOne({ subject, objectType: "project", object: projectId }).select("relation").lean();
  // The next sign-in gives a person with no grant whatever the board's group mapping gives them
  if (user.viaMachineCredential && held && (await groupRoleUncovers(db, projectId, held.relation))) {
    return machineRefusal(user, "A token or connection cannot remove somebody from a board whose group mapping could give them more at their next sign-in")!;
  }
  const refused = await refuseRoleChange(db, user, projectId, held?.relation, null);
  if (refused) return refused;
  const manages = await managing(db, held?.relation);
  // A deactivated owner is not one of those counted as keeping the board run, so taking them off
  // can never leave it with fewer (BP-832)
  const subjectActive = !!(await db.User.exists({ _id: subject, deactivatedAt: null }));
  if (subjectActive && manages(held?.relation) && (await managerCount(db, projectId)) <= 1) {
    return NextResponse.json({ error: LAST_MANAGER }, { status: 409 });
  }

  // Read before the delete: nothing after it may turn into a failed response
  const person = await db.User.findById(subject).select("username");
  const removed = await db.Grant.findOneAndDelete({
    subject,
    objectType: "project",
    object: projectId,
    relation: held ? held.relation : { $exists: false },
  })
    .select("relation createdBy source")
    .lean();
  if (held && !removed) return NextResponse.json({ error: CHANGED_MEANWHILE }, { status: 409 });
  // Put back if a concurrent removal or deactivation left the board with no active owner (BP-841)
  if (removed && (await managing(db, removed.relation))(removed.relation) && subjectActive && (await managerCount(db, projectId)) === 0) {
    await db.Grant.updateOne(
      { subject, objectType: "project", object: projectId },
      { $setOnInsert: { relation: removed.relation, createdBy: removed.createdBy, source: removed.source ?? "manual" } },
      { upsert: true }
    );
    // Somebody re-added them in another role meanwhile, so the insert did nothing: they are given
    // back the role they had rather than leave the board with nobody to manage it
    if ((await managerCount(db, projectId)) === 0) {
      const now = await db.Grant.findOneAndUpdate({ subject, objectType: "project", object: projectId }, { $set: { relation: removed.relation } }).select("relation").lean();
      const who = await db.User.findById(subject).select("username");
      auditAccess(db, projectId, user._id, who?.username ?? "a deleted user", now?.relation ?? "member", removed.relation);
    }
    return NextResponse.json({ error: LAST_MANAGER }, { status: 409 });
  }
  if (removed) {
    auditAccess(db, projectId, user._id, person?.username ?? "a deleted user", removed.relation, undefined);
  }

  // Hygiene, NOT containment: what makes a lost board unreadable is the filter on the read
  // routes, which is authoritative and covers every way access can end — including the ones that
  // never touch a grant row, like an instance admin being demoted. Do not "simplify" those
  // readers on the strength of this line; that reopens BP-328 in full.
  //
  // Asked rather than assumed, because deleting a grant is not the same as removing access: an
  // instance admin reaches every board without ever having one. Clearing their backlog here
  // would empty the feed of somebody this call removed nothing from, repeatably.
  // The grant is already gone, so nothing below may turn into a failed response: the caller would
  // be told the removal did not happen when it did. Both queries are logged instead, and both
  // default to leaving the backlog alone — the read filter is what makes it unreadable, so
  // keeping it costs nothing, while deleting it on a guess cannot be undone.
  let stillReaches = true;
  try {
    stillReaches = (await recipientsWithAccess(db, [subject], projectId)).length > 0;
  } catch (err) {
    console.error("Could not tell whether the removed member still reaches the board:", err);
  }

  if (!stillReaches) {
    try {
      await db.Notification.deleteMany({ recipient: subject, project: projectId });
    } catch (err) {
      console.error("Failed to clear notifications for a removed member:", err);
    }
  }

  return NextResponse.json({ ok: true });
});
