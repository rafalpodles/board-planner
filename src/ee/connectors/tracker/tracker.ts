// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import { ConnectorRefusal } from "../sync";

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
  /** The task this board made it from, as `create` left it there */
  madeFrom: string | null;
}

/** As this board holds them: the description is Markdown, the priority one of its own */
export interface Outgoing {
  title?: string;
  description?: string;
  priority?: string;
  /** YYYY-MM-DD */
  dueDate?: string | null;
}

/** What the other side would not take, by field, each with the reason to show */
export type Refused = Partial<Record<keyof Outgoing, string>>;

/** A refusal of this one item, as opposed to one that stops the round */
export class ItemRefusal extends Error {}

/** Asked for and not heard back, so it may have happened */
export class Unconfirmed extends ConnectorRefusal {}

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
  /** Null once it is deleted, out of the account's sight or in another project */
  item(id: string): Promise<RemoteItem | null>;
  /** How a description sent there reads once it comes back */
  readsBack(description: string): string;
  /** Writes what it can */
  edit(id: string, changes: Outgoing): Promise<Refused>;
  /** Answers the status it moved to, the first it can, null when the workflow offers a way to none of them */
  move(id: string, statusIds: string[]): Promise<string | null>;
  /** Throws `Unconfirmed` when the item may have been made all the same */
  create(type: string, taskId: string, values: Outgoing): Promise<{ id: string; key: string; refused: Refused }>;
}
