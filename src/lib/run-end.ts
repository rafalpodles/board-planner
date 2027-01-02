import type { Types } from "mongoose";
import type { ScopedDb } from "@/lib/db-scope";
import { lastReached } from "@/lib/status-history";

interface Ran {
  projectId: string;
  taskId: string;
  runId: string;
  /** The account the machine acts as, which is who its claim is logged under */
  machine: Types.ObjectId;
}

const momentIn = (value: unknown) => (typeof value === "string" || typeof value === "number" ? new Date(value).valueOf() : NaN);

/** Between which of this server's own times the run can have ended: its claim, and the claim after it if there was one. */
async function boundsOf(db: ScopedDb, { projectId, taskId, runId, machine }: Ran): Promise<{ from: Date; until?: Date } | null> {
  const task = await db.Task.findOne({ _id: taskId, project: projectId }).select("execution.lastRunId execution.startedAt").lean();
  const claimedAt = task?.execution?.startedAt;
  if (!claimedAt) return null;
  if (task.execution.lastRunId === runId) return { from: claimedAt };
  const from = await lastReached(db, projectId, taskId, "active", { user: machine, createdAt: { $lt: claimedAt } });
  return from && { from, until: claimedAt };
}

/**
 * When a run ended by this server's clock. Its age when the record was sent is right on a machine whose clock is wrong,
 * though not where the clock was corrected in between, so the claims bound it. Undefined where either is not known.
 */
export async function runEndedAt(
  db: ScopedDb,
  run: Ran,
  now: Date,
  { sentAt, finishedAt }: { sentAt?: unknown; finishedAt?: unknown }
): Promise<Date | undefined> {
  const age = Math.max(0, momentIn(sentAt) - momentIn(finishedAt));
  if (Number.isNaN(age)) return undefined;
  const bounds = await boundsOf(db, run);
  if (!bounds) return undefined;
  const latest = Math.min(now.valueOf() - age, bounds.until?.valueOf() ?? Infinity);
  return new Date(Math.max(latest, bounds.from.valueOf()));
}
