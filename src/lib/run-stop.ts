import { logActivity } from "@/lib/activity";
import { connectDB } from "@/lib/db";
import type { ScopedDb } from "@/lib/db-scope";
import { EXECUTION_LEASE_MS } from "@/lib/execution-lease";
import { endOverdueStop } from "@/lib/task-service";
import { displayNameOf, plainName } from "@/lib/usernames";
import { STOP_RUN } from "@/lib/worker-capabilities";
import { publishRunStop } from "@/lib/worker-events";
import { WORKER_STALE_MS } from "@/lib/worker-service";
import type { ApiRunStop, ITaskExecution, WorkerRunStop } from "@/types";

export const STOP_NEEDS_A_PERSON = "Stopping a run needs a person signed in to the app";
export const NOT_YOURS_TO_STOP =
  "Only the assignee, the machine's owner or a worker manager can stop this run.";
export const NO_RUN = "This run has already ended.";
export const ANOTHER_RUN = "This run has ended and a new one has started.";
export const WORKER_TOO_OLD = "Update Board Planner Worker on that machine.";
export const MACHINE_REMOVED = "Its machine was removed. Try again later.";

export type StopResult = { ok: true } | { ok: false; status: number; error: string };

interface Stopper {
  userId: string;
  managesWorkers: boolean;
  viaMachineCredential?: boolean;
}

type Machine = { owner?: unknown; capabilities?: string[]; lastSeenAt?: Date | null } | null;

function machineOf(db: ScopedDb, execution: Pick<ITaskExecution, "workerId"> | undefined): Promise<Machine> {
  if (!execution?.workerId) return Promise.resolve(null);
  return db.Worker.findById(execution.workerId).select("owner capabilities lastSeenAt").lean<Machine>();
}

const ownsMachine = (machine: Machine, userId: string) => !!machine?.owner && String(machine.owner) === userId;
const isLeaseOver = (execution: Pick<ITaskExecution, "startedAt">) =>
  !!execution.startedAt && Date.now() - new Date(execution.startedAt).getTime() > EXECUTION_LEASE_MS;
function cannotBeTold(machine: Machine): string | null {
  if (!machine) return MACHINE_REMOVED;
  return machine.capabilities?.includes(STOP_RUN) ? null : WORKER_TOO_OLD;
}

/**
 * Asks the machine running this task to end that one run. `startedAt` is which run the person was
 * looking at; what the write is matched on is that run's id, so a request that arrives once the task
 * is running again, or has been handed to somebody else, marks nothing.
 */
export async function askToStop(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  startedAt: string,
  who: Stopper
): Promise<StopResult> {
  await connectDB();
  const task = await db.Task.findOne({ _id: taskId, project: projectId }).select("execution assignee").lean();
  if (!task) return { ok: false, status: 404, error: "Task not found" };

  const { execution } = task;
  const machine = await machineOf(db, execution);
  const byRight = who.managesWorkers || ownsMachine(machine, who.userId);
  if (!byRight && String(task.assignee ?? "") !== who.userId) {
    return { ok: false, status: 403, error: NOT_YOURS_TO_STOP };
  }

  if (!execution?.runId) return { ok: false, status: 409, error: NO_RUN };
  const { runId, workerId } = execution;
  if (!execution.startedAt || new Date(execution.startedAt).getTime() !== Date.parse(startedAt)) {
    return { ok: false, status: 409, error: ANOTHER_RUN };
  }
  const leaseOver = isLeaseOver(execution);
  const unreachable = leaseOver ? null : cannotBeTold(machine);
  if (unreachable) return { ok: false, status: 409, error: unreachable };

  const marked = await db.Task.updateOne(
    {
      _id: taskId,
      project: projectId,
      "execution.runId": runId,
      "execution.stop.runId": { $ne: runId },
      ...(byRight ? {} : { assignee: who.userId }),
    },
    { $set: { "execution.stop": { runId, by: who.userId, at: new Date() } } }
  );
  if (marked.matchedCount === 0) {
    const now = await db.Task.findOne({ _id: taskId, project: projectId }).select("execution assignee").lean();
    if (now?.execution?.runId === runId && now.execution.stop?.runId === runId) {
      if (leaseOver) await endOverdueStop(db, projectId, taskId, runId);
      return { ok: true };
    }
    if (now?.execution?.runId === runId) return { ok: false, status: 403, error: NOT_YOURS_TO_STOP };
    return { ok: false, status: 409, error: now?.execution?.runId ? ANOTHER_RUN : NO_RUN };
  }

  await logActivity(db, projectId, taskId, who.userId, "stop_asked");
  publishRunStop(workerId, { runId, projectId, taskId, by: plainName(await displayNameOf(db, who.userId)) });
  if (leaseOver) await endOverdueStop(db, projectId, taskId, runId);
  return { ok: true };
}

/** Every run of this machine that somebody stopped and that has not ended yet. */
export async function stopsFor(db: ScopedDb, workerId: string): Promise<WorkerRunStop[]> {
  await connectDB();
  const tasks = await db.Task.find(
    { "execution.stop.runId": { $exists: true }, "execution.workerId": workerId },
    "project execution.runId execution.stop"
  ).lean();
  const asked = tasks.filter((task) => task.execution?.stop && task.execution.stop.runId === task.execution.runId);
  return Promise.all(
    asked.map(async (task) => ({
      runId: task.execution.runId,
      projectId: String(task.project),
      taskId: String(task._id),
      by: plainName(await displayNameOf(db, String(task.execution.stop!.by))),
    }))
  );
}

/** What the task's page needs to offer the button, or to say why it cannot be used. */
export async function runStopView(
  db: ScopedDb,
  task: { execution?: ITaskExecution; assignee?: unknown },
  who: Stopper
): Promise<ApiRunStop | undefined> {
  const { execution } = task;
  if (!execution?.runId) return undefined;
  const machine = await machineOf(db, execution);
  const assignee = (task.assignee as { _id?: unknown } | null)?._id ?? task.assignee;
  const mayStop = who.managesWorkers || ownsMachine(machine, who.userId) || String(assignee ?? "") === who.userId;
  const unavailable = isLeaseOver(execution) ? null : cannotBeTold(machine);
  const seenAt = machine?.lastSeenAt ? new Date(machine.lastSeenAt).getTime() : NaN;
  return {
    allowed: mayStop && !who.viaMachineCredential,
    ...(execution.stop?.runId === execution.runId ? { askedBy: await displayNameOf(db, String(execution.stop.by)) } : {}),
    ...(unavailable ? { unavailable } : {}),
    machineSilent: !(Date.now() - seenAt <= WORKER_STALE_MS),
    leaseOver: isLeaseOver(execution),
  };
}
