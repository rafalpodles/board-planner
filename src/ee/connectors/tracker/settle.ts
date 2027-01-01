// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import crypto from "crypto";
import type { Types } from "mongoose";
import type { AnyColumn } from "@/lib/columns";
import type { ScopedDb } from "@/lib/db-scope";
import { priorityNamed, taskDescriptionFrom, taskTitleFrom } from "@/lib/import/engine";
import { updateTask } from "@/lib/task-service";
import type { FieldBaseline, ITrackerLink, TrackerBaseline, TrackerField } from "@/models/trackerLink";
import { contested, judge, nextBaseline, type FieldState } from "./merge";
import type { StatusMap } from "./statuses";
import type { RemoteItem, Tracker, TrackerStatus } from "./tracker";

export const PROBLEM_MAX_LENGTH = 500;

export interface LinkedTask {
  _id: Types.ObjectId;
  title: string;
  description: string;
  status: string;
  priority: string;
  dueDate: Date | null;
  updatedAt: Date;
  archivedAt?: Date | null;
  externalRef?: { source: string; id: string };
}

export type Link = Pick<ITrackerLink, "_id" | "task" | "externalId" | "externalKey" | "baseline" | "remoteUpdatedAt" | "heldStatus"> &
  Partial<Pick<ITrackerLink, "madeHere" | "comparedAt" | "askedAt" | "stale" | "sending" | "problem">>;

export interface RoundInput {
  db: ScopedDb;
  projectId: string;
  columns: AnyColumn[];
  categories: string[];
  tracker: Tracker;
  chosen: Record<string, string>;
  /** What a task made here becomes on the other side, and since when; null makes none */
  newItems: { type: string; since: Date } | null;
}

export interface RoundResult {
  created: number;
  updated: number;
  /** Tasks whose changes the other side took */
  sent: number;
  problems: number;
  /** Stopped at the limit for one round: the next goes on from there */
  more: boolean;
}

interface Written {
  held: boolean;
  /** As it reads after the write, null when nothing was written */
  task: LinkedTask | null;
  problem: string;
}

export interface Round extends RoundInput {
  actor: Types.ObjectId;
  statuses: TrackerStatus[];
  map: StatusMap;
  result: RoundResult;
  /** When the round stops and leaves the rest to the next one, in ms */
  until: number;
  /** Holds the board a while longer */
  keepLease(): Promise<void>;
}

export const TASK_FIELDS = "title description status priority dueDate updatedAt archivedAt externalRef";
export const digest = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
export const dayOf = (date: Date | null | undefined) => (date ? new Date(date).toISOString().slice(0, 10) : null);

export function stateOf(round: Round, field: TrackerField, item: RemoteItem, task: LinkedTask): FieldState {
  if (field === "status") {
    const incoming = round.map.columnFor(item.status) ?? undefined;
    return { remote: item.status.id, local: task.status, incoming, agree: round.map.agrees(item.status, task.status) };
  }
  const [remote, local, incoming] = {
    title: () => [item.title, task.title, taskTitleFrom(item.title) || undefined],
    priority: () => [item.priority, task.priority, (item.priority && priorityNamed(item.priority)) || undefined],
    dueDate: () => [item.dueDate, dayOf(task.dueDate), item.dueDate],
    description: () => [digest(item.description), digest(task.description ?? ""), digest(taskDescriptionFrom(item.description))],
  }[field]() as [string | null, string | null, string | null | undefined];
  return { remote, local, incoming, agree: incoming === local };
}

export const COMPARED = ["title", "status", "priority", "dueDate"] as const;

export function agreed(round: Round, item: RemoteItem, task: LinkedTask): TrackerBaseline {
  return Object.fromEntries(
    [...COMPARED, "description" as const].map((field) => {
      const { remote, local } = stateOf(round, field, item, task);
      return [field, { remote, local }];
    })
  );
}

const NEVER = new Date(0);

/**
 * When a person last changed the field here: a comment or a run also moves the task's `updatedAt`, and
 * a file says what was there when it was exported. A due date leaves no trace in the history.
 */
async function editedAt({ db, projectId }: Round, task: LinkedTask, field: TrackerField, agreedBefore: boolean): Promise<Date> {
  const row = await db.ActivityLog.findOne(
    { task: task._id, project: projectId, field, customField: { $ne: true }, source: { $ne: "sync" } },
    "createdAt source"
  )
    .sort({ createdAt: -1 })
    .lean<{ createdAt: Date; source: string } | null>();
  if (row) return row.source === "import" ? NEVER : row.createdAt;
  return agreedBefore || field === "dueDate" ? task.updatedAt : NEVER;
}

const readable = (text: string) => digest(text.replace(/\s+/g, " ").trim());

/** To be kept on the link before the fields are sent, so a round that breaks off leaves word of it */
export function onTheWay({ tracker }: Round, task: LinkedTask, fields: TrackerField[]): TrackerBaseline {
  const held = (field: TrackerField): FieldBaseline => {
    if (field === "description") {
      const text = task.description ?? "";
      return { remote: readable(tracker.readsBack(text)), local: digest(text) };
    }
    const value = field === "dueDate" ? dayOf(task.dueDate) : task[field];
    return { remote: value, local: value };
  };
  return Object.fromEntries(fields.map((field) => [field, held(field)]));
}

const MADE_JUST_NOW_MS = 10_000;
const isUntouched = (item: RemoteItem) => item.updatedAt.getTime() - item.createdAt.getTime() <= MADE_JUST_NOW_MS;

function arrived(round: Round, field: TrackerField, sent: FieldBaseline, { incoming }: FieldState, item: RemoteItem, before?: FieldBaseline): boolean {
  if (field === "status") return round.map.statusesFor(sent.local ?? "").includes(item.status.id);
  if (field === "description") {
    // The other side may store it in words of its own, and the first one is ours however it reads
    const isFirst = before?.local === null && item.description.trim() !== "" && isUntouched(item);
    return isFirst || readable(item.description) === sent.remote;
  }
  return incoming === sent.remote;
}

/** Whether a field of an item made from a task still has what the other side gave it, and not what somebody there did */
const isAsMade = (field: TrackerField, item: RemoteItem) =>
  isUntouched(item) || (field === "status" && item.status.group === "todo");

export interface Settled {
  /** As it reads after the merge */
  task: LinkedTask;
  baseline: TrackerBaseline;
  /** The fields where this board's value stands and the other side has another */
  kept: TrackerField[];
}

export async function settle(round: Round, link: Link, task: LinkedTask, item: RemoteItem): Promise<Settled> {
  const { db, projectId, actor, result } = round;
  const baseline: TrackerBaseline = { ...link.baseline };
  const changes: Record<string, unknown> = {};
  const taken: TrackerField[] = [];
  const kept: TrackerField[] = [];

  for (const [field, sent] of Object.entries(link.sending ?? {}) as [TrackerField, FieldBaseline | undefined][]) {
    const state = sent && stateOf(round, field, item, task);
    if (state && arrived(round, field, sent, state, item, baseline[field])) baseline[field] = { remote: state.remote, local: sent.local };
  }

  // The run that held the task has moved it since, which settles the status it kept out
  if (link.heldStatus === item.status.id && task.status !== baseline.status?.local) {
    baseline.status = { remote: link.heldStatus, local: round.map.columnFor(item.status) };
  }

  for (const field of COMPARED) {
    const state = stateOf(round, field, item, task);
    if (field === "dueDate" && !baseline.dueDate && state.remote === null) baseline.dueDate = { remote: null, local: null };
    if (link.madeHere && isAsMade(field, item)) baseline[field] ??= { remote: state.remote, local: state.incoming ?? null };
    const edited = state.agree ? NEVER : await editedAt(round, task, field, !!baseline[field]);
    let verdict = judge(baseline[field], state, contested(baseline[field], state) && item.updatedAt > edited);
    // An old file imported again is no reason to take the other side back to what it says
    if (verdict === "keep" && edited === NEVER && !link.madeHere && state.incoming !== undefined) verdict = "take";
    if (verdict === "take") {
      changes[field] = state.incoming;
      taken.push(field);
    } else {
      baseline[field] = nextBaseline(baseline[field], state, verdict);
      if (verdict === "keep") kept.push(field);
    }
  }

  // Wiki text does not survive a trip there and back, so it goes one way, and an edit at the far end stops it
  const text = stateOf(round, "description", item, task);
  const before = baseline.description;
  if (link.madeHere) {
    const { remote, local } = (baseline.description ??= { remote: text.remote, local: text.local });
    if (remote === text.remote && local !== text.local) kept.push("description");
  } else if (text.agree) baseline.description = { remote: text.remote, local: text.local };
  else if (!before) baseline.description = { remote: text.remote, local: text.incoming ?? null };
  else if (before.local === text.local && before.remote !== text.remote) {
    changes.description = taskDescriptionFrom(item.description);
    taken.push("description");
  }

  const written = taken.length > 0 ? await write(round, task, changes) : null;
  if (written?.task) {
    for (const field of taken) {
      const { remote, local, incoming } = stateOf(round, field, item, written.task);
      if (field === "description" || local === incoming) baseline[field] = { remote, local };
    }
    result.updated += 1;
  }
  if (written?.held) baseline.status = { remote: baseline.status?.remote ?? null, local: task.status };
  if (written?.problem) result.problems += 1;

  await db.TrackerLink.updateOne(
    { _id: link._id, project: projectId },
    {
      $set: {
        baseline,
        sending: {},
        remoteUpdatedAt: item.updatedAt,
        externalKey: item.key,
        gone: false,
        stale: false,
        comparedAt: null,
        heldStatus: written?.held ? item.status.id : "",
        problem: (written?.problem ?? "").slice(0, PROBLEM_MAX_LENGTH),
      },
    }
  );
  return { task: written?.task ?? task, baseline, kept };
}

async function write({ db, projectId, actor }: Round, task: LinkedTask, wanted: Record<string, unknown>): Promise<Written> {
  const id = String(task._id);
  let held = false;
  let answer = await updateTask(db, projectId, id, wanted, String(actor));
  if (!answer.ok && answer.status === 409 && "status" in wanted) {
    held = true;
    const rest = Object.fromEntries(Object.entries(wanted).filter(([field]) => field !== "status"));
    if (Object.keys(rest).length === 0) return { held, task: null, problem: "" };
    answer = await updateTask(db, projectId, id, rest, String(actor));
  }
  if (!answer.ok) return { held, task: null, problem: answer.error };
  return { held, task: answer.data as unknown as LinkedTask, problem: "" };
}
