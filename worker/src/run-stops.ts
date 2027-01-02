import type { RunGuard } from "./commands.js";

/** A run of this machine that a person ended from its task (BP-1278). */
export interface RunStop {
  runId: string;
  projectId: string;
  taskId: string;
  by: string;
}

/** What a run is aborted with when a person stopped it, as distinct from the machine being stopped. */
export class StoppedByPerson {
  constructor(readonly by: string) {}
}

const ID = /^[0-9a-f]{24}$/;
const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_NAME_CHARS = 100;
const REMEMBERED = 50;

export function parseStops(value: unknown): RunStop[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const stop = parseStop(entry);
    return stop ? [stop] : [];
  });
}

export function parseStop(value: unknown): RunStop | null {
  if (typeof value !== "object" || value === null) return null;
  const { runId, projectId, taskId, by } = value as Record<string, unknown>;
  if (typeof runId !== "string" || !RUN_ID.test(runId)) return null;
  if (typeof projectId !== "string" || !ID.test(projectId) || typeof taskId !== "string" || !ID.test(taskId)) return null;
  const name = typeof by === "string" ? by.replace(/[^\p{L}\p{M}\p{N} .'()-]+/gu, " ").replace(/\s+/g, " ").trim() : "";
  return { runId, projectId, taskId, by: name.slice(0, MAX_NAME_CHARS) || "somebody" };
}

export interface RunStops {
  /** Before the claim is sent: from here on a stop for that run is about this process. */
  claiming(runId: string): void;
  /** The claim came back with no task. */
  notClaimed(runId: string): void;
  /** The claim failed without saying whether the board gave it one. */
  claimFailed(runId: string): void;
  /** The run can be aborted from now on, and is at once if its stop came first. */
  started(runId: string): void;
  ended(runId: string): void;
  ask(stop: RunStop): void;
}

/**
 * The board repeats a stop on every answer until the run has ended there, so the same one arrives many
 * times and at any moment of the run's life. Only the run it names is touched. One this process is not
 * running is handed to `settleLost`: it belongs to a worker that died with it, or is one whose claim was
 * never answered here (`unanswered`).
 */
export function createRunStops(deps: {
  runs: Pick<RunGuard, "abort">;
  settleLost: (stop: RunStop, unanswered: boolean) => Promise<void>;
  log: (message: string) => void;
}): RunStops {
  const ahead = new Set<string>();
  const waiting = new Map<string, RunStop>();
  const over = new Set<string>();
  const unanswered = new Set<string>();
  const settling = new Set<string>();
  let running: string | null = null;
  let aborted = false;

  function remember(runs: Set<string>, runId: string): void {
    runs.add(runId);
    if (runs.size > REMEMBERED) runs.delete(runs.values().next().value as string);
  }

  function forget(runId: string): void {
    ahead.delete(runId);
    waiting.delete(runId);
  }

  function abort(stop: RunStop): void {
    if (aborted) return;
    aborted = true;
    deps.log(`task ${stop.taskId}: ${stop.by} stopped run ${stop.runId}`);
    deps.runs.abort(new StoppedByPerson(stop.by));
  }

  return {
    claiming(runId) {
      ahead.add(runId);
    },

    notClaimed: forget,

    claimFailed(runId) {
      forget(runId);
      remember(unanswered, runId);
    },

    started(runId) {
      ahead.delete(runId);
      running = runId;
      aborted = false;
      const stop = waiting.get(runId);
      waiting.delete(runId);
      if (stop) abort(stop);
    },

    ended(runId) {
      forget(runId);
      if (running === runId) running = null;
      remember(over, runId);
    },

    ask(stop) {
      if (stop.runId === running) return abort(stop);
      if (ahead.has(stop.runId)) {
        waiting.set(stop.runId, stop);
        return;
      }
      // Its outcome is on its way to the board, or waiting in the outbox
      if (over.has(stop.runId) || settling.has(stop.runId)) return;
      settling.add(stop.runId);
      void deps
        .settleLost(stop, unanswered.has(stop.runId))
        .catch((error) => deps.log(`task ${stop.taskId}: could not end run ${stop.runId}: ${String(error)}`))
        .finally(() => settling.delete(stop.runId));
    },
  };
}
