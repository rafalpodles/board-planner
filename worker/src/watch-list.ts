import type { Store } from "./outbox.js";

const MAX_ENTRIES = 200;

export interface WatchList<T extends { taskId: string }> {
  /** One entry per task: a later one takes its place. */
  add(entry: T): void;
  remove(taskId: string): void;
  list(): T[];
  replace(entries: T[]): void;
}

/** What this machine goes on watching after a run is over, kept on disk so that it outlives the process. */
export function createWatchList<T extends { taskId: string }>(store: Store, isEntry: (value: unknown) => value is T, what: string, log: (message: string) => void): WatchList<T> {
  function list(): T[] {
    try {
      const parsed: unknown = JSON.parse(store.read() || "[]");
      return Array.isArray(parsed) ? parsed.filter(isEntry) : [];
    } catch {
      return [];
    }
  }

  function replace(entries: T[]): void {
    try {
      store.write(JSON.stringify(entries.slice(-MAX_ENTRIES)));
    } catch (error) {
      log(`could not persist ${entries.length} ${what}(s): ${String(error)}`);
    }
  }

  return {
    add(entry) {
      replace([...list().filter((each) => each.taskId !== entry.taskId), entry]);
    },
    remove(taskId) {
      const entries = list();
      const rest = entries.filter((each) => each.taskId !== taskId);
      if (rest.length !== entries.length) replace(rest);
    },
    list,
    replace,
  };
}
