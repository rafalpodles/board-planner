import type { ScopedDb } from "./db-scope";
import { permissionsIn, type IdentifiedSubject } from "./grants";
import { mayOnlyAsAssignee, mayOnTask, type TaskAction } from "./permissions";
import { taskStanding } from "./task-standing";

export type TaskVerdict =
  | { kind: "allowed"; asAssignee: boolean }
  | { kind: "missing" }
  | { kind: "refused"; message: string };

const REFUSALS: Record<TaskAction, string> = {
  edit: "Your role on this board does not let you edit this task.",
  move: "Your role on this board does not let you move this task.",
  archive: "Your role on this board does not let you archive this task.",
  delete:
    "Your role on this board does not let you delete this task. Archive it instead: it leaves the board and every list, and can be restored.",
};

const OUT_OF_BACKLOG = "A task you created can be deleted only while it is in a backlog column.";

export async function taskVerdict(
  db: ScopedDb,
  user: IdentifiedSubject,
  projectId: string,
  taskId: string,
  action: TaskAction
): Promise<TaskVerdict> {
  const [task, project, permissions] = await Promise.all([
    db.Task.findOne({ _id: taskId, project: projectId }).select("createdBy assignee status").lean(),
    db.Project.findById(projectId, "columns").lean(),
    permissionsIn(db, user, projectId),
  ]);
  if (!task) return { kind: "missing" };
  const standing = taskStanding(
    project,
    { createdBy: task.createdBy, assignee: task.assignee, status: String(task.status) },
    String(user._id)
  );
  if (mayOnTask(permissions, action, standing)) {
    return { kind: "allowed", asAssignee: mayOnlyAsAssignee(permissions, action, standing) };
  }
  const ownButMoved = action === "delete" && standing.own && permissions.includes("task.delete.own");
  return { kind: "refused", message: ownButMoved ? OUT_OF_BACKLOG : REFUSALS[action] };
}
