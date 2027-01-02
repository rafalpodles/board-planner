import { Types } from "mongoose";
import { connectDB } from "@/lib/db";
import type { ScopedDb } from "@/lib/db-scope";
import { duplicateKeyField } from "@/lib/mongo-errors";
import { parseRemote } from "@/lib/repo-match";
import { projectRepositories } from "@/lib/repositories";
import { lastToEnd, MAX_RUNS_READ } from "@/lib/task-proof";
import { canServe, ownerReachableProjectIds } from "@/lib/worker-service";
import { isJournalCommand, isJournalPath, JOURNAL_BATCH, MAX_JOURNAL_ENTRIES } from "@/lib/run-journal-shapes";
import { ApiRunJournal, ITaskExecution, RUN_JOURNAL_STATES_OF, RunJournalEntry, RunJournalState } from "@/types";

const ID = /^[0-9a-f]{24}$/i;
const BLOCK_KEY = /^[a-z0-9][a-z0-9_-]{0,99}$/i;
const WRITES_TRIED = 3;

type Sent = { seq: number; age: number; key?: string; repositoryId?: string; entry: Pick<RunJournalEntry, "kind" | "state" | "name" | "repair" | "path" | "outside"> };

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** One entry as a worker sent it, or null for anything that is not wholly what the worker's own rules allow. */
export function sentEntry(value: unknown): Sent | null {
  if (typeof value !== "object" || value === null) return null;
  const { seq, age, kind, state, key, repair, path, outside, command, repositoryId } = value as Record<string, unknown>;
  if (!isCount(seq) || seq === 0 || !isCount(age)) return null;
  const at = { seq, age, ...(typeof repositoryId === "string" && ID.test(repositoryId) ? { repositoryId } : {}) };
  const stateOf = (of: keyof typeof RUN_JOURNAL_STATES_OF) =>
    (RUN_JOURNAL_STATES_OF[of] as readonly unknown[]).includes(state) ? (state as RunJournalState) : null;

  switch (kind) {
    case "limit":
      return { seq, age, entry: { kind } };
    case "command":
      if (command !== undefined && !isJournalCommand(command)) return null;
      return { seq, age, entry: { kind, ...(command ? { name: command } : {}) } };
    case "file": {
      const known = stateOf(kind);
      if (!known || (path !== undefined && !isJournalPath(path))) return null;
      return { ...at, entry: { kind, state: known, ...(path ? { path } : outside === true ? { outside } : {}) } };
    }
    case "step":
    case "check": {
      const known = stateOf(kind);
      if (!known || typeof key !== "string" || !BLOCK_KEY.test(key)) return null;
      return { ...at, key, entry: { kind, state: known, ...(kind === "step" && repair === true ? { repair } : {}) } };
    }
    default:
      return null;
  }
}

interface Run {
  project: Types.ObjectId;
  startedAt: Date;
  last: number;
  /** Still under way on this machine */
  held: boolean;
}

// The machine holding the run, or the last to have held one: what a lost connection kept back arrives after the end.
// Never an AgentRun, which any machine of the board can record with a run and a start of its own choosing
async function runOf(db: ScopedDb, { taskId, runId, workerId }: { taskId: string; runId: string; workerId: string }): Promise<Run | null> {
  const [written, task] = await Promise.all([
    db.RunJournal.findOne({ task: taskId, runId, worker: workerId }).sort({ startedAt: -1, first: -1 }).select("startedAt last").lean(),
    db.Task.findById(taskId).select("project execution.workerId execution.runId execution.lastRunId execution.startedAt").lean(),
  ]);
  if (!task) return null;
  const { workerId: holder, runId: held, lastRunId, startedAt } = task.execution ?? {};
  const run = { project: task.project as Types.ObjectId, held: held === runId && holder === workerId };
  if (written) return { ...run, startedAt: written.startedAt, last: written.last };
  if (!startedAt || lastRunId !== runId || holder !== workerId) return null;
  return { ...run, startedAt, last: 0 };
}

async function ownerReaches(db: ScopedDb, workerId: string, project: Types.ObjectId): Promise<boolean> {
  const worker = await db.Worker.findById(workerId).select("owner").lean();
  return !!worker && canServe(await ownerReachableProjectIds(db, worker), String(project));
}

async function namesFor(db: ScopedDb, project: Types.ObjectId, sent: Sent[]) {
  const keys = [...new Set(sent.flatMap(({ key }) => (key ? [key] : [])))];
  const blocks = keys.length ? await db.AgentBlock.find({ key: { $in: keys } }).select("key name").lean() : [];
  const stored = sent.some(({ repositoryId }) => repositoryId)
    ? await db.Project.findById(project).select("repositoryUrl repositories githubRepo gitlabRepo gitlabHost").lean()
    : null;
  return {
    block: new Map(blocks.map(({ key, name }) => [key, name])),
    repository: new Map(stored ? projectRepositories(stored).map(({ id, name, url }) => [id, name || parseRemote(url).repo]) : []),
  };
}

export type Recorded = { ok: true; full: boolean } | { ok: false; status: number; error: string };

/**
 * Adds to a run's journal what a worker says it did. Every name is the board's own, looked up by key or
 * id, so what a worker writes in words is a path and a program's name, both held to one shape.
 */
export async function recordJournal(
  db: ScopedDb,
  by: { taskId: string; runId: string; workerId: string },
  entries: unknown[]
): Promise<Recorded> {
  if (entries.length > JOURNAL_BATCH) return { ok: false, status: 400, error: `at most ${JOURNAL_BATCH} entries at a time` };
  await connectDB();
  const now = Date.now();
  const sent = entries
    .map(sentEntry)
    .filter((entry): entry is Sent => entry !== null)
    .sort((a, b) => a.seq - b.seq);
  const full = sent.some(({ seq }) => seq >= MAX_JOURNAL_ENTRIES);

  for (let tried = 0; tried < WRITES_TRIED; tried += 1) {
    const run = await runOf(db, by);
    if (!run) return { ok: false, status: 409, error: "this worker does not hold that run" };
    if (!run.held && !(await ownerReaches(db, by.workerId, run.project))) {
      return { ok: false, status: 403, error: "this worker's owner no longer reaches that board" };
    }
    const fresh = sent.filter(({ seq }, index) => seq > run.last && seq <= MAX_JOURNAL_ENTRIES && seq !== sent[index - 1]?.seq);
    if (fresh.length === 0) return { ok: true, full };

    const names = await namesFor(db, run.project, fresh);
    const stored = fresh.map(({ seq, age, key, repositoryId, entry }): RunJournalEntry => {
      const at = new Date(Math.max(run.startedAt.getTime(), now - age));
      if (seq === MAX_JOURNAL_ENTRIES) return { seq, at, kind: "limit" };
      const name = key ? names.block.get(key) : undefined;
      const repository = repositoryId ? names.repository.get(repositoryId) : undefined;
      return { seq, at, ...entry, ...(name ? { name } : {}), ...(repository ? { repository } : {}) };
    });
    try {
      await db.RunJournal.create({
        project: run.project,
        task: new Types.ObjectId(by.taskId),
        worker: new Types.ObjectId(by.workerId),
        runId: by.runId,
        startedAt: run.startedAt,
        first: fresh[0].seq,
        last: fresh[fresh.length - 1].seq,
        entries: stored,
      });
      return { ok: true, full };
    } catch (error) {
      // The same batch, sent twice because its answer was lost, is being stored at this moment
      if (!duplicateKeyField(error)) throw error;
    }
  }
  return { ok: false, status: 503, error: "the journal is being written to" };
}

type TaskWithRun = { _id: unknown; project: unknown; execution?: Pick<ITaskExecution, "workerId" | "lastRunId"> };

/**
 * The journal of the task's last run, or null where a later run is known to have ended and left none.
 * `reported` is whether the run recorded as the last to end is this one. Any machine of the board can
 * write such a record, so only one of the run the task names, or a person's, counts as later.
 */
export async function lastRunJournal(db: ScopedDb, { _id, project, execution }: TaskWithRun): Promise<{ startedAt: Date; reported: boolean } | null> {
  const task = String(_id);
  const [journal, records] = await Promise.all([
    db.RunJournal.findOne({ task }).sort({ startedAt: -1, first: -1 }).select("startedAt runId worker").lean(),
    db.AgentRun.find({ project: String(project), task }).sort({ finishedAt: -1 }).limit(MAX_RUNS_READ).select("runId worker finishedAt endedAt").lean(),
  ]);
  if (!journal) return null;
  const { startedAt, runId, worker } = journal;
  const record = lastToEnd(records);
  if (!record) return { startedAt, reported: false };
  const reported = record.runId === runId && String(record.worker) === String(worker);
  const isTheLast = String(record.worker) === execution?.workerId && (!record.runId || record.runId === execution.lastRunId);
  const isLater = (record.endedAt ?? record.finishedAt) >= startedAt && (!record.worker || isTheLast);
  return isLater && !reported ? null : { startedAt, reported };
}

/**
 * The run under way, or the last one where it left a journal. `after` leaves out what the reader has,
 * and `latest` everything but the newest entry.
 */
export async function readJournal(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  { after = 0, latest = false }: { after?: number; latest?: boolean }
): Promise<ApiRunJournal | null> {
  await connectDB();
  const task = await db.Task.findOne({ _id: taskId, project: projectId }).select("project execution.runId execution.startedAt execution.workerId execution.lastRunId").lean();
  if (!task) return null;
  const running = task.execution?.runId ? (task.execution.startedAt ?? null) : null;
  const startedAt = running ?? (await lastRunJournal(db, task))?.startedAt;
  const answer = { runningSince: running?.toISOString() ?? null, startedAt: startedAt?.toISOString() ?? null };
  if (!startedAt) return { ...answer, entries: [] };

  const pages = latest
    ? await db.RunJournal.find({ task: taskId, startedAt }).sort({ first: -1 }).limit(1).select({ entries: { $slice: -1 } }).lean()
    : await db.RunJournal.find({ task: taskId, startedAt, last: { $gt: after } }).sort({ first: 1 }).select("entries").lean();
  const entries = pages.flatMap((page) => page.entries).filter(({ seq }) => seq > after);
  return { ...answer, entries: entries.map((entry) => ({ ...entry, at: new Date(entry.at).toISOString() })) };
}
