import type { ApiBoardTask, ApiWaitingFor, WaitingReason } from "@/types";
import { type AnyColumn, effectiveColumns } from "@/lib/columns";
import { explicitEscalationColumnId } from "@/lib/escalation";
import { runStateOf } from "@/lib/run-state";

export const ACTIVITIES = ["working", "waiting", "quiet"] as const;
export type Activity = (typeof ACTIVITIES)[number];

/** The activity filter's value for "in any of the three groups" */
export const ANY_ACTIVITY = "any";

export const ACTIVITY_LABELS: Record<Activity, string> = {
  working: "Being Worked On",
  waiting: "Waiting for a Person",
  quiet: "Gone Quiet",
};

export const NOTHING_IN_GROUP: Record<Activity, string> = {
  working: "Nothing is being worked on.",
  waiting: "Nothing waits for a person.",
  quiet: "Nothing has gone quiet.",
};

export const NOTHING_LEFT_BY_FILTERS = "Nothing here matches the filters.";

export const isActivityFilter = (value: string): boolean =>
  value === ANY_ACTIVITY || (ACTIVITIES as readonly string[]).includes(value);

export const activityFilterLabel = (value: string): string =>
  ACTIVITY_LABELS[value as Activity] ?? "In Any Group";

/** The columns a task waits for a person in. Ordinary review is not one: only the column the board hands work to people in */
export function columnWaits(columns: AnyColumn[] | null | undefined, status: string): WaitingReason | undefined {
  const board = effectiveColumns(columns);
  if (board.find((column) => column.id === status)?.role === "blocked") return "blocked";
  return explicitEscalationColumnId(board) === status ? "escalated" : undefined;
}

export type TaskActivity = { group: Activity; waitingFor?: ApiWaitingFor };

/** The moment a task's ages count to, by the server's clock: the browser's may be hours off. Undefined when no server told it */
export function readTimeOf(task: ApiBoardTask): number | undefined {
  const at = task.asOf ?? task.execution?.asOf;
  return at ? Date.parse(at) : undefined;
}

/** The one group a task is in, or null. Waiting wins: what a person must do is not hidden behind who holds the task */
export function activityReader(columns: AnyColumn[] | null | undefined) {
  const board = effectiveColumns(columns);
  const roles = new Map(board.map((column) => [column.id, column.role]));

  return (task: ApiBoardTask): TaskActivity | null => {
    const role = roles.get(task.status);
    if (task.archivedAt || role === "done") return null;

    const column = columnWaits(board, task.status);
    const waitingFor = task.waitingFor ?? (column && { reason: column });
    if (waitingFor) return { group: "waiting", waitingFor };

    const run = runStateOf(task.execution);
    if (run) return { group: run === "quiet" ? "quiet" : "working" };
    if (task.hold) return { group: task.hold.quiet ? "quiet" : "working" };
    return role === "active" && task.assignee ? { group: "working" } : null;
  };
}

type Worked = Pick<ApiBoardTask, "status" | "waitingFor" | "activeSince">;

/** A row after a change made in the browser. One that left its column loses what the server had worked out from that column */
export function withoutOldActivity<T extends Worked>(before: Worked, after: T): T {
  if (before.status === after.status) return after;
  return { ...after, activeSince: undefined, waitingFor: after.waitingFor?.reason === "verdict" ? after.waitingFor : undefined };
}

/** Whether a move or a new assignee made here leaves the row with an old reason, or with no time. A hand-over it begins may wait for the next poll */
export function activityNeedsReading(columns: AnyColumn[] | null | undefined, before: ApiBoardTask, after: ApiBoardTask): boolean {
  if (before.status !== after.status ? before.waitingFor || before.activeSince : ["handover", "question", "plan"].includes(before.waitingFor?.reason ?? "")) return true;
  const row = withoutOldActivity(before, after);
  const now = activityReader(columns)(row);
  if (!now || (!now.waitingFor && (row.hold || runStateOf(row.execution)))) return false;
  return !(now.waitingFor ? now.waitingFor.since : row.activeSince);
}
