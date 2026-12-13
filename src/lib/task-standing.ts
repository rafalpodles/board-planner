import { effectiveColumns, type AnyColumn } from "./columns";
import { userIdOf, type TaskStanding } from "./permissions";

export function taskStanding(
  project: { columns?: AnyColumn[] | null } | null | undefined,
  task: { createdBy?: unknown; assignee?: unknown; status: string },
  userId: string | null | undefined
): TaskStanding {
  const column = effectiveColumns(project?.columns).find((c) => c.id === String(task.status));
  return {
    own: !!userId && userIdOf(task.createdBy) === String(userId),
    assigned: !!userId && userIdOf(task.assignee) === String(userId),
    inBacklog: column?.role === "backlog",
  };
}
