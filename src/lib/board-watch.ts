import { Types } from "mongoose";
import { connectDB } from "./db";
import type { ScopedDb } from "./db-scope";
import { inOrganisation, outsideOrganisation } from "./organisation-log";

export const BOARD_WATCH_MS = 1_000;

type Watcher = { onChange: () => void; told?: number | null };
type Watched = { db: ScopedDb; boards: Map<string, Set<Watcher>>; failing: boolean };
type State = {
  organisations: Map<string, Watched>;
  timer: ReturnType<typeof setTimeout> | null;
  reading: boolean;
  unreachable: boolean;
};

// Shared across Next's copies of this module, so a process reads each board once however many routes watch it
const STATE = Symbol.for("board-planner.board-watch");
const shared = globalThis as typeof globalThis & { [STATE]?: State };
const state = (shared[STATE] ??= { organisations: new Map(), timer: null, reading: false, unreachable: false });

/**
 * Calls `onChange` when the board has changed, whichever process changed it, within about a second.
 * The first call comes when the watch takes hold, changed or not: whoever reads the board after it
 * can miss nothing. A deleted board counts as changed. The answer ends the watch. Throws for a
 * `projectId` that is no ObjectId.
 */
export function watchBoard(db: ScopedDb, projectId: string, onChange: () => void): () => void {
  const board = new Types.ObjectId(projectId).toHexString();
  const key = db.organisation.toHexString();
  const organisation: Watched = state.organisations.get(key) ?? { db, boards: new Map(), failing: false };
  const watchers = organisation.boards.get(board) ?? new Set();
  const watcher: Watcher = { onChange };
  watchers.add(watcher);
  organisation.boards.set(board, watchers);
  state.organisations.set(key, organisation);
  schedule();

  return () => {
    if (!watchers.delete(watcher) || watchers.size > 0) return;
    organisation.boards.delete(board);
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
    state.unreachable = false;
    await Promise.all([...state.organisations.values()].map((watched) => inOrganisation(watched.db.organisation, () => readOrganisation(watched))));
  } catch (err) {
    if (!state.unreachable) {
      outsideOrganisation(() => console.error("Open boards are not told about changes until the database answers:", err));
    }
    state.unreachable = true;
  } finally {
    state.reading = false;
    schedule();
  }
}

async function readOrganisation(watched: Watched): Promise<void> {
  try {
    await readBoards(watched);
    watched.failing = false;
  } catch (err) {
    if (!watched.failing) console.error("This organisation's open boards are not told about changes until they can be read:", err);
    watched.failing = true;
  }
}

async function readBoards({ db, boards }: Watched): Promise<void> {
  const asked = [...boards.keys()];
  const rows = await db.Project.find({ _id: { $in: asked } }).select("boardVersion").lean();
  const versions = new Map(rows.map((row) => [String(row._id), row.boardVersion ?? 0]));
  for (const projectId of asked) {
    const version = versions.get(projectId) ?? null;
    const watchers = boards.get(projectId) ?? new Set();
    for (const watcher of [...watchers]) {
      if (!watchers.has(watcher) || watcher.told === version) continue;
      watcher.told = version;
      try {
        watcher.onChange();
      } catch (err) {
        console.error(`A watcher of project ${projectId} failed:`, err);
      }
    }
  }
}
