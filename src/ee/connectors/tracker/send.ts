// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import type { Types } from "mongoose";
import { NOT_ARCHIVED } from "@/lib/task-archive";
import type { TrackerBaseline, TrackerField } from "@/models/trackerLink";
import {
  COMPARED,
  PROBLEM_MAX_LENGTH,
  TASK_FIELDS,
  dayOf,
  digest,
  onTheWay,
  settle,
  stateOf,
  type Link,
  type LinkedTask,
  type Round,
  type Settled,
} from "./settle";
import { ItemRefusal, Unconfirmed, type Outgoing, type RemoteItem } from "./tracker";

export const MAX_SENT_PER_ROUND = 50;
const LINKS_AT_ONCE = 200;
const ASK_AGAIN_MS = 60 * 60 * 1000;
const DUPLICATE_KEY = 11000;

const NAMES: Record<TrackerField, string> = {
  title: "title",
  status: "status",
  priority: "priority",
  dueDate: "due date",
  description: "description",
};

/** The changes made here since the two sides last agreed, then the tasks that have no item yet */
export async function sendOut(round: Round, until: number): Promise<void> {
  let left = MAX_SENT_PER_ROUND;
  const spend = async () => {
    if (left === 0 || Date.now() > until) {
      round.result.more = true;
      return false;
    }
    left -= 1;
    await round.keepLease();
    return true;
  };
  if (await sendChanges(round, spend)) await askForItems(round, spend);
}

type Spend = () => Promise<boolean>;

async function sendChanges(round: Round, spend: Spend): Promise<boolean> {
  const { db, projectId, tracker } = round;
  let after: Types.ObjectId | null = null;
  for (;;) {
    const links: Link[] = await db.TrackerLink.find({
      project: projectId,
      source: tracker.source,
      site: tracker.site,
      externalKey: { $ne: "" },
      ...(after && { _id: { $gt: after } }),
    })
      .sort({ _id: 1 })
      .limit(LINKS_AT_ONCE)
      .lean<Link[]>();
    if (links.length === 0) return true;
    after = links[links.length - 1]._id;

    const times = await db.Task.find({ project: projectId, _id: { $in: links.map(({ task }) => task) }, ...NOT_ARCHIVED }, "updatedAt").lean<
      Pick<LinkedTask, "_id" | "updatedAt">[]
    >();
    const changedAt = new Map(times.map((task) => [String(task._id), task.updatedAt]));
    for (const link of links) {
      const at = changedAt.get(String(link.task));
      if (!at || (!link.stale && link.comparedAt && at <= link.comparedAt)) continue;
      const task = await db.Task.findOne({ _id: link.task, project: projectId, ...NOT_ARCHIVED }, TASK_FIELDS).lean<LinkedTask>();
      if (!task) continue;
      if (!mayDiffer(link, task)) await note(round, link, { comparedAt: task.updatedAt });
      else if (!(await spend())) return false;
      else if (await reconcile(round, link, task)) round.result.sent += 1;
    }
  }
}

function mayDiffer(link: Link, task: LinkedTask): boolean {
  const { baseline, sending = {} } = link;
  if (link.stale || (link.problem && link.comparedAt) || Object.values(sending).some(Boolean)) return true;
  const now: Record<TrackerField, string | null> = { ...task, dueDate: dayOf(task.dueDate), description: digest(task.description ?? "") };
  if (COMPARED.some((field) => baseline?.[field]?.local !== now[field])) return true;
  return !!link.madeHere && baseline?.description?.local !== now.description;
}

async function note({ db, projectId }: Round, link: Link, $set: Record<string, unknown>): Promise<void> {
  await db.TrackerLink.updateOne({ _id: link._id, project: projectId }, { $set });
}

async function failed(round: Round, link: Link, task: LinkedTask, problem: string): Promise<void> {
  round.result.problems += 1;
  await note(round, link, { sending: {}, comparedAt: task.updatedAt, problem: problem.slice(0, PROBLEM_MAX_LENGTH) });
}

/** Whether anything was written there */
async function reconcile(round: Round, link: Link, task: LinkedTask): Promise<boolean> {
  try {
    const item = await round.tracker.item(link.externalId);
    if (item) return await deliver(round, link, task, item);
    await note(round, link, { gone: true, stale: false });
    await failed(round, link, task, `${link.externalKey} is no longer in ${round.tracker.source}, or its account cannot see it.`);
  } catch (err) {
    if (!(err instanceof ItemRefusal)) throw err;
    await failed(round, link, task, err.message);
  }
  return false;
}

async function deliver(round: Round, link: Link, loaded: LinkedTask, item: RemoteItem): Promise<boolean> {
  const { tracker } = round;
  const settled = await settle(round, link, loaded, item);
  const { task, kept } = settled;
  const sent: TrackerBaseline = {};
  const problems: string[] = [];
  let wrote = false;

  // A definite refusal leaves nothing on its way but what was written before it
  const onItsWay = (fields: TrackerField[]) => note(round, link, { sending: onTheWay(round, task, [...(Object.keys(sent) as TrackerField[]), ...fields]) });
  const edit = async () => {
    const changes = outgoing(task, kept);
    const fields = Object.keys(changes) as (keyof Outgoing)[];
    if (fields.length === 0) return;
    await onItsWay(fields);
    const refused = await tracker.edit(item.id, changes);
    wrote ||= fields.some((field) => refused[field] === undefined);
    for (const field of fields) {
      if (refused[field] === undefined) sent[field] = { remote: null, local: null };
      else problems.push(`${tracker.source} did not take the ${NAMES[field]}: ${refused[field]}`);
    }
  };
  const move = async () => {
    if (!kept.includes("status")) return;
    if (round.map.statusesFor(task.status).includes(item.status.id)) {
      sent.status = { remote: item.status.id, local: task.status };
      return;
    }
    await onItsWay(["status"]);
    const reached = await tracker.move(item.id, round.map.targetsFor(task.status));
    if (reached) {
      sent.status = { remote: reached, local: task.status };
      wrote = true;
    } else problems.push(`The workflow in ${tracker.source} has no way from ${item.status.name} to a status that fits this column.`);
  };

  // A finished item often refuses edits
  const steps = item.status.group === "done" ? [move, edit] : [edit, move];
  for (const step of steps) {
    try {
      await step();
    } catch (err) {
      if (!(err instanceof ItemRefusal)) {
        if (!(err instanceof Unconfirmed)) await onItsWay([]);
        throw err;
      }
      problems.push(err.message);
    }
  }

  if (Object.keys(sent).length > 0) {
    await onItsWay([]);
    await settleAfter(round, link, settled, sent, item);
  }
  // The time of the task as it was compared: an edit made meanwhile is later, and the next round finds it
  if (problems.length > 0) await failed(round, link, loaded, problems.join(" "));
  else await note(round, link, { sending: {}, comparedAt: loaded.updatedAt });
  return wrote;
}

/** What the other side stored is what was agreed; anything else that changed there meanwhile is a change like any other */
async function settleAfter(round: Round, link: Link, { task, baseline }: Settled, sent: TrackerBaseline, before: RemoteItem): Promise<void> {
  const now = (await round.tracker.item(before.id)) ?? before;
  const agreedNow: TrackerBaseline = { ...baseline };
  for (const field of Object.keys(sent) as TrackerField[]) {
    const { remote, local } = stateOf(round, field, now, task);
    agreedNow[field] = field === "status" ? sent.status : { remote, local };
  }
  await settle(round, { ...link, sending: {}, baseline: agreedNow }, task, now);
}

function outgoing(task: LinkedTask, kept: TrackerField[]): Outgoing {
  const values: Outgoing = { title: task.title, priority: task.priority, dueDate: dayOf(task.dueDate), description: task.description ?? "" };
  return Object.fromEntries(Object.entries(values).filter(([field]) => kept.includes(field as TrackerField)));
}

const CREATED_WITH = ["title", "priority", "dueDate", "description"] as const;
const awaitedId = (type: string, task: LinkedTask) => `new:${type}:${String(task._id)}`;

async function askForItems(round: Round, spend: Spend): Promise<void> {
  const { db, projectId, tracker, newItems } = round;
  if (!newItems) return;
  const tasks = await db.Task.find(
    { project: projectId, ...NOT_ARCHIVED, createdAt: { $gte: newItems.since }, "externalRef.id": { $exists: false } },
    "_id"
  )
    .sort({ createdAt: 1 })
    .lean<Pick<LinkedTask, "_id">[]>();
  const links = await db.TrackerLink.find({ project: projectId, source: tracker.source, task: { $in: tasks.map(({ _id }) => _id) } }).lean<Link[]>();
  const linkOf = new Map(links.map((link) => [String(link.task), link]));

  for (const { _id } of tasks) {
    const link = linkOf.get(String(_id));
    if (link?.externalKey) continue;
    const task = await db.Task.findOne({ _id, project: projectId, ...NOT_ARCHIVED }, TASK_FIELDS).lean<LinkedTask>();
    if (!task || (link && !mayAskAgain(link, awaitedId(newItems.type, task), task))) continue;
    if (!(await spend())) return;
    await askFor(round, newItems.type, link, task);
  }
}

/** By then the last item, had it been made after all, has been found by the mark it carries */
function mayAskAgain(link: Link, awaited: string, task: LinkedTask): boolean {
  if (!link.askedAt) return true;
  if (link.externalId === awaited && Date.now() - link.askedAt.getTime() < ASK_AGAIN_MS) {
    return !!link.comparedAt && task.updatedAt > link.comparedAt;
  }
  return true;
}

async function askFor(round: Round, type: string, existing: Link | undefined, task: LinkedTask): Promise<void> {
  const { db, projectId, tracker, result } = round;
  const asked = {
    externalId: awaitedId(type, task),
    askedAt: new Date(),
    comparedAt: null,
    site: tracker.site,
    baseline: { description: { remote: digest(""), local: null } },
    sending: onTheWay(round, task, [...CREATED_WITH]),
  };
  let link: Link;
  if (existing) {
    await note(round, existing, asked);
    link = { ...existing, ...asked };
  } else {
    const made = await db.TrackerLink.create({ project: projectId, source: tracker.source, task: task._id, externalKey: "", madeHere: true, ...asked });
    link = { _id: made._id, task: task._id, externalKey: "", madeHere: true, remoteUpdatedAt: null, heldStatus: "", ...asked };
  }

  let made: Awaited<ReturnType<typeof tracker.create>>;
  try {
    made = await tracker.create(type, String(task._id), outgoing(task, [...CREATED_WITH]));
  } catch (err) {
    if (err instanceof ItemRefusal) return failed(round, link, task, err.message);
    if (err instanceof Unconfirmed) await note(round, link, { problem: err.message });
    else await note(round, link, { askedAt: null, sending: {} });
    throw err;
  }
  link.sending = onTheWay(round, task, CREATED_WITH.filter((field) => made.refused[field] === undefined));
  await note(round, link, { sending: link.sending });
  await claim(round, link, made);
  result.sent += 1;
  await reconcile(round, { ...link, externalId: made.id, externalKey: made.key }, task);
}

/** The item a link was waiting for exists */
export async function claim(round: Round, link: Link, { id, key }: { id: string; key: string }): Promise<void> {
  const { db, projectId, tracker } = round;
  try {
    await db.Task.updateOne(
      { _id: link.task, project: projectId, "externalRef.id": { $exists: false } },
      { $set: { externalRef: { source: tracker.source, id: key } } },
      { timestamps: false }
    );
  } catch (err) {
    if ((err as { code?: number }).code !== DUPLICATE_KEY) throw err;
  }
  await note(round, link, { externalId: id, externalKey: key, askedAt: null, problem: "" });
}
