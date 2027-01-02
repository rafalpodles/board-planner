import type { ApiWaitingFor, ITask } from "@/types";
import type { ScopedDb } from "@/lib/db-scope";
import { getProjectColumns } from "@/lib/columns";
import { ACCEPTING_SETTLES, handoverOf, refIdOf } from "@/lib/handover";
import { PM_USERNAME, pmUserId } from "@/lib/pm/pm-user";
import { columnWaits } from "@/lib/task-activity";
import { waitsForAnAnswer } from "@/lib/task-decisions";
import { whyUnanswerable } from "@/lib/task-question-record";
import { MAX_EXECUTION_ATTEMPTS } from "@/lib/task-service";
import { projectRunsWorkers } from "@/lib/worker-gate";

export interface BoardActivity {
  waitingFor?: ApiWaitingFor;
  activeSince?: string;
}

type Row = Pick<ITask, "_id" | "status" | "assignee" | "assignedBy" | "pmAssignedFor" | "agent" | "execution" | "hold" | "question" | "decision" | "archivedAt">;
type Columns = ReturnType<typeof getProjectColumns>;

const idOf = (ref: unknown) => refIdOf(ref as Parameters<typeof refIdOf>[0] | undefined);

function awaitsAcceptance(task: Row, columns: Columns, pm: string | null): boolean {
  const person = (ref: unknown) => {
    const id = idOf(ref);
    return id && { _id: id, username: id === pm ? PM_USERNAME : "" };
  };
  const handover = handoverOf(
    {
      agent: idOf(task.agent),
      assignee: person(task.assignee),
      assignedBy: person(task.assignedBy),
      pmAssignedFor: idOf(task.pmAssignedFor),
      status: task.status,
      attemptsExhausted: (task.execution?.attempts ?? 0) >= MAX_EXECUTION_ATTEMPTS,
    } as Parameters<typeof handoverOf>[0],
    columns
  );
  return !handover.runs && handover.problems.some(({ reason }) => ACCEPTING_SETTLES.has(reason));
}

/**
 * When each of these tasks entered the column it is in, from its history. A task is left out when the
 * history does not show it: a move whose row was lost, or a task made in the column before that was recorded.
 */
export async function enteredColumnAt(db: ScopedDb, tasks: Pick<Row, "_id" | "status">[]): Promise<Map<string, Date>> {
  if (tasks.length === 0) return new Map();
  const rows = await db.ActivityLog.find({
    task: { $in: tasks.map((task) => task._id) },
    action: { $in: ["status_changed", "created"] },
  })
    .select("task newValue createdAt")
    .lean();

  // A row with no date cannot be put in order, so it stands last and leaves the time unknown
  const writtenAt = (row: (typeof rows)[number]) => row.createdAt?.getTime() ?? Infinity;
  const last = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const known = last.get(String(row.task));
    const newer = !known || writtenAt(row) > writtenAt(known) || (writtenAt(row) === writtenAt(known) && String(row._id) > String(known._id));
    if (newer) last.set(String(row.task), row);
  }
  return new Map(
    tasks.flatMap((task) => {
      const row = last.get(String(task._id));
      return row?.createdAt && row.newValue === task.status ? [[String(task._id), row.createdAt] as const] : [];
    })
  );
}

/** When a refused change was offered, while it still waits for its first answer */
export function verdictSince(decision: Row["decision"]): string | undefined {
  return decision?.state === "pending" && decision.createdAt ? new Date(decision.createdAt).toISOString() : undefined;
}

/**
 * What the board's rows say beside the run and the hold they already carry: what a task waits for a
 * person for, and since when a person has had it in an active column. Instants only, never an age,
 * so an unchanged board is answered with 304.
 */
export async function boardActivity(db: ScopedDb, projectId: string, tasks: Row[]): Promise<Map<string, BoardActivity>> {
  const activity = new Map<string, BoardActivity>();
  const project = await db.Project.findById(projectId).select("columns worker").lean();
  const columns = getProjectColumns(project);
  const roleOf = new Map(columns.map((column) => [column.id, column.role]));
  const open = tasks.filter((task) => !task.archivedAt && roleOf.get(task.status) !== "done");

  const handedOver = projectRunsWorkers(project?.worker)
    ? open.filter((task) => task.agent && task.assignee && roleOf.get(task.status) === "approved" && idOf(task.assignedBy) !== idOf(task.assignee))
    : [];
  const pm = handedOver.length > 0 ? await pmUserId(db) : null;
  const unaccepted = new Set(handedOver.filter((task) => awaitsAcceptance(task, columns, pm)));

  const dated: Row[] = [];
  for (const task of open) {
    if (task.question && !whyUnanswerable(task, String(task.question._id))) {
      activity.set(String(task._id), { waitingFor: { reason: task.question.kind, since: new Date(task.question.askedAt).toISOString() } });
      continue;
    }
    if (waitsForAnAnswer(task.decision)) {
      const since = verdictSince(task.decision);
      activity.set(String(task._id), { waitingFor: { reason: "verdict", ...(since && { since }) } });
      continue;
    }
    const reason = unaccepted.has(task) ? "handover" : columnWaits(columns, task.status);
    const withAPerson = roleOf.get(task.status) === "active" && task.assignee && !task.execution?.runId && !task.hold;
    if (reason) activity.set(String(task._id), { waitingFor: { reason } });
    if (reason || withAPerson) dated.push(task);
  }

  for (const [id, at] of await enteredColumnAt(db, dated)) {
    const waitingFor = activity.get(id)?.waitingFor;
    const since = at.toISOString();
    activity.set(id, waitingFor ? { waitingFor: { ...waitingFor, since } } : { activeSince: since });
  }
  return activity;
}
