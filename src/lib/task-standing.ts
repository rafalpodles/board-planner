import { effectiveColumns, type AnyColumn } from "./columns";
import { createdByOf, type TaskStanding } from "./permissions";

export function taskStanding(
  project: { columns?: AnyColumn[] | null } | null | undefined,
  task: { createdBy?: unknown; status: string },
  userId: string | null | undefined
): TaskStanding {
  const column = effectiveColumns(project?.columns).find((c) => c.id === String(task.status));
  return {
    own: !!userId && createdByOf(task.createdBy) === String(userId),
    inBacklog: column?.role === "backlog",
  };
}
