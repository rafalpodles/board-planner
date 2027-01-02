// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import { isValidObjectId } from "mongoose";
import { actingThrough } from "@/lib/activity-source";
import { runImport } from "@/lib/import/engine";
import { updateTask } from "@/lib/task-service";
import { ConnectorRefusal } from "../sync";
import { takeLease } from "./lease";
import { claim, sendOut } from "./send";
import { PROBLEM_MAX_LENGTH, TASK_FIELDS, agreed, settle, type Link, type LinkedTask, type Round, type RoundInput, type RoundResult } from "./settle";
import { statusMap } from "./statuses";
import { FINISHED_WITHIN_MS, REREAD_MS, type RemoteItem, type TrackerStatus } from "./tracker";
import { trackerUserId } from "./tracker-user";

export const MAX_ITEMS_PER_ROUND = 1000;
/** One board on a slow server must not keep the others waiting */
export const LONGEST_ROUND_MS = 2 * 60 * 1000;
/** With the sending after it, about the time a suspended organisation is given to settle */
export const LONGEST_READ_MS = 6 * 60 * 1000;

export async function runRound(input: RoundInput): Promise<RoundResult> {
  const { db, projectId, tracker, columns, chosen } = input;
  const lease = await takeLease(db, projectId, tracker);
  try {
    const statuses = await tracker.statuses();
    const map = statusMap(columns, statuses, chosen);
    const homeless = statuses.find((status) => !map.columnFor(status));
    if (homeless) throw noColumnFor(homeless);
    let cursor = lease.cursor;
    const round: Round = {
      ...input,
      statuses,
      actor: await trackerUserId(db, tracker),
      map,
      result: { created: 0, updated: 0, sent: 0, problems: 0, more: false },
      keepLease: () => lease.advance(cursor),
    };
    await actingThrough({ source: "sync", detail: tracker.source }, async () => {
      let read = 0;
      const started = Date.now();
      for await (const items of tracker.changedSince(lease.cursor, lease.finishedSince)) {
        await settlePage(round, items);
        read += items.length;
        for (const { updatedAt } of items) if (!cursor || updatedAt > cursor) cursor = updatedAt;
        await lease.advance(cursor);
        // A bulk edit can put more than one round's worth into the minutes that are read again, where stopping would never get past it
        const movedOn = !lease.cursor || (cursor !== null && cursor.getTime() - lease.cursor.getTime() > REREAD_MS);
        if (!movedOn && Date.now() - started > LONGEST_READ_MS) throw tooMuchAtOnce(tracker.source);
        if (movedOn && (read >= MAX_ITEMS_PER_ROUND || Date.now() - started > LONGEST_ROUND_MS)) {
          round.result.more = true;
          break;
        }
      }
      if (round.result.more) return;
      // Last, so a status Jira has moved on from since is no longer waiting
      await retryHeld(round);
      // A change here waits until all of theirs is read, so each is judged against what is there now
      await sendOut(round, Date.now() + LONGEST_ROUND_MS);
    });
    return round.result;
  } finally {
    await lease.release();
  }
}

const tooMuchAtOnce = (name: string) =>
  new ConnectorRefusal(`${name} has more issues changed at the same moment than one sync can read, or answers too slowly.`, 502);

const isOldNews = ({ status, updatedAt }: RemoteItem) =>
  status.group === "done" && updatedAt.getTime() < Date.now() - FINISHED_WITHIN_MS;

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

  for (const link of await linksAwaiting(round, items)) {
    const item = items.find(({ madeFrom }) => madeFrom === String(link.task))!;
    if (linkOf.has(item.id)) continue;
    await claim(round, link, item);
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
    const task = (await db.Task.findOne({ _id: link.task, project: projectId }, TASK_FIELDS).lean<LinkedTask>()) ?? (await broughtBack(round, link, item));
    if (!task) continue;
    if (task.archivedAt) await db.TrackerLink.updateOne({ _id: link._id, project: projectId }, { $set: { stale: true } });
    else await settle(round, link, task, item);
  }
}

/** A task deleted here stays deleted, unless somebody has imported it again since */
async function broughtBack(round: Round, link: Link, item: RemoteItem): Promise<LinkedTask | null> {
  const task = (await tasksNamed(round, [item.key])).get(item.key);
  if (!task) return null;
  await round.db.TrackerLink.updateOne({ _id: link._id, project: round.projectId }, { $set: { task: task._id } });
  Object.assign(link, { task: task._id, baseline: {} });
  return task;
}

/** The ones asked for in a round that broke off before it heard that they were made */
async function linksAwaiting({ db, projectId, tracker }: Round, items: RemoteItem[]): Promise<Link[]> {
  const tasks = items.flatMap(({ madeFrom }) => (madeFrom && isValidObjectId(madeFrom) ? [madeFrom] : []));
  if (tasks.length === 0) return [];
  return db.TrackerLink.find({
    project: projectId,
    source: tracker.source,
    site: tracker.site,
    externalKey: "",
    task: { $in: tasks },
  }).lean<Link[]>();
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
      // Every round asks again, so on what the repository sync stored: asking GitHub about all of it would be requests per held task per round. Only an approval is asked about
      const answer = await updateTask(db, projectId, String(task._id), { status: column }, String(actor), false, null, { rules: { reread: "none", repeated: true } });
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
