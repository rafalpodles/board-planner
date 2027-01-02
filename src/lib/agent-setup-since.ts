const KEPT_MS = 24 * 60 * 60_000;
const NEW_BOARD = "agent-setup-since";

const entryOf = (ref: string) => `${NEW_BOARD}:${ref}`;

export interface SetupBoard {
  id: string;
  key: string;
}

function fresh(entry: string): string | null {
  const since = localStorage.getItem(entry);
  return since && Date.now() - new Date(since).getTime() < KEPT_MS ? since : null;
}

/**
 * When this browser opened "Set up with your coding agent": for the board named, by key or id as an
 * address does, or for one still to be made. A named board never borrows the other's, which any visit
 * to New Project starts: a board made by hand since would then pass for one awaiting its first task.
 */
export function readSetupSince(ref?: string): string | null {
  try {
    return ref ? (fresh(entryOf(ref)) ?? fresh(entryOf(ref.toUpperCase()))) : fresh(NEW_BOARD);
  } catch {
    return null;
  }
}

/** Under both of the board's names, since an invitation opens it by id and the app by key */
export function keepSetupSince(since: string, board?: SetupBoard) {
  try {
    for (const entry of board ? [entryOf(board.id), entryOf(board.key)] : [NEW_BOARD]) localStorage.setItem(entry, since);
  } catch {
    /* a private window keeps nothing; the screen still works for this visit */
  }
}

/** The moment is spent once its first task is handed over, wherever this board could still read it */
export function endSetup(since: string, board: SetupBoard) {
  try {
    for (const entry of [entryOf(board.id), entryOf(board.key)]) localStorage.removeItem(entry);
    if (localStorage.getItem(NEW_BOARD) === since) localStorage.removeItem(NEW_BOARD);
  } catch {
    /* as above */
  }
}
