import type { ScopedDb } from "@/lib/db-scope";
import { runStateOf } from "@/lib/run-state";
import { toApiHold } from "@/lib/task-hold";
import { DEFAULT_PRIORITY, type ApiBoardHold, type ApiBoardLinkedPR, type ApiBoardTask, type ApiRecurrence, type ApiTaskExecution, type ITaskHold } from "@/types";

const COPIED = [
  "_id",
  "project",
  "taskNumber",
  "title",
  "status",
  "priority",
  "category",
  "assignee",
  "createdBy",
  "dueDate",
  "blockedBy",
  "parent",
  "progress",
  "sprint",
  "customFieldValues",
  "order",
  "execution",
  "waitingFor",
  "activeSince",
  "archivedAt",
  "createdAt",
  "updatedAt",
] as const satisfies readonly (keyof ApiBoardTask)[];

// Put on the row by the route, from other collections
const WORKED_OUT = ["parent", "progress", "waitingFor", "activeSince"] as const satisfies readonly (typeof COPIED)[number][];

const LINK_COPIED = [
  "provider",
  "number",
  "title",
  "state",
  "url",
  "mergedAt",
  "ci",
  "ciLabel",
  "ciNotReported",
  "ciPassed",
  "ciDoubted",
] as const satisfies readonly (keyof ApiBoardLinkedPR)[];

const RECURRENCE_COPIED = ["frequency", "interval", "endDate"] as const satisfies readonly (keyof ApiRecurrence)[];

// Plain rows skip the schema's defaults, which a row stored before a field existed relies on; board-task.test.ts
// holds these to the schema
const DEFAULTS = {
  status: "planned",
  priority: DEFAULT_PRIORITY,
  category: "user-story",
  assignee: null,
  dueDate: null,
  sprint: null,
  customFieldValues: {},
  order: 0,
  archivedAt: null,
};
const LINK_DEFAULTS = { provider: "github", state: "open", mergedAt: null, ci: "none", ciLabel: null, ciNotReported: false, ciPassed: false, ciDoubted: false };
const RECURRENCE_DEFAULTS = { endDate: null };

export const BOARD_TASK_SELECT = [
  ...COPIED.filter((field) => !(WORKED_OUT as readonly string[]).includes(field)),
  "checklist.done",
  "linkedPRs",
  "recurrence",
  "relations",
  // Read to work out what the task waits for; none of them is answered
  "agent",
  "assignedBy",
  "pmAssignedFor",
  "decision.state",
  "decision.createdAt",
  ...["_id", "kind", "state", "askedBy", "askedIn", "askedAt"].map((field) => `question.${field}`),
  ...["user", "client", "takenAt", "renewedAt", "question", "sessionHash"].map((field) => `hold.${field}`),
].join(" ");

export const boardTaskPopulateFields = [
  { path: "assignee", select: "username fullName" },
  { path: "createdBy", select: "username fullName" },
];

type Row = Record<string, unknown>;
type StoredRelation = { type: string; task?: unknown };

const pick = (from: Row, fields: readonly string[], defaults: Row = {}) =>
  Object.fromEntries(fields.map((field) => [field, from[field] === undefined ? defaults[field] : from[field]]));

const blockersOf = (task: Row) => (task.blockedBy ?? []) as unknown[];
const relationsOf = (task: Row) => (task.relations ?? []) as StoredRelation[];

/** The ids these tasks link to that still name a task: deleting one leaves the links to it behind. */
export async function linkedTaskIds(db: ScopedDb, tasks: Row[]): Promise<Set<string>> {
  const found = new Set(tasks.map((task) => String(task._id)));
  const elsewhere = new Set<string>();
  for (const task of tasks) {
    for (const linked of [...blockersOf(task), ...relationsOf(task).map((relation) => relation.task)]) {
      if (linked && !found.has(String(linked))) elsewhere.add(String(linked));
    }
  }
  if (elsewhere.size === 0) return found;
  const rows = await db.Task.find({ _id: { $in: [...elsewhere] } }, "_id").lean();
  for (const row of rows) found.add(String(row._id));
  return found;
}

export type Holders = ReadonlyMap<string, { username: string; fullName?: string }>;

export async function holdersOf(db: ScopedDb, tasks: { hold?: ITaskHold | null }[]): Promise<Holders> {
  const ids = [...new Set(tasks.flatMap((task) => (task.hold ? [String(task.hold.user)] : [])))];
  if (ids.length === 0) return new Map();
  const users = await db.User.find({ _id: { $in: ids } }, "username fullName").lean();
  return new Map(users.map((user) => [String(user._id), user]));
}

function toBoardHold(hold: ITaskHold | null | undefined, holders: Holders): ApiBoardHold | undefined {
  const shown = toApiHold(hold, holders.get(String(hold?.user)) ?? null);
  return (
    shown && {
      user: shown.user,
      client: shown.client,
      session: shown.session,
      since: shown.since,
      quiet: shown.quiet,
      ...(shown.quiet && { lastHeardAt: shown.renewedAt }),
    }
  );
}

/** A run as it stands, which reads the same as long as it does: a live one reports several times a minute */
function toTimelessRun(execution: ApiTaskExecution | undefined): ApiTaskExecution | undefined {
  if (!execution) return undefined;
  const { asOf: _asOf, phaseAt, ...run } = execution;
  const quiet = runStateOf(execution) === "quiet";
  return { ...run, quiet, ...(quiet && { phaseAt }) };
}

export function toBoardTask(
  task: Row,
  linked: ReadonlySet<string>,
  holders: Holders = new Map(),
  { timeless = false }: { /** Without the time of the read, which the page takes from elsewhere */ timeless?: boolean } = {}
): Row {
  const checklist = (task.checklist ?? []) as { done?: boolean }[];
  const links = (task.linkedPRs ?? []) as Row[];
  return {
    ...pick(task, COPIED, DEFAULTS),
    ...(timeless && { execution: toTimelessRun(task.execution as ApiTaskExecution | undefined) }),
    blockedBy: blockersOf(task).filter((id) => linked.has(String(id))).map((id) => ({ _id: id })),
    // Neither subdocument whole: what a card does not read would keep the list from reading as unchanged
    recurrence: task.recurrence ? pick(task.recurrence as Row, RECURRENCE_COPIED, RECURRENCE_DEFAULTS) : null,
    linkedPRs: links.map((link) => ({ ...pick(link, LINK_COPIED, LINK_DEFAULTS), ciRead: !!link.ciReadAt })),
    checklist: checklist.map(({ done }) => ({ done: !!done })),
    hold: toBoardHold(task.hold as ITaskHold | null | undefined, holders),
    relations: relationsOf(task).map(({ type, task: id }) => ({ type, task: linked.has(String(id)) ? { _id: id } : null })),
  };
}
