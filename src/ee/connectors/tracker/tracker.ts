// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
export type StatusGroup = "todo" | "active" | "done";

export interface TrackerStatus {
  id: string;
  name: string;
  group: StatusGroup;
}

export interface RemoteItem {
  id: string;
  key: string;
  title: string;
  /** Already Markdown */
  description: string;
  status: TrackerStatus;
  priority: string | null;
  /** YYYY-MM-DD */
  dueDate: string | null;
  type: string;
  createdAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
}

/** A search may lag behind a write, so each round reads a little of the last one again */
export const REREAD_MS = 5 * 60 * 1000;

/** An issue finished before that is history, which the file import is for */
export const FINISHED_WITHIN_MS = 30 * 24 * 60 * 60 * 1000;

/** All the sync engine knows about another tracker */
export interface Tracker {
  /** Stored as the source of `externalRef`, so a file import and the sync meet on the same task */
  source: string;
  username: string;
  displayName: string;
  site: string;
  target: string;
  /** Types on the other side by the category here that means the same */
  types: Record<string, string>;
  statuses(): Promise<TrackerStatus[]>;
  /**
   * In pages, oldest change first, from `REREAD_MS` before `since`, without what was finished and
   * last touched before `finishedSince`.
   */
  changedSince(since: Date | null, finishedSince: Date): AsyncIterable<RemoteItem[]>;
}
