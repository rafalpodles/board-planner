import { connectDB } from "./db";
import type { ScopedDb } from "./db-scope";
import { inOrganisation, outsideOrganisation } from "./organisation-log";

export const BOARD_WATCH_MS = 1_000;

type Watcher = { onChange: () => void; told?: number | null };
type Boards = Map<string, Set<Watcher>>;
type State = {
  organisations: Map<string, { db: ScopedDb; boards: Boards }>;
  timer: ReturnType<typeof setTimeout> | null;
  reading: boolean;
  failing: boolean;
};

// Shared across Next's copies of this module, so a process reads each board once however many routes watch it
const STATE = Symbol.for("board-planner.board-watch");
const shared = globalThis as typeof globalThis & { [STATE]?: State };
const state = (shared[STATE] ??= { organisations: new Map(), timer: null, reading: false, failing: false });

/**
 * Calls `onChange` when the board has changed, whichever process changed it, within about a second.
 * The first call comes when the watch takes hold, changed or not: whoever reads the board after it
 * can miss nothing. A deleted board counts as changed. The answer ends the watch.
 */
export function watchBoard(db: ScopedDb, projectId: string, onChange: () => void): () => void {
  const key = db.organisation.toHexString();
  const organisation = state.organisations.get(key) ?? { db, boards: new Map() };
  const watchers = organisation.boards.get(projectId) ?? new Set();
  const watcher: Watcher = { onChange };
  watchers.add(watcher);
  organisation.boards.set(projectId, watchers);
  state.organisations.set(key, organisation);
  schedule();

  return () => {
    if (!watchers.delete(watcher) || watchers.size > 0) return;
    organisation.boards.delete(projectId);
    if (organisation.boards.size === 0) state.organisations.delete(key);
    if (state.organisations.size === 0 && state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  };
}

function schedule(): void {
  if (state.timer || state.reading || state.organisations.size === 0) return;
  state.timer = setTimeout(() => void tick(), BOARD_WATCH_MS);
  state.timer.unref();
}

async function tick(): Promise<void> {
  state.timer = null;
  state.reading = true;
  try {
    await connectDB();
    const read = await Promise.allSettled(
      [...state.organisations.values()].map(({ db, boards }) => inOrganisation(db.organisation, () => readBoards(db, boards)))
    );
    const failed = read.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    state.failing = false;
  } catch (err) {
    if (!state.failing) {
      outsideOrganisation(() => console.error("Open boards are not told about changes until the database answers:", err));
    }
    state.failing = true;
  } finally {
    state.reading = false;
    schedule();
  }
}

async function readBoards(db: ScopedDb, boards: Boards): Promise<void> {
  const asked = [...boards.keys()];
  const rows = await db.Project.find({ _id: { $in: asked } }).select("boardVersion").lean();
  const versions = new Map(rows.map((row) => [String(row._id), row.boardVersion ?? 0]));
  for (const projectId of asked) {
    const version = versions.get(projectId) ?? null;
    for (const watcher of boards.get(projectId) ?? []) {
      if (watcher.told === version) continue;
      watcher.told = version;
      try {
        watcher.onChange();
      } catch (err) {
        console.error(`A watcher of project ${projectId} failed:`, err);
      }
    }
  }
}
