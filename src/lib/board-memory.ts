import type { ApiBoardTask, ApiProject, ApiSprint } from "@/types";

/** What a board last showed, kept for the life of the page so that coming back to it draws at once. */
export interface RememberedBoard {
  project: ApiProject;
  sprints: ApiSprint[];
  tasks: ApiBoardTask[];
  olderDone: { hidden: number; days: number } | null;
  scope: string;
  /** Null when the list was changed here, so the server has to send its own */
  tag: string | null;
}

export const KEPT_BOARDS = 5;
export const KEPT_MS = 15 * 60_000;

const boards = new Map<string, RememberedBoard & { confirmedAt: number }>();

export function rememberBoard(view: string, board: RememberedBoard): void {
  const confirmedAt = boards.get(view)?.confirmedAt ?? Date.now();
  boards.delete(view);
  boards.set(view, { ...board, confirmedAt });
  if (boards.size > KEPT_BOARDS) boards.delete(boards.keys().next().value!);
}

/** The server has just answered for this view, whether or not anything on it changed. */
export function confirmBoard(view: string): void {
  const board = boards.get(view);
  if (board) board.confirmedAt = Date.now();
}

export function recallBoard(view: string): RememberedBoard | null {
  const board = boards.get(view);
  return board && Date.now() - board.confirmedAt < KEPT_MS ? board : null;
}

export function forgetBoards(): void {
  boards.clear();
}
