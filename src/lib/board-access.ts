import { roleWithArticle } from "@/lib/permissions";
import type { ScopedDb } from "@/lib/db-scope";
import { createNotifications } from "@/lib/in-app-notifications";
import { logProjectAudit } from "@/lib/projectAudit";
import { relationLabel } from "@/lib/roles";
import type { ProjectRole } from "@/types";

export function auditAccess(
  db: ScopedDb,
  projectId: string,
  actorId: unknown,
  username: string,
  from: ProjectRole | undefined,
  to: ProjectRole | undefined,
  takenOver = false
): void {
  const action = !from ? "member_added" : !to ? "member_removed" : "member_role_changed";
  const named = async (role: ProjectRole | undefined) => (role ? (await relationLabel(db, role)).toLowerCase() : "no access");
  void (async () => {
    try {
      const change = `${await named(from)} → ${await named(to)}`;
      await logProjectAudit(db, projectId, String(actorId), action, `${username}: ${change}${takenOver ? " (set by hand; the identity provider's group had set it)" : ""}`);
    } catch (err) {
      console.error("Failed to record a board access change:", err);
    }
  })();
}

export async function announceAccess(db: ScopedDb, change: {
  projectId: string;
  recipientId: string;
  actorId: string;
  actorName: string;
  relation: ProjectRole;
  added: boolean;
}): Promise<void> {
  try {
    const project = await db.Project.findById(change.projectId).select("name key").lean();
    const board = project?.name ?? "a board";
    const role = roleWithArticle(change.relation, await relationLabel(db, change.relation));
    await createNotifications(db, {
      type: "board_access",
      projectId: change.projectId,
      actorId: change.actorId,
      recipientIds: [change.recipientId],
      title: change.added
        ? `${change.actorName} added you to ${board} as ${role}`
        : `${change.actorName} made you ${role} of ${board}`,
      email: project
        ? {
            kicker: change.added ? "Added to a board" : "Your role changed",
            taskKey: project.key,
            taskTitle: project.name,
            taskMeta: `You are ${role} of this board`,
            projectRef: project.key,
          }
        : undefined,
    });
  } catch (err) {
    console.error("Failed to announce a board access change:", err);
  }
}
