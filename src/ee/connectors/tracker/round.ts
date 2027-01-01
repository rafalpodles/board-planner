// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import crypto from "crypto";
import type { Types } from "mongoose";
import { actingThrough } from "@/lib/activity-source";
import type { AnyColumn } from "@/lib/columns";
import type { ScopedDb } from "@/lib/db-scope";
import { priorityNamed, runImport, taskDescriptionFrom, taskTitleFrom } from "@/lib/import/engine";
import { updateTask } from "@/lib/task-service";
import type { ITrackerLink, TrackerBaseline, TrackerField } from "@/models/trackerLink";
import { ConnectorRefusal } from "../sync";
import { takeLease } from "./lease";
import { judge, nextBaseline, type FieldState } from "./merge";
import { statusMap, type StatusMap } from "./statuses";
import { REREAD_MS, type RemoteItem, type Tracker, type TrackerStatus } from "./tracker";
import { trackerUserId } from "./tracker-user";

export const MAX_ITEMS_PER_ROUND = 1000;
const PROBLEM_MAX_LENGTH = 500;

interface LinkedTask {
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

type Link = Pick<ITrackerLink, "_id" | "task" | "externalId" | "baseline" | "remoteUpdatedAt" | "heldStatus">;

export interface RoundInput {
  db: ScopedDb;
  projectId: string;
  columns: AnyColumn[];
  categories: string[];
  tracker: Tracker;
  chosen: Record<string, string>;
}

export interface RoundResult {
  created: number;
  updated: number;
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

interface Round extends RoundInput {
  actor: Types.ObjectId;
  statuses: TrackerStatus[];
  map: StatusMap;
  result: RoundResult;
}

const TASK_FIELDS = "title description status priority dueDate updatedAt archivedAt externalRef";
const digest = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
const dayOf = (date: Date | null | undefined) => (date ? new Date(date).toISOString().slice(0, 10) : null);

export async function runRound(input: RoundInput): Promise<RoundResult> {
  const { db, projectId, tracker, columns, chosen } = input;
  const lease = await takeLease(db, projectId, tracker);
  try {
    const statuses = await tracker.statuses();
    const round: Round = {
      ...input,
      statuses,
      actor: await trackerUserId(db, tracker),
      map: statusMap(columns, statuses, chosen),
      result: { created: 0, updated: 0, problems: 0, more: false },
    };
    await actingThrough({ source: "sync", detail: tracker.source }, async () => {
      await retryHeld(round);
      let read = 0;
      let cursor = lease.cursor;
      for await (const items of tracker.changedSince(lease.cursor)) {
        await settlePage(round, items);
        read += items.length;
        for (const { updatedAt } of items) if (!cursor || updatedAt > cursor) cursor = updatedAt;
        await lease.advance(cursor);
        // A bulk edit can put more than one round's worth into the minutes that are read again, where stopping would never get past it
        const movedOn = !lease.cursor || (cursor !== null && cursor.getTime() - lease.cursor.getTime() > REREAD_MS);
        if (read >= MAX_ITEMS_PER_ROUND && movedOn) {
          round.result.more = true;
          break;
        }
      }
    });
    return round.result;
  } finally {
    await lease.release();
  }
}

async function settlePage(round: Round, items: RemoteItem[]): Promise<void> {
  if (items.length === 0) return;
  const { db, projectId, tracker } = round;
  const where = { project: projectId, source: tracker.source, site: tracker.site };
  const links = await db.TrackerLink.find({ ...where, externalId: { $in: items.map((item) => item.id) } }).lean<Link[]>();
  const linkOf = new Map(links.map((link) => [link.externalId, link]));

  const unlinked = items.filter((item) => !linkOf.has(item.id));
  const already = await tasksNamed(round, unlinked.map((item) => item.key));
  const fresh = unlinked.filter((item) => !already.has(item.key));
  await bringIn(round, fresh);

  const named = await tasksNamed(round, unlinked.map((item) => item.key));
  for (const item of unlinked) {
    const task = named.get(item.key);
    if (!task) continue;
    const isNew = !already.has(item.key);
    const link = await db.TrackerLink.create({
      ...where,
      task: task._id,
      externalId: item.id,
      externalKey: item.key,
      ...(isNew && { baseline: agreed(round, item, task), remoteUpdatedAt: item.updatedAt }),
    });
    linkOf.set(item.id, { _id: link._id, task: task._id, externalId: item.id, baseline: link.baseline, remoteUpdatedAt: link.remoteUpdatedAt, heldStatus: "" });
  }

  const tasks = await db.Task.find({ project: projectId, _id: { $in: [...linkOf.values()].map((link) => link.task) } }, TASK_FIELDS).lean<LinkedTask[]>();
  const taskOf = new Map(tasks.map((task) => [String(task._id), task]));
  for (const item of items) {
    const link = linkOf.get(item.id);
    const task = link && taskOf.get(String(link.task));
    if (!link || !task || task.archivedAt) continue;
    if (link.remoteUpdatedAt && item.updatedAt <= link.remoteUpdatedAt) continue;
    await settle(round, link, task, item);
  }
}

async function tasksNamed({ db, projectId, tracker }: Round, keys: string[]): Promise<Map<string, LinkedTask>> {
  if (keys.length === 0) return new Map();
  const tasks = await db.Task.find(
    { project: projectId, "externalRef.source": tracker.source, "externalRef.id": { $in: keys } },
    TASK_FIELDS
  ).lean<LinkedTask[]>();
  return new Map(tasks.map((task) => [task.externalRef!.id, task]));
}

async function bringIn(round: Round, items: RemoteItem[]): Promise<void> {
  if (items.length === 0) return;
  const { db, projectId, tracker, map, actor, categories } = round;
  const columnOf = new Map(items.map(({ status }) => [status.id, map.columnFor(status)]));
  const report = await runImport(
    db,
    projectId,
    actor,
    {
      source: tracker.source,
      tasks: items.map((item) => ({
        id: item.key,
        title: item.title,
        description: item.description,
        status: item.status.id,
        type: item.type,
        priority: item.priority ?? undefined,
        createdAt: item.createdAt.toISOString(),
        completedAt: item.finishedAt?.toISOString(),
        dueDate: item.dueDate ?? undefined,
      })),
    },
    {
      statuses: Object.fromEntries([...columnOf].filter((entry): entry is [string, string] => entry[1] !== null)),
      types: Object.fromEntries(Object.entries(tracker.types).filter(([, category]) => categories.includes(category))),
    },
    { dryRun: false, through: { source: "sync", detail: tracker.source } }
  );
  round.result.created += report.created;
  if (report.error) throw new ConnectorRefusal(`Not every issue from ${tracker.source} became a task: ${report.error}`, 500);
}

function stateOf(round: Round, field: TrackerField, item: RemoteItem, task: LinkedTask): FieldState {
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

const COMPARED = ["title", "status", "priority", "dueDate"] as const;

function agreed(round: Round, item: RemoteItem, task: LinkedTask): TrackerBaseline {
  return Object.fromEntries(
    [...COMPARED, "description" as const].map((field) => {
      const { remote, local } = stateOf(round, field, item, task);
      return [field, { remote, local }];
    })
  );
}

async function settle(round: Round, link: Link, task: LinkedTask, item: RemoteItem): Promise<void> {
  const { db, projectId, actor, result } = round;
  const baseline: TrackerBaseline = { ...link.baseline };
  const changes: Record<string, unknown> = {};
  const taken: TrackerField[] = [];
  const remoteIsNewer = item.updatedAt > task.updatedAt;

  for (const field of COMPARED) {
    const state = stateOf(round, field, item, task);
    const verdict = judge(baseline[field], state, remoteIsNewer);
    if (verdict === "take") {
      changes[field] = state.incoming;
      taken.push(field);
    } else {
      baseline[field] = nextBaseline(baseline[field], state, verdict);
    }
  }

  // Wiki text does not survive a trip there and back, so an edit here ends the following
  const text = stateOf(round, "description", item, task);
  const before = baseline.description;
  if (text.agree) baseline.description = { remote: text.remote, local: text.local };
  else if (!before) baseline.description = { remote: text.remote, local: text.incoming ?? null };
  else if (before.local === text.local && before.remote !== text.remote) {
    changes.description = taskDescriptionFrom(item.description);
    taken.push("description");
  }

  const written = taken.length > 0 ? await write(round, task, changes) : null;
  if (written?.task) {
    for (const field of taken) {
      if (field === "status" && written.held) continue;
      const { remote, local, incoming } = stateOf(round, field, item, written.task);
      if (field !== "status" || local === incoming) baseline[field] = { remote, local };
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
        remoteUpdatedAt: item.updatedAt,
        externalKey: item.key,
        heldStatus: written?.held ? item.status.id : "",
        problem: (written?.problem ?? "").slice(0, PROBLEM_MAX_LENGTH),
      },
    }
  );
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

/** A run that was holding the task may be over, and nothing on the other side will say so */
async function retryHeld(round: Round): Promise<void> {
  const { db, projectId, tracker, statuses, map, actor, result } = round;
  const waiting = await db.TrackerLink.find({ project: projectId, source: tracker.source, site: tracker.site, heldStatus: { $ne: "" } }).lean<Link[]>();
  for (const link of waiting) {
    const status = statuses.find(({ id }) => id === link.heldStatus);
    const column = status && map.columnFor(status);
    const task = await db.Task.findOne({ _id: link.task, project: projectId }, TASK_FIELDS).lean<LinkedTask>();
    let moved = false;
    if (task && column && task.status === link.baseline?.status?.local) {
      const answer = await updateTask(db, projectId, String(task._id), { status: column }, String(actor));
      if (!answer.ok && answer.status === 409) continue;
      moved = answer.ok;
      if (moved) result.updated += 1;
    }
    await db.TrackerLink.updateOne(
      { _id: link._id, project: projectId },
      { $set: { heldStatus: "", ...(moved && { "baseline.status": { remote: link.heldStatus, local: column } }) } }
    );
  }
}
