import { Types } from "mongoose";
import { connectDB } from "./db";
import { IInvitation, IInvitationBoard } from "@/types";
import type { ScopedDb } from "@/lib/db-scope";
import { permissionsOfRelations } from "@/lib/roles";

export interface AuthorityAtAcceptance {
  role: "admin" | "member";
  boards: IInvitationBoard[];
}

/**
 * What an invitation may still grant when it is spent, rather than what it said when it was sent:
 * an inviter demoted or deleted during the seven days does not get to grant through a link that
 * outlived their standing. Null means nothing it carries is still backed by anybody.
 */
export async function authorityAtAcceptance(
  db: ScopedDb,
  invitation: Pick<IInvitation, "role" | "boards" | "invitedBy">
): Promise<AuthorityAtAcceptance | null> {
  await connectDB();
  const id = (v: Types.ObjectId | string) => String(v);
  const peopleIds = [invitation.invitedBy, ...invitation.boards.map((b) => b.addedBy)];
  const projectIds = invitation.boards.map((b) => b.project);

  const [people, projects, ownerships] = await Promise.all([
    // Deactivated is the plainest loss of standing there is (BP-832)
    db.User.find({ _id: { $in: peopleIds }, deactivatedAt: null }).select("role kind").lean(),
    db.Project.find({ _id: { $in: projectIds } }).select("_id").lean(),
    db.Grant.find({
      objectType: "project",
      subject: { $in: peopleIds },
      object: { $in: projectIds },
    })
      .select("subject object relation")
      .lean(),
  ]);

  const living = new Set(people.map((p) => id(p._id)));
  const admins = new Set(
    people.filter((p) => p.role === "admin" && p.kind !== "machine").map((p) => id(p._id))
  );
  const existing = new Set(projects.map((p) => id(p._id)));
  const held = await permissionsOfRelations(db, [...ownerships.map((g) => g.relation), ...invitation.boards.map((b) => b.relation)]);
  const holdingOf = new Map(ownerships.map((g) => [`${id(g.subject)}:${id(g.object)}`, held.get(g.relation)]));
  // Still able to manage the board's members, and still holding everything the role they offered gives (BP-1181)
  const backs = (b: IInvitationBoard) => {
    const mine = holdingOf.get(`${id(b.addedBy)}:${id(b.project)}`);
    const offered = held.get(b.relation);
    return !!mine && !!offered && mine.has("member.manage") && [...offered].every((p) => mine.has(p));
  };

  const inviterIsAdmin = admins.has(id(invitation.invitedBy));
  if (invitation.role === "admin" && !inviterIsAdmin) return null;

  const boards = invitation.boards.filter(
    (b) =>
      existing.has(id(b.project)) &&
      living.has(id(b.addedBy)) &&
      held.has(b.relation) &&
      (admins.has(id(b.addedBy)) || backs(b))
  );
  if (!inviterIsAdmin && boards.length === 0) return null;

  return { role: invitation.role, boards };
}
