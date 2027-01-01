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
import { contested, judge, nextBaseline, type FieldState } from "./merge";
import { statusMap, type StatusMap } from "./statuses";
import { FINISHED_SINCE_DAYS, REREAD_MS, type RemoteItem, type Tracker, type TrackerStatus } from "./tracker";
import { trackerUserId } from "./tracker-user";

export const MAX_ITEMS_PER_ROUND = 1000;
const PROBLEM_MAX_LENGTH = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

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

type Link = Pick<ITrackerLink, "_id" | "task" | "externalId" | "externalKey" | "baseline" | "remoteUpdatedAt" | "heldStatus">;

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
    const map = statusMap(columns, statuses, chosen);
    const homeless = statuses.find((status) => !map.columnFor(status));
    if (homeless) throw noColumnFor(homeless);
    const round: Round = {
      ...input,
      statuses,
      actor: await trackerUserId(db, tracker),
      map,
      result: { created: 0, updated: 0, problems: 0, more: false },
    };
    await actingThrough({ source: "sync", detail: tracker.source }, async () => {
      let read = 0;
      let cursor = lease.cursor;
      for await (const items of tracker.changedSince(lease.cursor, lease.caughtUp)) {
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
      if (round.result.more) return;
      await lease.catchUp();
      // Last, so a status Jira has moved on from since is no longer waiting
      await retryHeld(round);
    });
    return round.result;
  } finally {
    await lease.release();
  }
}

const isOldNews = ({ status, updatedAt }: RemoteItem) =>
  status.group === "done" && updatedAt.getTime() < Date.now() - FINISHED_SINCE_DAYS * DAY_MS;

async function settlePage(round: Round, items: RemoteItem[]): Promise<void> {
  if (items.length === 0) return;
  const { db, projectId, tracker, result } = round;
  const where = { project: projectId, source: tracker.source, site: tracker.site };
  const links = await db.TrackerLink.find({ ...where, externalId: { $in: items.map((item) => item.id) } }).lean<Link[]>();
  const linkOf = new Map(links.map((link) => [link.externalId, link]));

  const elsewhere = await linksOfAnotherSite(round, items.filter((item) => !linkOf.has(item.id)));
  for (const item of items) {
    const link = elsewhere.find(({ externalId, externalKey }) => externalId === item.id && externalKey === item.key);
    if (!link || linkOf.has(item.id)) continue;
    await db.TrackerLink.updateOne({ _id: link._id, project: projectId }, { $set: { site: tracker.site } });
    linkOf.set(item.id, link);
  }

  const unlinked = items.filter((item) => !linkOf.has(item.id));
  const already = await tasksNamed(round, unlinked.map((item) => item.key));
  const tasks = [...already.values()].map(({ _id }) => _id);
  const linked = tasks.length > 0 ? await db.TrackerLink.find({ project: projectId, source: tracker.source, task: { $in: tasks } }).lean<Link[]>() : [];
  const taken = new Set(linked.map(({ task }) => String(task)));
  const isAnothers = (item: RemoteItem) => taken.has(String(already.get(item.key)?._id));
  result.problems += unlinked.filter(isAnothers).length;
  const ours = unlinked.filter((item) => !isAnothers(item));
  await bringIn(round, ours.filter((item) => !already.has(item.key) && !isOldNews(item)));

  const named = await tasksNamed(round, ours.map((item) => item.key));
  for (const item of ours) {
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
    linkOf.set(item.id, {
      _id: link._id,
      task: task._id,
      externalId: item.id,
      externalKey: item.key,
      baseline: link.baseline,
      remoteUpdatedAt: link.remoteUpdatedAt,
      heldStatus: "",
    });
  }

  for (const item of items) {
    const link = linkOf.get(item.id);
    if (!link || (link.remoteUpdatedAt && item.updatedAt <= link.remoteUpdatedAt)) continue;
    const task = await db.Task.findOne({ _id: link.task, project: projectId }, TASK_FIELDS).lean<LinkedTask>();
    if (task && !task.archivedAt) await settle(round, link, task, item);
  }
}

/** A renamed site keeps the ids of its issues; another site with the same project key has others */
async function linksOfAnotherSite({ db, projectId, tracker }: Round, items: RemoteItem[]): Promise<Link[]> {
  if (items.length === 0) return [];
  return db.TrackerLink.find({
    project: projectId,
    source: tracker.source,
    site: { $ne: tracker.site },
    externalKey: { $in: items.map((item) => item.key) },
  }).lean<Link[]>();
}

async function tasksNamed({ db, projectId, tracker }: Round, keys: string[]): Promise<Map<string, LinkedTask>> {
  if (keys.length === 0) return new Map();
  const tasks = await db.Task.find(
    { project: projectId, "externalRef.source": tracker.source, "externalRef.id": { $in: keys } },
    TASK_FIELDS
  ).lean<LinkedTask[]>();
  return new Map(tasks.map((task) => [task.externalRef!.id, task]));
}

// The import would fall back to an approved column, and work there is taken by machines
function noColumnFor({ name }: TrackerStatus): ConnectorRefusal {
  return new ConnectorRefusal(`No column of this board fits the status ${name}. Choose one under Status Mapping.`, 400);
}

async function bringIn(round: Round, items: RemoteItem[]): Promise<void> {
  if (items.length === 0) return;
  const { db, projectId, tracker, map, actor, categories } = round;
  const columnOf = new Map(items.map(({ status }) => [status.id, map.columnFor(status)]));
  const homeless = items.find(({ status }) => !columnOf.get(status.id));
  if (homeless) throw noColumnFor(homeless.status);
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
      statuses: Object.fromEntries(columnOf) as Record<string, string>,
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

async function settle(round: Round, link: Link, task: LinkedTask, item: RemoteItem): Promise<void> {
  const { db, projectId, actor, result } = round;
  const baseline: TrackerBaseline = { ...link.baseline };
  const changes: Record<string, unknown> = {};
  const taken: TrackerField[] = [];

  // The run that held the task has moved it since, which settles the status it kept out
  if (link.heldStatus === item.status.id && task.status !== baseline.status?.local) {
    baseline.status = { remote: link.heldStatus, local: round.map.columnFor(item.status) };
  }

  for (const field of COMPARED) {
    const state = stateOf(round, field, item, task);
    if (field === "dueDate" && !baseline.dueDate && state.remote === null) baseline.dueDate = { remote: null, local: null };
    const remoteIsNewer = contested(baseline[field], state) && item.updatedAt > (await editedAt(round, task, field, !!baseline[field]));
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
    if (task?.archivedAt) continue;
    let problem = "";
    if (task && column && task.status === link.baseline?.status?.local) {
      const answer = await updateTask(db, projectId, String(task._id), { status: column }, String(actor));
      if (!answer.ok && answer.status === 409) continue;
      if (answer.ok) result.updated += 1;
      else {
        problem = answer.error.slice(0, PROBLEM_MAX_LENGTH);
        result.problems += 1;
      }
    }
    const settled = { remote: link.heldStatus, local: column ?? link.baseline?.status?.local ?? null };
    await db.TrackerLink.updateOne(
      { _id: link._id, project: projectId },
      { $set: { heldStatus: "", ...(problem ? { problem } : { "baseline.status": settled }) } }
    );
  }
}
