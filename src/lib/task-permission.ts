import type { ScopedDb } from "./db-scope";
import { permissionsIn, type IdentifiedSubject } from "./grants";
import { roleOf } from "./columns";
import { createdByOf, mayOnTask, type Permission, type TaskAction } from "./permissions";

export type TaskVerdict = { kind: "allowed" } | { kind: "missing" } | { kind: "refused"; message: string };

const REFUSALS: Record<TaskAction, string> = {
  edit: "Your role on this board does not let you edit this task.",
  move: "Your role on this board does not let you move this task.",
  archive: "Your role on this board does not let you archive this task.",
  delete: "Your role on this board does not let you delete this task.",
};

const OUT_OF_BACKLOG = "A task you created can be deleted only while it is in a backlog column.";

export async function taskVerdict(
  db: ScopedDb,
  user: IdentifiedSubject,
  projectId: string,
  taskId: string,
  action: TaskAction,
  held?: readonly Permission[]
): Promise<TaskVerdict> {
  const [task, project, permissions] = await Promise.all([
    db.Task.findOne({ _id: taskId, project: projectId }).select("createdBy status").lean(),
    db.Project.findById(projectId, "columns").lean(),
    held ?? permissionsIn(db, user, projectId),
  ]);
  if (!task) return { kind: "missing" };
  const standing = {
    own: createdByOf(task.createdBy) === String(user._id),
    inBacklog: roleOf(project, String(task.status)) === "backlog",
  };
  if (mayOnTask(permissions, action, standing)) return { kind: "allowed" };
  const ownButMoved = action === "delete" && standing.own && permissions.includes("task.delete.own");
  return { kind: "refused", message: ownButMoved ? OUT_OF_BACKLOG : REFUSALS[action] };
}
