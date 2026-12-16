import type { Types } from "mongoose";
import type { ScopedDb } from "@/lib/db-scope";
import { managerCount } from "@/lib/grants";
import { permissionsOfRelations, relationLabel } from "@/lib/roles";
import type { Permission } from "@/lib/permissions";
import { logInstanceAudit } from "@/lib/instanceAudit";
import { providerFor } from "@/lib/oidc/providers";
import { organisationDomain } from "@/lib/organisation-host";
import { logProjectAudit } from "@/lib/projectAudit";
import type { GroupRole, IUser, ProjectRole } from "@/types";

// The role holding the most permissions wins; a role the organisation has since deleted is no role at all
function wanted(map: GroupRole[], groups: string[], held: Map<string, ReadonlySet<Permission>>): ProjectRole | null {
  let best: ProjectRole | null = null;
  const rank = (role: ProjectRole) => held.get(role)?.size ?? 0;
  for (const { group, role } of map) {
    if (!groups.includes(group) || !held.has(role)) continue;
    if (best === null || rank(role) > rank(best)) best = role;
  }
  return best;
}

// Sign-in gives the matched role with the most permissions, so a lowered or removed mapping can hand a person
// another group's role instead. Whatever groups a person is in, the winner before and after over them is also the
// winner over the pair of those two winners' groups, so checking every single group and every pair covers them all.
export async function groupRoleMapWidens(db: ScopedDb, before: GroupRole[], after: GroupRole[]): Promise<boolean> {
  const held = await permissionsOfRelations(db, [...before, ...after].map((m) => m.role));
  const groups = [...new Set([...before, ...after].map((m) => m.group))];
  const widens = (inGroups: string[]) => {
    const was = wanted(before, inGroups, held);
    const now = wanted(after, inGroups, held);
    if (now === null) return false;
    const kept = was === null ? undefined : held.get(was);
    return [...(held.get(now) ?? [])].some((permission) => !kept?.has(permission));
  };
  for (let i = 0; i < groups.length; i++) {
    if (widens([groups[i]])) return true;
    for (let j = i + 1; j < groups.length; j++) if (widens([groups[i], groups[j]])) return true;
  }
  return false;
}

export async function groupRoleUncovers(db: ScopedDb, projectId: string, relation: ProjectRole): Promise<boolean> {
  const map = (await db.Project.findById(projectId).select("groupRoleMap").lean())?.groupRoleMap ?? [];
  if (map.length === 0) return false;
  const held = await permissionsOfRelations(db, [relation, ...map.map((m) => m.role)]);
  const kept = held.get(relation);
  return map.some((m) => [...(held.get(m.role) ?? [])].some((permission) => !kept?.has(permission)));
}

/**
 * At each sign-in through the generic OIDC provider, the groups in the person's ID token decide which boards they hold a
 * grant on, by each board's own group mapping. Only grants the mapping made (`source: "idp"`) are ever changed or
 * removed: a grant somebody made by hand is theirs. A token with no groups claim at all says nothing, so it changes
 * nothing; and the last person who can manage a board's members is never demoted or removed. Nothing re-reads the groups between sign-ins.
 */
export async function applyGroupRoles(db: ScopedDb, user: IUser, providerId: string, groups: string[], groupsKnown: boolean | undefined): Promise<void> {
  if (providerId !== "oidc" || !groupsKnown || user.kind === "machine" || user.deactivatedAt) return;
  // In the cloud the groups come from the organisation's own provider, which it has only while its plan includes one
  if (organisationDomain() !== null && !(await providerFor(db, "oidc"))) return;

  const boards = await db.Project.find({ "groupRoleMap.0": { $exists: true } }).select("name key groupRoleMap").lean();
  for (const board of boards) {
    try {
      await reconcile(db, user, board, groups);
    } catch (err) {
      // One board's failure must not stop a person signing in, or the boards after it
      console.error(`Could not apply the group mapping of ${board.key} to ${user.username}:`, err);
    }
  }
}

async function reconcile(db: ScopedDb, user: IUser, board: { _id: Types.ObjectId; key: string; groupRoleMap?: GroupRole[] }, groups: string[]) {
  const map = board.groupRoleMap ?? [];
  const where = { subject: user._id, objectType: "project" as const, object: board._id };
  const current = await db.Grant.findOne(where).select("relation source").lean();
  if (current && (current.source ?? "manual") !== "idp") return;
  const held = await permissionsOfRelations(db, [...map.map((m) => m.role), current?.relation]);
  const want = wanted(map, groups, held);

  const projectId = String(board._id);
  if (want && !current) {
    const made = await db.Grant.updateOne(where, { $setOnInsert: { relation: want, source: "idp", createdBy: null } }, { upsert: true });
    if (made.upsertedCount > 0) await record(db, user, board, projectId, undefined, want, "member_added");
    return;
  }
  if (!current) return;
  if (want === current.relation) return;

  const manages = (role: ProjectRole | null) => !!role && !!held.get(role)?.has("member.manage");
  const losesOwner = manages(current.relation) && !manages(want);
  if (losesOwner && (await managerCount(db, projectId)) <= 1) return;

  if (want) {
    const changed = await db.Grant.updateOne({ ...where, source: "idp" }, { $set: { relation: want } });
    if (changed.modifiedCount === 0) return;
  } else {
    const removed = await db.Grant.deleteOne({ ...where, source: "idp" });
    if (removed.deletedCount === 0) return;
  }
  // Two last owners signing in at once each counted the other: one of them stays. Only the mapping's own row is put
  // back: a grant somebody made by hand meanwhile is theirs, whatever it says
  if (losesOwner && (await managerCount(db, projectId)) === 0) {
    const back = want
      ? (await db.Grant.updateOne({ ...where, source: "idp" }, { $set: { relation: current.relation } })).modifiedCount > 0
      : (await db.Grant.updateOne(where, { $setOnInsert: { relation: current.relation, source: "idp", createdBy: null } }, { upsert: true })).upsertedCount > 0;
    // Put back: nothing changed. Not, because a grant made by hand took its place meanwhile: the change stands and is recorded
    if (back) return;
  }
  await record(db, user, board, projectId, current.relation, want ?? undefined, want ? "member_role_changed" : "member_removed");
}

async function record(db: ScopedDb, user: IUser, board: { key: string }, projectId: string, from: ProjectRole | undefined, to: ProjectRole | undefined, action: "member_added" | "member_role_changed" | "member_removed") {
  const named = async (role: ProjectRole | undefined) => (role ? (await relationLabel(db, role)).toLowerCase() : "no access");
  const change = `${await named(from)} → ${await named(to)}`;
  void logProjectAudit(db, projectId, user._id as never, action, `${user.username}: ${change} (by the identity provider's group mapping)`);
  void logInstanceAudit(db, { action: "user_role_changed", user: null, actorUsername: "", target: user.username, detail: `${board.key}: ${change}, by the identity provider's group mapping` });
}
