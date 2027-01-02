import { creationRights } from "@/lib/permissions";
import { HydratedDocument, Types } from "mongoose";
import { raiseBoardVersion } from "@/lib/board-version";
import { QUIET_MS } from "@/lib/run-state";
import { connectDB } from "@/lib/db";
import { Task } from "@/models/task";
import {
  ApiTaskExecution,
  ApiTaskHold,
  ICustomField,
  ITask,
  ITaskExecution,
  RunConflict,
  DEFAULT_PRIORITY,
  PRIORITIES,
  RuleConflict,
} from "@/types";
import { getColumnIds, defaultStatusFor, roleOf, getProjectColumns, columnIdsWithRole } from "@/lib/columns";
import { BoardCannotClaim, ROLES_A_RUN_NEEDS } from "@/lib/claim-refusal";
import { escalationColumnId } from "@/lib/escalation";
import { isRunnable, normaliseComposition } from "@/lib/agent-rules";
import { taskKeyOf } from "@/lib/task-key";
import { withoutBlockMarks } from "@/lib/question-in-comment";
import { displayNameOf, plainName } from "@/lib/usernames";
import { logActivities, logActivity } from "@/lib/activity";
import { dispatchWebhooks } from "@/lib/webhooks";
import { dispatchNotifications } from "@/lib/notifications";
import {
  createNotifications,
  collectRecipients,
  resolveMentions,
  assigneeIdOf,
} from "@/lib/in-app-notifications";
import { notifyBoardFeed } from "@/lib/board-feed";
import { pillToneForRole } from "@/lib/email-template";
import { criterionChanges, parseChecklistString } from "@/lib/checklist";
import { undoneChecklist } from "@/lib/task-duplicate";
import {
  COMMENT_BODY_MAX_LENGTH,
  COMMENT_BODY_RULE,
  CRITERION_TEXT_RULE,
  MAX_CHECKLIST_ITEMS,
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_RULE,
  isValidCriterionText,
  isValidTaskTitle,
  rendersBlank,
} from "@/lib/identifiers";
import {
  validateCustomFieldValues,
  sanitizeCustomFieldValues,
  applyFieldChanges,
  asValueRecord,
  isFieldChanges,
  type FieldChanges,
  customFieldActivityChanges,
} from "@/lib/custom-fields";
import { normaliseRecurrence, nextOccurrence, keptAnchor } from "@/lib/recurrence";
import type { NormalisedRecurrence } from "@/lib/recurrence";
import { onTaskStatusChanged } from "@/lib/pm/triggers";
import { canBeAssigned, onBoard, permissionsIn, recipientsWithAccess, type IdentifiedSubject } from "@/lib/grants";
import { noAccessToAssign } from "@/lib/assignee-refusal";
import { workerUsername } from "@/lib/worker-user";
import { EXECUTION_LEASE_MS } from "@/lib/execution-lease";
import { pmUserId } from "@/lib/pm/pm-user";
import { supersedableStates } from "@/lib/task-decisions";
import { populateWithin, type ScopedDb } from "@/lib/db-scope";
import { NOT_ARCHIVED } from "@/lib/task-archive";
import {
  UNATTENDED,
  WITH_HOLD,
  heldAgainst,
  judgeHold,
  liveHold,
  notHeldAgainst,
  refuseHold,
  refuseTakenBack,
  startAnswer,
  takenBackFrom,
  type HoldActor,
  type HoldVerdict,
} from "@/lib/task-hold";
import { withApprovals } from "@/lib/approvals";
import { judgeRules, leavesRules, needsPullRequest, RULE_PATHS, type RuleBoard, type Unread } from "@/lib/column-rules";
import { recordRuleOverride, recordRuleRefusal, rereadForRules, rereadOne, ruleRefusal, whyUnread, type Asking, type RereadDepth, type RuleRefusal } from "@/lib/rule-evidence";
import { logProjectAudit } from "@/lib/projectAudit";
import { withAiMark } from "@/lib/pm/username";
import { nameMentions } from "@/lib/mention-names";
import { currentGeneratedBy } from "@/lib/ai-generated";
import { actingThrough, currentProvenance, provenanceFields } from "@/lib/activity-source";

export const MAX_EXECUTION_ATTEMPTS = 3;
export const FREE_QUESTIONS = 5;

// Read once, so the claim below and the state machine that defines these cannot drift apart
const SUPERSEDABLE_DECISIONS = supersedableStates();

// Long enough for "gates:build" or "Edit src/lib/task-service.ts", short enough that a badge
// cannot become a payload
export const MAX_PHASE_LENGTH = 120;

// Expired runs one poll will move, each costing a couple of round trips on the request answering a worker
const EXPIRY_BATCH = 50;

const PHASE_FIELDS = ["execution.phase", "execution.phaseAt", "execution.phaseSeq"];
// A run's identity has to die with the run. recordTaskPhase matches on runId, so a runId left
// behind on a released task lets that worker replay its own old run onto a task it no longer holds
// — and the release unsets phaseSeq, so the $exists branch would accept any seq, stale ones too.
const RUN_FIELDS = [...PHASE_FIELDS, "execution.runId", "execution.stop"];
export const UNSET_RUN = Object.fromEntries(RUN_FIELDS.map((field) => [field, ""]));

// A worker used to claim an unassigned task and assign it to itself, and that assignment has to die
// with the run — every way back to the board, or the task is left assigned to a machine that is not
// running it and no worker will ever claim it again.
//
// Conditional, not unconditional: these same updates are what a person dragging a card goes
// through, and clearing their assignment would be a bug of its own.
//
// Two conditions, and both got here by being wrong first.
//
// `runId`, not `workerId`: workerId is deliberately left behind when a run ends — every reader
// pairs it with runId to tell a live run from a memory of one. Keying on it here meant an ordinary
// status change on a long-finished task still cleared its assignee, so "assign it to claude, then
// drag it to To Do" quietly undid the assignment — assignment is still central to the hand-over,
// and the worker would simply never pick the task up.
//
// `assignedByRun` says the claim is what put the assignee there. Since BP-358 a claim only ever
// takes a task somebody already assigned, so it writes this `false` every time and this half of
// the condition is here for one shrinking population: runs claimed by the older code and still in
// flight across the deploy, plus tasks it already stamped. Releasing a task a person assigned must
// give it back to that person rather than blank the field — a released task with no assignee drops
// out of what the worker may claim and is never retried. Missing means true: tasks claimed before
// this field existed went through a filter that refused any assignee, so back then the run really
// did set it.
//
// `$ifNull` alone was wrong and shipped once: `execution.runId` defaults to the empty string, and
// an empty string is TRUTHY in MongoDB's `$cond` — unlike in JavaScript. So every ordinary status
// change cleared the assignee of every task that had ever been near the execution subdocument.
// Compare explicitly; do not lean on truthiness across that boundary.
const RUN_RELEASES_ASSIGNEE = {
  $and: [
    { $ne: [{ $ifNull: ["$execution.runId", ""] }, ""] },
    { $eq: [{ $ifNull: ["$execution.assignedByRun", true] }, true] },
  ],
};

// assignedBy mirrors assignee on the same condition, and only on this one: a RUN giving back an
// assignment it invented must leave no assigner behind either, or the field goes on describing a
// person who has nothing to do with the empty one. A PERSON unassigning a task is the opposite
// case — there `updateTask` records who did it, because somebody did.
export const CLEAR_WORKER_ASSIGNEE = {
  assignee: { $cond: [RUN_RELEASES_ASSIGNEE, null, "$assignee"] },
  assignedBy: { $cond: [RUN_RELEASES_ASSIGNEE, null, "$assignedBy"] },
};

// A release only applies to a task the run still holds. Status alone is not enough: a board may
// define two columns with the active role, and a forced move between them leaves the task active
// while the run is already gone — the release would then pull it back to the approved column and
// spend an attempt for a move somebody made deliberately.
const STILL_HELD = { "execution.runId": { $nin: ["", null] } };
export const CHANGED_MEANWHILE = "The task changed while this was being written. Read it again and retry.";
export const NO_RUN = { "execution.runId": { $in: ["", null] } };

// An older release cleared a run without its stop, so a mark may be an earlier run's: whose it is counts.
// `false` equals no run id, present, null or missing, so a task with neither field is not stopped
export const NOT_STOPPED = { $expr: { $ne: [{ $ifNull: ["$execution.stop.runId", false] }, "$execution.runId"] } };

const ATTEMPT_REFUND = { "execution.attempts": { $add: ["$execution.attempts", -1] } };

const QUESTIONS_ASKED = { $ifNull: ["$execution.questions", 0] };
const QUESTION_REFUND = {
  "execution.questions": { $add: [QUESTIONS_ASKED, 1] },
  "execution.attempts": {
    $cond: [{ $lt: [QUESTIONS_ASKED, FREE_QUESTIONS] }, ATTEMPT_REFUND["execution.attempts"], "$execution.attempts"],
  },
};

export { EXECUTION_LEASE_MS };

/**
 * The one resolution both writers use, because they disagreed about everything that was not a
 * plain username. `createTask` coerced with `String()`, so a populated assignee — the shape a GET
 * answers with — became `@[object Object]`; `updateTask` let the same value past a `typeof` check
 * and into the cast, where it left the route a 500.
 */
async function assigneeStillActive(db: ScopedDb, assignee: unknown): Promise<boolean> {
  const id = (assignee as { _id?: unknown } | null)?._id ?? assignee;
  if (!id) return false;
  return !!(await db.User.exists({ _id: String(id), deactivatedAt: null }));
}

type ResolvedAssignee = { user: { _id: Types.ObjectId; username: string; deactivatedAt?: Date | null } };

async function resolveAssignee(db: ScopedDb, value: unknown): Promise<ResolvedAssignee | TaskServiceResult> {
  if (typeof value !== "string") {
    return { ok: false, error: "The assignee must be a username", status: 400 };
  }
  const user = await db.User.findOne({ username: value.trim().toLowerCase() });
  if (!user) return { ok: false, error: noAccessToAssign(value), status: 400 };
  return { user: user as unknown as ResolvedAssignee["user"] };
}

// A task on this board already names them, so only there does the reason not say they exist.
async function assigneeRefusal(
  db: ScopedDb,
  user: ResolvedAssignee["user"],
  projectId: string
): Promise<TaskServiceResult> {
  const named = user.deactivatedAt && (await db.Task.exists({ project: projectId, assignee: user._id }));
  if (named) return { ok: false, error: `${user.username} is deactivated`, status: 400 };
  if ((await recipientsWithAccess(db, [String(user._id)], projectId)).length > 0) {
    return { ok: false, error: `@${user.username}'s role on this board cannot be given work, so the task cannot be assigned to them. A board owner can change their role under the project's Settings → General.`, status: 400 };
  }
  return { ok: false, error: noAccessToAssign(user.username), status: 400 };
}

export const LINKED_TASK_ASSIGNEE = { path: "assignee", select: "username fullName" };

// The one list, used by task-service's own writes and by both task routes. It was three copies
// until BP-358's review: `assignedBy` had to be added to each, and dropping it from any one left
// that route answering with a bare ObjectId — so the Agent row's "Krzysiek assigned it" degraded
// to "Somebody else assigned it" with nothing failing anywhere.
export const taskPopulateFields = [
  { path: "assignee", select: "username fullName" },
  // Named, not left as an id: this is what the agent picker reads to say why nothing will run a
  // task somebody else handed over, and "assigned by 6a70…" answers nobody's question
  { path: "assignedBy", select: "username fullName" },
  { path: "createdBy", select: "username fullName" },
  // Named for the same reason, and it is the one field on the task that decides what executes:
  // `/api/agents` withholds other people's personal agents, so without the name here the picker
  // cannot resolve the id and renders "No agent" over a task that is carrying one.
  { path: "agent", select: "name" },
  { path: "blockedBy", select: "taskNumber title status category archivedAt assignee createdBy", populate: LINKED_TASK_ASSIGNEE },
  {
    path: "relations.task",
    select: "taskNumber title status category archivedAt assignee createdBy",
    populate: LINKED_TASK_ASSIGNEE,
  },
];

/** The id behind a ref that may or may not have been populated. Guarded first: typeof null is "object". */
function refId(ref: unknown): string {
  return ref && typeof ref === "object" && "_id" in ref
    ? String((ref as { _id: unknown })._id)
    : String(ref ?? "");
}

export const CRITERION_ROWS_PER_WRITE = 20;

// History stores the agent's name. An id is the fallback, which the activity route resolves again.
async function storedAgentName(db: ScopedDb, ref: unknown): Promise<string> {
  const id = refId(ref);
  if (!id) return "";
  try {
    const found = await db.Agent.findById(id, "name").lean<{ name?: string }>();
    return found?.name || id;
  } catch {
    return id;
  }
}

function populatedAgentName(ref: unknown): string {
  const name = ref && typeof ref === "object" ? (ref as { name?: unknown }).name : undefined;
  return typeof name === "string" && name ? name : refId(ref);
}

export type TaskServiceResult<T = ITask> =
  | { ok: true; data: T; hold?: ApiTaskHold; notice?: string }
  | { ok: false; error: string; status: number; runConflict?: RunConflict; holdConflict?: ApiTaskHold; ruleConflict?: RuleConflict };

/**
 * A run still holding this task, or null. Keyed on runId: every exit from the active column
 * clears it, while workerId and startedAt are left behind as history.
 *
 * Deliberately not judged by silence. `agent` reports on tool use rather than on a clock, so a
 * worker thinking hard for several minutes looks identical to a dead one — and guessing wrong
 * throws away real work. Staleness is the lease's job (EXECUTION_LEASE_MS); taking a task from a
 * machine early is a person's decision, made through `force`.
 */
export function runHolding(task: {
  execution?: { runId?: string; workerId?: string; phase?: string; phaseAt?: Date | null };
}): RunConflict | null {
  const execution = task.execution;
  if (!execution?.runId) return null;
  return {
    workerId: execution.workerId || "",
    phase: execution.phase || "starting",
    phaseAt: execution.phaseAt ? new Date(execution.phaseAt).toISOString() : null,
  };
}

/**
 * The refusal a run-held task gets, for a caller that is not going through `changeStatus` or
 * `updateTask`. Exported so the delete route answers in the wording and the shape the other three
 * writers already answer in, rather than growing a fourth (BP-337).
 *
 * `null` when no run holds the task, which is the ordinary case and reads as "carry on".
 */
export async function heldRunRefusal(
  db: ScopedDb,
  // The shape runHolding actually reads, not ITaskExecution: demanding the whole subdocument makes
  // every caller build fields this never looks at
  task: { execution?: Parameters<typeof runHolding>[0]["execution"]; taskNumber: number },
  projectKey: string | null | undefined,
  action = "move"
  // Never the success branch: this only ever answers "no, and here is why", so a caller does not
  // have to narrow a union it can never see the other side of
): Promise<Extract<TaskServiceResult, { ok: false }> | null> {
  const conflict = runHolding(task);
  if (!conflict) return null;
  return refuseHeldRun(db, conflict, taskKeyOf(projectKey, task.taskNumber), action);
}

async function refuseHeldRun(
  db: ScopedDb,
  conflict: RunConflict,
  taskKey: string,
  // The three writers that move a task say "move it anyway"; delete reaches the same refusal and
  // told the caller to move it, which is advice about a different act (BP-337 review)
  action = "move"
): Promise<Extract<TaskServiceResult, { ok: false }>> {
  const worker = conflict.workerId
    ? await db.Worker.findById(conflict.workerId, "name").lean()
    : null;
  const name = (worker?.name as string) || conflict.workerId || "a worker";
  return {
    ok: false,
    error: `${taskKey} is being executed by ${name} (phase ${conflict.phase}). Stop the worker, or ${action} it anyway to take the task from it.`,
    status: 409,
    runConflict: { ...conflict, ...(worker?.name ? { workerName: worker.name as string } : {}) },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = Record<string, any>;

/**
 * A task's sprint is written from the request body, and nothing else re-checks it — the sprint
 * routes then read and sweep by sprint id, so a cross-project reference lets one board's task
 * appear in another board's counts and be moved by its sprint completion (BP-314).
 */
/**
 * Whether this agent may be written onto this project's task, and why not.
 *
 * A project agent belongs to one project and must not be borrowed by another's task — the same
 * shape of cross-project reference BP-314 closed for sprints. Global and personal agents run
 * anywhere their owner can reach.
 *
 * Runnability is checked here too, because since BP-358 the task's own agent is the only thing
 * that reaches a machine. Every agent is born empty — `NewAgent` carries no composition — and an
 * empty one is a draft, which agent-rules deliberately stores rather than refuses. Written onto a
 * task it becomes a claim the worker cannot serve: `snapshotFor` answers null, the route hands the
 * task straight back, and the task sorts first on the next poll thirty seconds later. That is the
 * task's own queue position, so every other claimable task on the project waits behind it.
 *
 * `assigneeAfter` is who the task belongs to once this update lands, and it is what keeps a
 * personal agent personal. Authoring one is open to anyone, so its steps are a composition nobody
 * vetted — a project agent is project-admin (`/api/agents`), a global one is shipped. A claim runs
 * on the machine of whoever assigned the task to themselves, which need not be whoever chose the
 * agent, so "the actor owns it" alone would let a member compose `merge` with no review gate and
 * point a colleague's self-assigned task at it. `agent-rules` grades that composition risky rather
 * than broken, so it stores; and a step's capability is not something the prompt around it can
 * argue with.
 */
async function agentUsableOnProject(
  db: ScopedDb,
  projectId: string,
  agent: unknown,
  actingUserId: unknown,
  assigneeAfter: unknown
): Promise<{ ok: true } | { ok: false; error: string }> {
  const unusable = { ok: false as const, error: "That agent cannot run on this project" };
  if (typeof agent !== "string" || !Types.ObjectId.isValid(agent)) return unusable;
  const found = await db.Agent.findById(agent, "scope project owner name composition").lean();
  if (!found) return unusable;
  if (found.scope === "project" && String(found.project) !== String(projectId)) return unusable;
  // A personal agent is somebody's own; pointing a task at another person's would run their
  // prompts, with write access, on this project's checkout.
  if (found.scope === "user" && String(found.owner) !== String(actingUserId)) return unusable;
  if (found.scope === "user" && String(found.owner) !== String(assigneeAfter ?? "")) {
    return {
      ok: false,
      error:
        "A personal agent only runs on your own tasks. Assign this task to yourself, or pick one of the project's agents.",
    };
  }

  if (!isRunnable(normaliseComposition(found.composition))) {
    return {
      ok: false,
      error: `"${found.name}" has no steps in it yet, so a machine handed this task would have nothing to run. Add at least one step to it first.`,
    };
  }
  return { ok: true };
}

/**
 * Whether the agent this task already carries is a personal one the incoming assignee could not
 * have chosen — the only kind a hand-over invalidates.
 *
 * A missing agent answers false rather than clearing: a dangling reference is not somebody's
 * composition, and `DELETE /api/agents/:id` refuses while any task points at one, so this is a
 * hand-edited database rather than a state the product produces.
 */
export async function personalAgentAlienTo(db: ScopedDb, agent: unknown, assigneeAfter: unknown): Promise<boolean> {
  const found = await db.Agent.findById(agent, "scope owner").lean();
  if (!found || found.scope !== "user") return false;
  // "" for an unassigned task, which never equals an owner: nobody holds it, so nobody chose it
  return String(found.owner) !== refId(assigneeAfter);
}

async function sprintBelongsToProject(db: ScopedDb, projectId: string, sprint: unknown): Promise<boolean> {
  if (typeof sprint !== "string" || !Types.ObjectId.isValid(sprint)) return false;
  return (await db.Sprint.exists({ _id: sprint, project: projectId })) !== null;
}

/** A title both writers must agree on: the schema marks it `required` and trims it, so anything
 *  blank is a refusal rather than a write, and the trimmed string is what gets stored.
 *
 *  `trim()` is not the whole of blank, which is the second refusal: a zero-width space survives it
 *  and renders as no title at all, and nothing capped the length at any layer (BP-440). */
function titleOrRefusal(value: unknown): string | TaskServiceResult {
  // `rendersBlank`, not `trim() === ""`: a title of one zero-width space is blank to everybody who
  // looks at it and empty to nobody who measures it, and it kept the older message either way.
  if (typeof value !== "string" || rendersBlank(value)) {
    return { ok: false, error: "Title is required", status: 400 };
  }
  const title = value.trim();
  if (!isValidTaskTitle(title)) {
    return { ok: false, error: TASK_TITLE_RULE, status: 400 };
  }
  return title;
}

/**
 * The schema's own caster for a field, `a.b` reaching into a subdocument array.
 *
 * Throws rather than returning undefined when the path is gone. A guard that cannot ask the caster
 * would otherwise allow every value silently — and the unit suite mocks the model, so a renamed
 * field would take the guard with it and nothing would go red (BP-499).
 */
function casterFor(field: string): { cast: (value: unknown) => unknown } {
  const [head, ...rest] = field.split(".");
  const path = Task.schema?.path(head);
  const resolved = rest.length
    ? (path as unknown as { schema?: { path: (p: string) => unknown } } | undefined)?.schema?.path(
        rest.join(".")
      )
    : path;
  if (!resolved) {
    throw new Error(`task-service: the Task schema has no path "${field}"`);
  }
  return resolved as { cast: (value: unknown) => unknown };
}

/**
 * Whether the schema's own caster takes this value — asked of the caster rather than restated.
 * `Number([])` is 0 and `Number([5])` is 5, yet Mongoose refuses both, so a hand-rolled rule
 * reading "anything Number() makes finite" lets an array past the guard and into the CastError
 * the guard exists to prevent.
 */
function castsToSchema(field: string, value: unknown): boolean {
  const caster = casterFor(field);
  try {
    caster.cast(value);
    return true;
  } catch (error) {
    // Only a CastError is a refusal. Anything else `cast` throws does not depend on the value, so
    // answering 400 to it would refuse EVERY create with "your description is wrong". A *missing*
    // path is not caught here at all — `casterFor` threw before the try, deliberately.
    return (error as { name?: string } | null)?.name !== "CastError";
  }
}

/**
 * The rows a checklist is made of, as they arrive from a request body. `done` and `_id` are held
 * as they arrived rather than as their types: the write casts them, and a guard that pre-coerced
 * would be a second implementation of the cast.
 */
interface ChecklistInput {
  text: string;
  done?: unknown;
  _id?: unknown;
}

/** As it will be stored: a rule must not read `"false"` as a tick the cast then takes off */
const asStored = (items: ChecklistInput[]) => items.map(({ done }) => ({ done: done !== undefined && casterFor("checklist.done").cast(done) === true }));

/**
 * The same agreement for acceptance criteria. `checklist[].text` is `required` too, and the raw
 * array arrives straight off the request body — so clearing a criterion on the task screen was the
 * title bug one section lower, byte for byte: the same autosave, the same escaped ValidationError,
 * the same 500. The `acceptanceCriteria` string path never had *that*, because parseChecklistString
 * drops blank lines already — it does have BP-440's, so it goes through here too now.
 *
 * Adding a criterion is unaffected: CriteriaSection refuses to append a blank one, so no legitimate
 * gesture sends an empty text and this can only ever catch the destructive one.
 */
function checklistOrRefusal(value: unknown): ChecklistInput[] | TaskServiceResult {
  if (!Array.isArray(value)) {
    return { ok: false, error: "Checklist must be a list of criteria", status: 400 };
  }
  // Every board load returns tasks whole, so one task grown towards the document ceiling slows the
  // board for everybody on it (BP-323)
  if (value.length > MAX_CHECKLIST_ITEMS) {
    return { ok: false, error: `A task can have at most ${MAX_CHECKLIST_ITEMS} acceptance criteria`, status: 400 };
  }
  const items: ChecklistInput[] = [];
  for (const raw of value) {
    const text = (raw as { text?: unknown } | null)?.text;
    if (typeof text !== "string" || rendersBlank(text)) {
      return { ok: false, error: "An acceptance criterion is required", status: 400 };
    }
    if (!isValidCriterionText(text.trim())) {
      return { ok: false, error: CRITERION_TEXT_RULE, status: 400 };
    }
    /**
     * Allowlisted, not spread. The spread that stood here kept an existing row's `_id` and `done`
     * — and every other key the body carried, uncast, straight into `Task.create`, which on create
     * is past the `$inc` that mints the task number. `{"done": {}}` and a mangled `_id` were a 500
     * and a permanently burnt number (BP-499). The two worth keeping are judged by the same caster
     * the write will use.
     */
    const row = (raw ?? {}) as Record<string, unknown>;
    const item: ChecklistInput = { text: text.trim() };

    // `null` is dropped rather than stored, the same as `_id` below: the Boolean cast takes it,
    // but `done` is typed as a boolean everywhere that reads it, and the schema default is false.
    if ("done" in row && row.done !== null) {
      if (!castsToSchema("checklist.done", row.done)) {
        return { ok: false, error: "A criterion is either done or it is not", status: 400 };
      }
      item.done = row.done;
    }

    // Blank means a row that has no id yet, which is what the screen sends for a new criterion —
    // dropping the key lets Mongoose mint one, where keeping `null` would store a null id.
    if ("_id" in row && row._id !== null && row._id !== "") {
      if (!castsToSchema("checklist._id", row._id)) {
        return { ok: false, error: "A criterion's id is not an id", status: 400 };
      }
      item._id = row._id;
    }

    items.push(item);
  }
  return items;
}

/** What Mongoose's Date cast accepts: a Date, a timestamp, or a string it can parse. */
function castsToDate(value: unknown): boolean {
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  if (typeof value !== "string" && typeof value !== "number") return false;
  return !Number.isNaN(new Date(value).getTime());
}

/**
 * The fields the SCHEMA judges rather than either writer: `priority` is an enum, `dueDate` a Date
 * cast, `recurrence` a subdocument whose interval is required. A wrong value on any of them is a
 * ValidationError or a CastError nobody catches, so the route answers 500 where 400 belongs — the
 * same family BP-437 closed for `title` and `checklist[].text`, one field at a time.
 *
 * On create it costs more than the status code: the guard runs before the `$inc` that mints the
 * task number, so a refusal past it would spend a number on a task that never exists. Reachable
 * rather than hypothetical — MCP's `create_task` declares `priority` as a free-form string and
 * forwards it unchecked, so a model writing "critical" got a 500 and a permanent hole in the
 * board's numbering (BP-438).
 *
 * Only the keys actually present are judged: an update writes what it names and nothing else.
 */
function schemaValuesOrRefusal(values: Body): TaskServiceResult | null {
  // Both refusals below are sliced: they reach a model as a tool result, same as noAccessToAssign.
  if ("priority" in values && !PRIORITIES.includes(values.priority)) {
    return {
      ok: false,
      error: `Invalid priority "${String(values.priority).slice(0, 64)}"; must be one of: ${PRIORITIES.join(", ")}`,
      status: 400,
    };
  }

  // `""` is what a cleared date input sends, and Mongoose's own cast turns it into null the way it
  // does an explicit one — refusing it here would be stricter than the schema this stands in for.
  const dueDate = values.dueDate;
  if ("dueDate" in values && dueDate !== null && dueDate !== "" && !castsToDate(dueDate)) {
    return { ok: false, error: `Invalid due date "${String(dueDate).slice(0, 64)}"`, status: 400 };
  }

  // Both go straight to the write, so a shape the cast throws on left the route as a 500 — and on
  // create that 500 lands past the `$inc`, spending a task number on a task that never exists
  // (BP-445). Clearing either field is untouched: the caster takes `null` itself, and both writers
  // default an absent one before they ask.
  if ("description" in values && !castsToSchema("description", values.description)) {
    return { ok: false, error: "Description must be text", status: 400 };
  }
  if (typeof values.description === "string" && values.description.length > TASK_DESCRIPTION_MAX_LENGTH) {
    return {
      ok: false,
      error: `Description must be at most ${TASK_DESCRIPTION_MAX_LENGTH.toLocaleString("en-US")} characters`,
      status: 400,
    };
  }

  if ("order" in values && !castsToSchema("order", values.order)) {
    return { ok: false, error: "Order must be a number", status: 400 };
  }

  // The name check below is skipped on a board with no categories at all, and the cast is what
  // would then throw. Unreachable today — the delete route refuses to remove the last one — so
  // this closes the case rather than a live hole, and removes the need to know that.
  if ("category" in values && !castsToSchema("category", values.category)) {
    return { ok: false, error: "Category must be text", status: 400 };
  }

  return null;
}

export async function createTask(
  db: ScopedDb,
  projectId: string,
  actorId: string,
  body: Body,
  // See updateTask's parameter of the same name (BP-419): only the PM's tools pass it.
  onWhoseInstruction: string | null = null,
  creator?: IdentifiedSubject,
  override: RuleOverride | null = null
): Promise<TaskServiceResult> {
  await connectDB();

  const rights = creator ? creationRights(await permissionsIn(db, creator, projectId)) : { place: true, assign: true };
  if (!rights.assign && body.assignee !== undefined && body.assignee !== null && body.assignee !== "") {
    return { ok: false, error: "Your role on this board does not let you assign tasks.", status: 403 };
  }

  const title = titleOrRefusal(body.title);
  if (typeof title !== "string") return title;

  // The string form goes through the same guard, and here rather than at the write below: it drops
  // blank lines already, but a criterion of zero-width spaces is not a blank line (BP-440), and a
  // refusal past the `$inc` costs a task number.
  const checklist = Array.isArray(body.checklist)
    ? checklistOrRefusal(body.checklist)
    : checklistOrRefusal(
        parseChecklistString(
          Array.isArray(body.acceptanceCriteria)
            ? body.acceptanceCriteria.join("\n")
            : (body.acceptanceCriteria ?? "")
        )
      );
  if (!Array.isArray(checklist)) return checklist;

  // Read, not incremented: minting the task number is what the whole of the validation below has
  // to happen in front of, so the project lookup the category and column lists need is split from
  // the `$inc` that spends a number (BP-438). Every refusal past that point leaves a permanent hole
  // in the board's numbering, for a task that never existed.
  const board = await db.Project.findById(projectId, `key categories customFields triageMode ${RULE_PATHS}`).lean();

  if (!board) {
    return { ok: false, error: "Project not found", status: 404 };
  }

  const categoryNames = (board.categories || []).map((c) => c.name);
  const category =
    body.category ??
    (categoryNames.includes("user-story") ? "user-story" : categoryNames[0] ?? "user-story");
  // Both refusals below are sliced: they reach a model as a tool result, same as noAccessToAssign.
  if (categoryNames.length > 0 && !categoryNames.includes(category)) {
    return {
      ok: false,
      error: `Invalid category "${String(category).slice(0, 64)}"; project categories: ${categoryNames.join(", ")}`,
      status: 400,
    };
  }

  const columnIds = getColumnIds(board);
  const status = (rights.place ? body.status : undefined) ?? defaultStatusFor(board);
  if (!columnIds.includes(status)) {
    return {
      ok: false,
      error: `Invalid status "${String(status).slice(0, 64)}"; project columns: ${columnIds.join(", ")}`,
      status: 400,
    };
  }

  let assigneeId = null;
  // Refused rather than dropped. An unresolved name used to leave `assigneeId` null and answer 201
  // with the task unassigned, so a caller that misspelt one was told the assignment happened.
  if (body.assignee !== undefined && body.assignee !== null && body.assignee !== "") {
    const resolved = await resolveAssignee(db, body.assignee);
    if (!("user" in resolved)) return resolved;
    if (!(await canBeAssigned(db, String(resolved.user._id), projectId))) {
      return assigneeRefusal(db, resolved.user, projectId);
    }
    assigneeId = resolved.user._id;
  }

  const priority = body.priority ?? DEFAULT_PRIORITY;
  const dueDate = body.dueDate || null;
  const normalised = normaliseRecurrence(body.recurrence);
  if (!normalised.ok) return { ok: false, error: normalised.error, status: 400 };
  const recurrence = normalised.value;
  const description = body.description ?? "";
  const order = body.order ?? 0;
  const schemaRefusal = schemaValuesOrRefusal({
    priority,
    dueDate,
    recurrence,
    description,
    order,
    category,
  });
  if (schemaRefusal) return schemaRefusal;

  const sprint = (await sprintBelongsToProject(db, projectId, body.sprint)) ? body.sprint : null;
  const customFieldValues = (() => {
    const raw = body.customFieldValues || {};
    if (typeof raw !== "object" || Array.isArray(raw)) return {};
    const defs = board.customFields || [];
    const sanitized = sanitizeCustomFieldValues(raw, defs);
    const result = validateCustomFieldValues(sanitized, defs);
    return result.valid ? sanitized : {};
  })();

  // No pull request can name a task that has no number yet, so there is nothing to read again
  const { missing } = judgeRules(board, status, { category, checklist: asStored(checklist) });
  if (missing.length > 0 && !override) {
    const refusal = ruleRefusal(board, status, missing, "The task was not created in");
    await logProjectAudit(db, projectId, actorId, "task_creation_refused", `"${title.slice(0, 80)}": ${refusal.error}`);
    return refusal;
  }

  // Nothing above this line spent a number and nothing below it may refuse: the request is known
  // to be answerable before the counter moves.
  const project = await db.Project.findOneAndUpdate(
    { _id: projectId },
    { $inc: { taskCounter: 1 } },
    { returnDocument: "after" }
  );

  if (!project) {
    return { ok: false, error: "Project not found", status: 404 };
  }

  const generatedBy = currentGeneratedBy();
  const triage =
    board.triageMode === "suggest" || board.triageMode === "auto"
      ? {
          state: "pending" as const,
          mode: board.triageMode,
          explicit: [
            ...(assigneeId ? ["assignee"] : []),
            ...(body.category !== undefined ? ["category"] : []),
            ...Object.keys(customFieldValues).filter((id) => customFieldValues[id]).map((id) => `custom:${id}`),
          ],
          attempts: 0,
          queuedAt: new Date(),
          suggestions: [],
        }
      : undefined;
  const task = await db.Task.create({
    project: projectId,
    taskNumber: project.taskCounter,
    title,
    description,
    priority,
    category,
    status,
    assignee: assigneeId,
    assignedBy: assigneeId ? actorId : null,
    pmAssignedFor: assigneeId ? onWhoseInstruction : null,
    dueDate,
    // Cast at the write, the way `order` and `description` are: the rows carry `done` and `_id`
    // exactly as the body sent them, judged but not coerced
    checklist: checklist as ITask["checklist"],
    sprint,
    customFieldValues,
    recurrence,
    order,
    ...(generatedBy && { generatedBy }),
    ...(triage && { triage }),
    createdBy: actorId,
  });

  const populated = await db.Task.findById(task._id).populate(taskPopulateFields);

  await logActivity(db, project._id, String(task._id), actorId, "created", "status", "", task.status);
  if (override && missing.length > 0) {
    await recordRuleOverride(db, { projectId, taskId: String(task._id), actorId, missing, reason: override.reason });
  }

  const eventPayload = {
    project: { key: project.key, name: project.name },
    task: {
      taskKey: taskKeyOf(project.key, task.taskNumber),
      title: task.title,
      status: task.status,
    },
  };
  dispatchWebhooks(db, projectId, "task_created", eventPayload);
  if (triage) {
    // Imported when needed: triage writes through updateTask, so a static import would be a cycle
    import("@/ee/ai/triage")
      .then(({ drainTriage }) => drainTriage(db, { taskId: String(task._id), limit: 1 }))
      .catch((err) => console.error("Triage could not start:", err));
  }
  dispatchNotifications(db, projectId, "task_created", eventPayload);

  const createdKey = taskKeyOf(project.key, task.taskNumber);
  // The personal counterpart of the shared team channel two lines up. Same event, different
  // audience: that one announces the board to a room nobody subscribed to individually, this one
  // reaches the people who ticked the row for themselves.
  notifyBoardFeed(db, {
    taskId: String(task._id),
    projectId,
    actorId,
    title: `New task ${createdKey} in ${project.name}`,
    digestTitle: `New task in ${project.name}`,
    body: task.title,
    email: async () => {
      const column = getProjectColumns(project).find((c) => c.id === status);
      return {
        kicker: "New on the board",
        taskKey: createdKey,
        taskTitle: task.title,
        taskPills: [
          { label: column?.label ?? status, tone: pillToneForRole(column?.role) },
          { label: capitalise(String(task.priority ?? DEFAULT_PRIORITY)), tone: "neutral" },
        ],
        taskMeta: [project.name, `created by ${await displayNameOf(db, actorId)}`].filter(Boolean).join(" · "),
        projectRef: project.key,
        taskNumber: task.taskNumber,
      };
    },
  });

  // Assigning an existing task told the assignee; creating one already assigned to them said
  // nothing, which is how the MCP, the PM agent and a worker all hand work over.
  if (assigneeId) {
    const taskKey = taskKeyOf(project.key, task.taskNumber);
    const column = getProjectColumns(project).find((c) => c.id === status);
    createNotifications(db, {
      type: "task_assigned",
      taskId: String(task._id),
      projectId,
      actorId,
      title: `${taskKey} assigned to you`,
      digestTitle: "assigned to you",
      body: task.title,
      recipientIds: [String(assigneeId)],
      email: {
        kicker: "Assigned to you",
        taskKey,
        taskTitle: task.title,
        taskPills: [
          { label: column?.label ?? status, tone: pillToneForRole(column?.role) },
          { label: capitalise(String(task.priority ?? DEFAULT_PRIORITY)), tone: "neutral" },
        ],
        taskMeta: [project.name, `created by ${await displayNameOf(db, actorId)}`]
          .filter(Boolean)
          .join(" · "),
        projectRef: project.key,
        taskNumber: task.taskNumber,
        assigneeId: String(assigneeId),
      },
    });
  }

  return { ok: true, data: populated as ITask };
}

/** A person's "move it anyway" past a column's rules, which is not `force`: that one is about a run */
export interface RuleOverride {
  reason: string;
}

/** How a writer meets a column's rules, and what one request has done about them so far */
interface RuleAnswer extends Asking {
  override: RuleOverride | null;
  /** Tried again by the clock, or reported twice: refused before, maybe in the same words */
  repeated: boolean;
  /** Left in review for a person when it is refused, which is how a worker's task is */
  waits: boolean;
  /** GitHub was asked about everything there is to ask it before a refusal */
  askedAll: boolean;
  /** The column the task was in before GitHub was asked, which may take seconds */
  askedIn?: string;
  /** What the request sent back as it was read before GitHub was asked, with the value of then */
  sentBack?: Record<string, string>;
}

export interface RuleOptions {
  override?: RuleOverride | null;
  reread?: RereadDepth;
  repeated?: boolean;
}

// Only a person's override counts, whoever passed one
const ruleAnswer = ({ override = null, reread = "full", repeated = false }: RuleOptions, actor: HoldActor, actorId: string, workerId?: string): RuleAnswer => ({
  override: actor.kind === "person" ? override : null,
  reread,
  repeated,
  waits: false,
  asker: workerId ? null : actor.kind === "connection" ? actor.credential : `${actor.kind}:${actorId}`,
  askedAll: false,
  asked: [],
  unread: null,
  confirmed: [],
  doubted: new Map(),
});

/**
 * What a column's rules make of a move: "again" once GitHub has been asked and the task has to be judged
 * afresh, null when they or a person's override let it through, or the refusal.
 */
async function meetRules(
  db: ScopedDb,
  projectId: string,
  task: Pick<ITask, "_id" | "taskNumber" | "linkedPRs" | "status">,
  board: RuleBoard | null,
  column: string,
  verdict: HoldVerdict["rules"],
  answer: RuleAnswer,
  actorId: string,
  key: string
): Promise<"again" | RuleRefusal | null> {
  if (answer.override) return null;
  const { missing, toAsk, unconfirmed } = verdict;
  // Without rereads what is stored decides, and an approval that is only stored never does
  if (toAsk && (answer.reread !== "none" || unconfirmed)) {
    answer.askedIn ??= task.status;
    await rereadOne(db, projectId, task, toAsk, answer);
    return "again";
  }
  if (missing.length === 0) return null;
  if (unconfirmed) {
    if (answer.tooOften) answer.unread = answer.tooOften;
  } else if (!answer.askedAll && needsPullRequest(missing)) {
    answer.askedAll = true;
    answer.askedIn ??= task.status;
    await rereadForRules(db, projectId, task, answer);
    return "again";
  }
  const { repeated, waits } = answer;
  const unread = whyUnread(missing, task.linkedPRs, answer);
  await recordRuleRefusal(db, { projectId, taskId: String(task._id), actorId, missing, column, unread, repeated, waits });
  return ruleRefusal(board, column, missing, `${key} was not moved to`, unread);
}

/** Only a person's move is judged again from wherever somebody has put the task while GitHub was asked */
const movedWhileAsking = (task: { status: string }, { askedIn }: RuleAnswer, actor: HoldActor): boolean =>
  actor.kind !== "person" && askedIn !== undefined && task.status !== askedIn;

export interface StatusChangeOptions {
  rules?: RuleOptions;
  /** The caller may move this task only as its assignee, so the write lands only while they are (BP-1246) */
  whileAssignedTo?: string | null;
  /** A person's "take it from that worker anyway", after being shown the 409. Never a machine's. */
  force?: boolean;
  /**
   * The verified worker id of the caller, when the caller is a worker.
   *
   * The hold exists to stop a task being taken away from the machine running it — which is not
   * something that machine can do to itself. Without this the refusal fired on the holder's own
   * report, so every worker success path answered 409, the outbox retried it forever, and the task
   * sat in the active column until the two-hour lease expired with its work already merged (BP-335).
   */
  workerId?: string;
  /**
   * The attempt the claim spent is given back in the same write, for a run stopped by settings
   * rather than by the task (BP-1117). Honoured only for the worker holding a run on the task, so a
   * report replayed when no run holds it gives nothing back.
   */
  refundAttempt?: boolean;
  /**
   * The run stopped to ask a person. Gives its attempt back for the first FREE_QUESTIONS of a task,
   * for the worker holding the run only, like refundAttempt (BP-1266).
   */
  endedWithQuestion?: boolean;
  /**
   * The column the caller believes the task is in. A task that has left it since is refused with
   * 412 rather than moved: a worker reporting a merge it queued hours ago must not undo where a
   * person has put the task in the meantime (BP-1128).
   */
  from?: string;
  /**
   * The run the caller believes was the task's last. A task claimed again since, by any machine, is
   * refused with 412: a merge queued by an earlier run says nothing about what the later one did.
   */
  fromRun?: string;
  /** Who is moving it, as an agent session's hold sees them. Left out, every hold refuses the move. */
  holdActor?: HoldActor;
}

export async function changeStatus(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  status: string,
  actorId: string,
  options: StatusChangeOptions | boolean = {}
): Promise<TaskServiceResult> {
  // The boolean form is the old signature; kept so a caller passing `true` still means force
  const asked: StatusChangeOptions = typeof options === "boolean" ? { force: options } : options;
  const answer = ruleAnswer(asked.rules ?? {}, asked.holdActor ?? UNATTENDED, actorId, asked.workerId);
  const result = await settled(asked.holdActor ?? UNATTENDED, async (echoed) =>
    echoed.includes("status") ? null : writeStatus(db, projectId, taskId, status, actorId, asked, answer)
  );
  if (!result.ok && answer.stored) await raiseBoardVersion(db, projectId);
  return result;
}

async function writeStatus(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  status: string,
  actorId: string,
  options: StatusChangeOptions,
  answer: RuleAnswer
): Promise<TaskServiceResult | LostRace> {
  const { force = false, workerId: callerWorkerId, refundAttempt = false, endedWithQuestion = false, from, fromRun, holdActor = UNATTENDED, whileAssignedTo = null } = options;
  await connectDB();

  const projectColumns = await db.Project.findById(projectId, `key ${RULE_PATHS}`).lean();
  const columnIds = getColumnIds(projectColumns);
  if (!columnIds.includes(status)) {
    return {
      ok: false,
      error: `Invalid status. Must be one of: ${columnIds.join(", ")}`,
      status: 400,
    };
  }

  const oldTask = await db.Task.findOne({ _id: taskId, project: projectId }, WITH_HOLD).lean();
  if (!oldTask) {
    return { ok: false, error: "Task not found", status: 404 };
  }

  if (from !== undefined && oldTask.status !== from) {
    return { ok: false, error: `The task is no longer in ${from}: it is in ${oldTask.status}`, status: 412 };
  }
  if (fromRun !== undefined && oldTask.execution?.lastRunId !== fromRun) {
    return { ok: false, error: "The task has been run again since", status: 412 };
  }

  // Leaving the column is what releases the run, so that is what has to be refused. Staying put
  // — a reorder, or resending the status already held — never touches the worker.
  //
  // Decided once and used for BOTH the refusal and the write. They used to disagree: the guard was
  // conditional on the status changing while the pipeline below unconditionally unset the run
  // fields, so resending the status a task already held skipped the 409 and still detached the
  // worker — no force needed, so the machine-credential refusal never fired either (BP-320).
  // updateTask has had the conditional shape all along; this is the same rule, finally matching.
  const leavesColumn = oldTask.status !== status;
  const conflict = runHolding(oldTask);
  // The holder is exempt: reporting the outcome of your own run is the run ending, not somebody
  // taking the task off you. Everyone else — another worker, the PM agent, a person without
  // force — is still refused (BP-335).
  const byItsHolder = !!conflict && !!callerWorkerId && conflict.workerId === callerWorkerId;

  const ruledTask = await withApprovals(db, projectId, projectColumns, status, oldTask);
  const hold = judgeHold({ ...ruledTask, confirmed: answer.confirmed, asked: answer.asked, doubted: answer.doubted }, { status }, holdActor, projectColumns);
  const key = taskKeyOf(projectColumns?.key, oldTask.taskNumber);

  if (!force && (leavesColumn || hold.takes) && conflict && !byItsHolder) {
    return refuseHeldRun(db, conflict, key);
  }
  if (hold.conflict) return refuseHold(db, hold.conflict, key, holdActor, "moved");
  const back = hold.guarded ? takenBackFrom(oldTask, holdActor) : null;
  if (back) return refuseTakenBack(db, taskId, back, holdActor, key, "moved");
  if (movedWhileAsking(oldTask, answer, holdActor)) {
    return lostTo(db, projectId, taskId, hold, { holdActor, whileAssignedTo }, key, { status }, "moved", answer.askedIn!);
  }

  // The run ends with the first delivery of a report, so one from a worker with no run may be the second
  if (callerWorkerId && !byItsHolder) answer.repeated = true;
  // A worker has nobody to tell: refused, it would hold a run that is over until its lease ends and the
  // task would be run again. So the task waits for a person, where one looks, and says why
  const review = callerWorkerId ? escalationColumnId(getProjectColumns(projectColumns)) : undefined;
  answer.waits = !!review;
  const ruled = await meetRules(db, projectId, oldTask, projectColumns, status, hold.rules, answer, actorId, key);
  if (ruled === "again") return writeStatus(db, projectId, taskId, status, actorId, options, answer);
  if (ruled) {
    if (!review) return ruled;
    return writeStatus(db, projectId, taskId, review, actorId, options, answer);
  }

  const assignment = await stillAssignable(db, projectId, hold.assignment);
  const holdSet = { ...(hold.takes ? { hold: { $literal: hold.takes } } : {}), ...assignment };
  const refund = !byItsHolder ? {} : refundAttempt ? ATTEMPT_REFUND : endedWithQuestion ? QUESTION_REFUND : {};

  const task = await Task.findOneAndUpdate(
    // Guarded on the status just read: two overlapping requests reading the same oldTask (a
    // double-click, the board and the detail view, two workers) can then not both land. The loser's
    // precondition stops matching the instant the winner's write commits, so only one of them ever
    // reaches announceStatusChange below and mints a recurring task's next occurrence (BP-489). A
    // status resent is pinned too, or it would put back a task somebody has moved since.
    {
      _id: taskId,
      organisation: db.organisation,
      project: projectId,
      ...hold.filter,
      status: oldTask.status,
      ...(whileAssignedTo ? { assignee: whileAssignedTo } : {}),
      ...(hold.takes ? NO_RUN : {}),
    },
    leavesColumn
      ? [
          { $set: { status, ...CLEAR_WORKER_ASSIGNEE, ...refund, ...holdSet } },
          { $unset: hold.ends ? [...RUN_FIELDS, "hold"] : RUN_FIELDS },
        ]
      : [{ $set: { status, ...holdSet } }],
    { returnDocument: "after", updatePipeline: true }
  // The board reconciles the row it moved from this answer (BP-558), so anything this leaves as a
  // bare id overwrites the populated value the list had put there — `agent` and `relations[].task`
  // among them. The same set as everywhere else is the only shape a caller can merge safely.
  ).populate(populateWithin(taskPopulateFields, db.organisation) as typeof taskPopulateFields);

  if (!task) {
    return lostTo(db, projectId, taskId, hold, { holdActor, whileAssignedTo }, key, { status }, "moved", oldTask.status, leavesColumn ? [] : ["status"]);
  }

  if (hold.takes) await logTake(db, projectId, taskId, actorId, oldTask.hold, hold.takes);
  if (oldTask.status !== status) {
    await logActivity(db, projectId, taskId, actorId, "status_changed", "status", oldTask.status, status);
    if (hold.rules.missing.length > 0 && answer.override) {
      await recordRuleOverride(db, { projectId, taskId, actorId, missing: hold.rules.missing, reason: answer.override.reason });
    }
    if (assignment) await logAssigneeMove(db, projectId, taskId, actorId, oldTask.assignee, assignment.assignee);
    await announceStatusChange(db, {
      projectId,
      taskId,
      oldTask,
      task,
      actorId,
      project: projectColumns,
    });
  }

  return { ok: true, data: task as ITask, ...(await startAnswer(db, hold, key)) };
}

/** A person the board no longer lets hold work gets none back */
export async function stillAssignable<A extends HoldVerdict["assignment"]>(db: ScopedDb, projectId: string, assignment: A): Promise<A> {
  if (!assignment?.assignee || (await canBeAssigned(db, String(assignment.assignee), projectId))) return assignment;
  return { assignee: null, assignedBy: null, pmAssignedFor: null } as A;
}

/** Somebody else changed the task between the read and the write: `current` is what they left */
interface LostRace {
  ok: null;
  current: ITask;
  /**
   * Which of status, assignee and agent the request sent back as it had read them, so a second try does
   * not undo a take or a hand-over. Other fields sent back unchanged are written over a newer value
   */
  echoed: string[];
  /** The write rested on a column's rules, so "ok" for a task that did not move would pass a refusal off as success */
  ruled: boolean;
  /** And the task is still in the column it was read in: what changed is what the rules asked about */
  sameColumn: boolean;
}

/**
 * The one place a write that lost such a race is settled, for both writers of a status. A person is
 * never blocked and never loses work silently: the write is decided again on what is there now, and
 * if that loses too, everything that does not depend on the column is written and the task is
 * answered as it is. Anybody else is answered with what the winner left; what an agent has to be
 * told was refused in `lostTo`. A writer answers null when nothing is left to write.
 *
 * A move into a column with rules is the exception for both: it is judged again when what the rules
 * asked about has changed, and a second loss is a refusal, never the task as it is.
 */
async function settled(
  actor: HoldActor,
  write: (left: string[]) => Promise<TaskServiceResult | LostRace | null>
): Promise<TaskServiceResult> {
  const first = (await write([]))!;
  if (first.ok !== null) return first;
  if (actor.kind !== "person" && !(first.ruled && first.sameColumn)) return { ok: true, data: first.current };
  const second = await write(first.echoed);
  if (!second) return { ok: true, data: first.current };
  if (second.ok !== null) return second;
  if (second.ruled) return { ok: false, error: CHANGED_MEANWHILE, status: 409 };
  if (actor.kind !== "person") return { ok: true, data: second.current };
  const rest = await write([...first.echoed, "status"]);
  if (!rest) return { ok: true, data: second.current };
  return rest.ok === null ? { ok: false, error: CHANGED_MEANWHILE, status: 409 } : rest;
}

/** What a write that matched nothing lost to */
async function lostTo(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  verdict: HoldVerdict,
  { holdActor: actor, whileAssignedTo }: { holdActor: HoldActor; whileAssignedTo: string | null },
  key: string,
  write: { status?: string },
  undone: string,
  before: string,
  echoed: string[] = []
): Promise<TaskServiceResult | LostRace> {
  const current = await db.Task.findOne({ _id: taskId, project: projectId }).populate(taskPopulateFields);
  // Before any second try: what the caller's role allowed on their own task is not allowed on this one
  if (current && whileAssignedTo && refId(current.assignee) !== whileAssignedTo) return { ok: false, error: HANDED_ON, status: 403 };
  const taken = await takenMeanwhile(db, projectId, taskId, verdict, actor, key, write, undone, before);
  if (taken) return taken;
  if (!current) return { ok: false, error: "Task not found", status: 404 };
  if (write.status === undefined && actor.kind !== "person") return { ok: false, error: CHANGED_MEANWHILE, status: 409 };
  return { ok: null, current: current as ITask, echoed, ruled: verdict.rules.ruled, sameColumn: current.status === before };
}

/**
 * Refused when a session took the task since it was read, and for an agent also when anybody else
 * changed it. An agent told "ok" would work on a task it does not have.
 */
async function takenMeanwhile(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  verdict: HoldVerdict,
  actor: HoldActor,
  key: string,
  write: { status?: string },
  undone: string,
  before: string
): Promise<Extract<TaskServiceResult, { ok: false }> | null> {
  if (actor.kind === "person") return null;
  const now = await db.Task.findOne({ _id: taskId, project: projectId }, WITH_HOLD).lean();
  if (!now) return null;
  const run = verdict.takes ? runHolding(now) : null;
  if (run) return refuseHeldRun(db, run, key);
  // Another agent on the same connection, where no session id tells the two apart
  const live = liveHold(now);
  const indistinct = verdict.takes && !verdict.takes.sessionHash ? live : null;
  const hold = heldAgainst(now, actor) ?? indistinct;
  if (hold) return refuseHold(db, hold, key, actor, undone);
  const back = verdict.guarded ? takenBackFrom(now, actor) : null;
  if (back) return refuseTakenBack(db, taskId, back, actor, key, undone);
  if (actor.kind !== "connection" || !actor.overMcp) return null;
  if (verdict.rules.ruled && now.status === before) return null;
  const asAsked = write.status === undefined || now.status === write.status;
  if (asAsked && (!verdict.takes || live)) return null;
  const column = getProjectColumns(await db.Project.findById(projectId, "columns").lean()).find((c) => c.id === now.status);
  return {
    ok: false,
    error: `${key} was changed by somebody else at the same moment and is in ${column?.label ?? now.status} now, so it was not ${undone} and you do not have it. Read it again before you go on.`,
    status: 409,
  };
}

export async function logTake(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  actorId: string,
  before: ITask["hold"],
  taken: NonNullable<ITask["hold"]>,
  resumes = false
): Promise<void> {
  const resumed = resumes || (!!taken.sessionHash && before?.sessionHash === taken.sessionHash);
  const holder = before && !resumed ? await usernameOf(db, before.user) : "";
  const action = !before ? "hold_taken" : resumed ? "hold_resumed" : "hold_taken_over";
  await logActivity(db, projectId, taskId, actorId, action, "hold", holder, "");
}

export async function usernameOf(db: ScopedDb, ref: unknown): Promise<string> {
  const id = refId(ref);
  if (!id) return "";
  return (await db.User.findById(id, "username").lean<{ username?: string } | null>())?.username ?? "";
}

export async function logAssigneeMove(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  actorId: string,
  before: unknown,
  after: unknown
): Promise<void> {
  if (refId(before) === refId(after)) return;
  const [from, to] = await Promise.all([usernameOf(db, before), usernameOf(db, after)]);
  await logActivity(db, projectId, taskId, actorId, "updated", "assignee", from, to);
}

interface StatusChangeAnnouncement {
  projectId: string;
  taskId: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  oldTask: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  task: any;
  actorId: string;
  // The project document, not its columns array: roleOf reads `.columns` itself
  project: Parameters<typeof roleOf>[0];
  /** False where the move has a personal notification of its own */
  tellFollowers?: boolean;
  // The move is what came of a person stopping the run, so it says that instead of naming a column
  runStopped?: boolean;
  /** A move that waits for a person and nobody else, so the PM is not asked to review it */
  forAPerson?: boolean;
}

function capitalise(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

/**
 * Everything a status change sets off, in one place because it has two callers. The right-click
 * menu and the list dropdown PATCH /status and go through changeStatus; the board's drag-and-drop
 * and the edit form PUT the task and go through updateTask. Only the PM trigger was ever copied
 * to the second one, so the same act had two different outcomes with nothing to tell them apart:
 * closing a recurring task from the detail view silently stopped it recurring, and no webhook,
 * no Slack or Discord message and no in-app notification fired for a move made there.
 *
 * Activity logging stays with each caller. changeStatus writes one entry deliberately, and
 * updateTask already writes one through its own field tracking, so logging here would double it.
 */
export async function announceStatusChange(db: ScopedDb, a: StatusChangeAnnouncement): Promise<void> {
  const status = String(a.task.status);
  const [project, actor] = await Promise.all([
    db.Project.findById(a.projectId, "key name").lean(),
    displayNameOf(db, a.actorId),
  ]);
  const taskKey = taskKeyOf(project?.key, a.task.taskNumber);
  const eventPayload = {
    project: { key: project?.key ?? "", name: project?.name ?? "" },
    task: { taskKey, title: a.task.title, status },
    data: { oldStatus: a.oldTask.status, newStatus: status, ...(a.runStopped ? { runStoppedBy: actor } : {}) },
  };
  dispatchWebhooks(db, a.projectId, "status_changed", eventPayload);
  dispatchNotifications(db, a.projectId, "status_changed", eventPayload);
  // The column's own label, not its id: since CP-128 a project names its columns, and
  // "BP-142 → in_review" is the seeded id showing through on a board that may call it anything.
  const columns = getProjectColumns(a.project);
  const from = columns.find((c) => c.id === String(a.oldTask.status));
  const to = columns.find((c) => c.id === status);
  const toLabel = to?.label ?? status;
  if (a.tellFollowers !== false) createNotifications(db, {
    type: "status_changed",
    taskId: a.taskId,
    projectId: a.projectId,
    actorId: a.actorId,
    title: a.runStopped ? `${taskKey}: ${actor} stopped the run` : `${taskKey} moved to ${toLabel}`,
    digestTitle: a.runStopped ? `${actor} stopped the run` : `moved to ${toLabel}`,
    body: a.task.title,
    recipientIds: collectRecipients(a.task),
    email: {
      kicker: a.runStopped ? "Run stopped" : "Status changed",
      taskKey,
      taskTitle: a.task.title,
      taskPills: [
        { label: from?.label ?? String(a.oldTask.status), tone: pillToneForRole(from?.role) },
        "arrow",
        { label: toLabel, tone: pillToneForRole(to?.role) },
      ],
      taskMeta: [project?.name, `${a.runStopped ? "stopped" : "moved"} by ${actor}`].filter(Boolean).join(" · "),
      projectRef: project?.key,
      taskNumber: a.task.taskNumber,
      assigneeId: assigneeIdOf(a.task),
    },
  });

  // The move that CLOSES the task, not any move that lands in a done column: a board may define
  // two of them, and a hop between the two closes nothing — it used to mint an occurrence each way
  const closes =
    roleOf(a.project, status) === "done" && roleOf(a.project, a.oldTask.status) !== "done";
  if (closes && a.oldTask.recurrence && !a.oldTask.archivedAt) {
    createNextRecurrence(db, a.oldTask, a.projectId, a.actorId).catch((err) =>
      console.error("Failed to create recurring task:", err)
    );
  }

  if (!a.forAPerson) onTaskStatusChanged(db, {
    projectId: a.projectId,
    taskId: a.taskId,
    oldStatus: a.oldTask.status,
    newStatus: status,
    actorId: a.actorId,
  }).catch((err) => console.error("PM status trigger failed:", err));
}

export const HANDED_ON = "This task is no longer assigned to you, so it was not changed.";

export async function updateTask(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  body: Body,
  actorId: string,
  force = false,
  // Only the PM's own tools pass this, and only ever with the user driving that turn. Deliberately
  // a parameter rather than a field on `body`: `body` is what an HTTP caller sends, and a field on
  // it would let anyone who can PUT a task nominate whose machine may run it (BP-419).
  onWhoseInstruction: string | null = null,
  { whileAssignedTo = null, holdActor = UNATTENDED, rules = {} }: { whileAssignedTo?: string | null; holdActor?: HoldActor; rules?: RuleOptions } = {}
): Promise<TaskServiceResult> {
  const answer = ruleAnswer(rules, holdActor, actorId);
  const result = await settled(holdActor, async (left) => {
    // A position belongs to a column, so it goes with the move
    const dropped = left.includes("status") ? [...left, "order"] : left;
    const fields = Object.fromEntries(Object.entries(body).filter(([name]) => !dropped.includes(name)));
    if (left.length > 0 && Object.keys(fields).length === 0) return null;
    return writeTask(db, projectId, taskId, fields, actorId, force, onWhoseInstruction, { whileAssignedTo, holdActor }, answer);
  });
  if (!result.ok && answer.stored) await raiseBoardVersion(db, projectId);
  return result;
}

const valueAt = (task: object, path: string): unknown =>
  path.split(".").reduce<unknown>((value, key) => (value as Record<string, unknown> | null | undefined)?.[key], task);

const storedAs = (task: object, path: string): string => JSON.stringify(valueAt(task, path) ?? null);

const whenOf = (at: unknown) => (at ? new Date(at as string).getTime() : null);
/** What tells one value of a field from another, where the sent and the stored one are not written alike */
const COMPARED: Record<string, (value: unknown) => unknown> = {
  assignee: refId,
  dueDate: whenOf,
  checklist: (items) => ((items ?? []) as ChecklistInput[]).map((item) => [item.text, asStored([item])[0].done]),
  recurrence: (value) => {
    const rhythm = value as Partial<NormalisedRecurrence> | null | undefined;
    return rhythm ? [rhythm.frequency, rhythm.interval, whenOf(rhythm.endDate)] : null;
  },
};

/** Whether a request sends a field back as it is stored, rather than changes it */
function sendsBack(path: string, sent: unknown, task: object, fields: ICustomField[]): boolean {
  const stored = valueAt(task, path);
  if (path === "customFieldValues") return customFieldActivityChanges(stored as ITask["customFieldValues"], sent as ITask["customFieldValues"], fields).length === 0;
  const compared = COMPARED[path] ?? ((value: unknown) => value ?? null);
  return JSON.stringify(compared(sent)) === JSON.stringify(compared(stored));
}

async function writeTask(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  body: Body,
  actorId: string,
  force: boolean,
  onWhoseInstruction: string | null,
  { whileAssignedTo, holdActor }: { whileAssignedTo: string | null; holdActor: HoldActor },
  answer: RuleAnswer
): Promise<TaskServiceResult | LostRace> {
  await connectDB();

  // Whitelist allowed fields to prevent overwriting protected fields
  const allowed = [
    "title", "description", "priority", "category",
    "status", "assignee", "dueDate", "checklist", "order", "sprint", "agent", "customFieldValues", "recurrence",
  ];
  const updates: Record<string, unknown> = {};
  for (const field of allowed) {
    if (body[field] !== undefined) {
      updates[field] = body[field];
    }
  }
  // `title` and `checklist[].text` are both `required` on the schema, so a blank one is refused not
  // here but by Mongoose's updateValidators — and a ValidationError nobody catches leaves the route
  // as a 500. The task screen saves on every keystroke, so clearing either field to retype it is
  // the ordinary way in, not an exotic one.
  //
  // Neighbours, not the same shape: the `sprint` and `agent` lines below *normalise* a cleared
  // picker's "" into null, because null is a value those fields can hold. Blank is not a value
  // these two can hold, so they refuse instead.
  if (updates.title !== undefined) {
    const title = titleOrRefusal(updates.title);
    if (typeof title !== "string") return title;
    updates.title = title;
  }

  if (updates.checklist !== undefined) {
    const checklist = checklistOrRefusal(updates.checklist);
    if (!Array.isArray(checklist)) return checklist;
    updates.checklist = checklist;
  }

  // The rest of the same family, and the same reason: `priority`, `dueDate` and `recurrence` are
  // all on the whitelist above and all judged by the schema, so a wrong one escaped as a 500 here
  // exactly as it did on create.
  if (updates.recurrence !== undefined) {
    const recurrence = normaliseRecurrence(updates.recurrence);
    if (!recurrence.ok) return { ok: false, error: recurrence.error, status: 400 };
    updates.recurrence = recurrence.value;
  }

  const schemaRefusal = schemaValuesOrRefusal(updates);
  if (schemaRefusal) return schemaRefusal;

  // "" is what a cleared <select> sends, and it is not a value this field can hold: `sprint` is an
  // ObjectId, so an empty string casts to a CastError and surfaces as a 500. Normalise first, then
  // there is exactly one way to say "no sprint" and one check for everything else.
  if (updates.sprint === "") updates.sprint = null;
  if (updates.sprint !== undefined && updates.sprint !== null) {
    if (!(await sprintBelongsToProject(db, projectId, updates.sprint))) {
      return { ok: false, error: "Sprint not found in this project", status: 400 };
    }
  }

  // "" is what a cleared picker sends, and an ObjectId ref cannot hold it. Normalised here, before
  // anything reads the field, so there is one way to say "no agent" — the check itself has to wait
  // until the assignee this update leaves behind is known.
  if (updates.agent === "") updates.agent = null;

  // Both refusals below are sliced: they reach a model as a tool result, same as noAccessToAssign.
  let categoryRules: RuleBoard | null = null;
  if (updates.category !== undefined || updates.status !== undefined) {
    const proj = await db.Project.findById(projectId, "categories columns columnRules").lean();
    categoryRules = proj;
    if (updates.category !== undefined) {
      const names = (proj?.categories || []).map((c) => c.name);
      if (names.length > 0 && !names.includes(String(updates.category))) {
        return {
          ok: false,
          error: `Invalid category "${String(updates.category).slice(0, 64)}"; project categories: ${names.join(", ")}`,
          status: 400,
        };
      }
    }
    if (updates.status !== undefined) {
      const columnIds = getColumnIds(proj);
      if (!columnIds.includes(String(updates.status))) {
        return {
          ok: false,
          error: `Invalid status "${String(updates.status).slice(0, 64)}"; project columns: ${columnIds.join(", ")}`,
          status: 400,
        };
      }
    }
  }

  // Support acceptanceCriteria string input (from AI/MCP) — convert to checklist
  if (body.acceptanceCriteria !== undefined && updates.checklist === undefined) {
    const acText = Array.isArray(body.acceptanceCriteria)
      ? body.acceptanceCriteria.join("\n")
      : body.acceptanceCriteria;
    const parsed = checklistOrRefusal(parseChecklistString(acText));
    if (!Array.isArray(parsed)) return parsed;
    updates.checklist = parsed;
  }

  // Kept in scope past validation: the same definitions name the fields in the history entries
  let fieldDefs: ICustomField[] = [];
  if (updates.customFieldValues !== undefined) {
    const raw = updates.customFieldValues;
    const project = await db.Project.findById(projectId, "customFields").lean();
    fieldDefs = project?.customFields || [];
    if (typeof raw !== "object" || Array.isArray(raw) || raw === null) {
      updates.customFieldValues = {};
    } else {
      const sanitized = sanitizeCustomFieldValues(raw as Record<string, unknown>, fieldDefs);
      const result = validateCustomFieldValues(sanitized, fieldDefs);
      if (!result.valid) {
        return { ok: false, error: result.error ?? "Invalid custom field values", status: 400 };
      }
      updates.customFieldValues = sanitized;
    }
  }

  const changes = body.customFieldChanges;
  if (changes !== undefined) {
    if (!isFieldChanges(changes)) {
      return { ok: false, error: "customFieldChanges must map a field id to { from, to }", status: 400 };
    }
    if (updates.customFieldValues !== undefined) {
      return { ok: false, error: "Send customFieldChanges or customFieldValues, not both", status: 400 };
    }
  }

  const oldTask = await db.Task.findOne({ _id: taskId, project: projectId }, WITH_HOLD)
    .populate("assignee", "username fullName")
    .lean();
  if (!oldTask) {
    return { ok: false, error: "Task not found", status: 404 };
  }

  if (changes !== undefined) {
    const project = await db.Project.findById(projectId, "customFields").lean();
    fieldDefs = project?.customFields || [];
    const known = sanitizeCustomFieldValues(changes, fieldDefs) as FieldChanges;
    const values = applyFieldChanges(known, sanitizeCustomFieldValues(asValueRecord(oldTask.customFieldValues), fieldDefs));
    const result = validateCustomFieldValues(values, fieldDefs);
    if (!result.valid) {
      return { ok: false, error: result.error ?? "Invalid custom field values", status: 400 };
    }
    for (const id of Object.keys(known)) updates[`customFieldValues.${id}`] = values[id];
  }

  // Written back, it would undo what somebody changed while GitHub was asked
  for (const [path, was] of Object.entries(answer.sentBack ?? {})) {
    if (storedAs(oldTask, path) !== was) delete updates[path];
  }

  if (updates.category !== undefined && holdActor.kind !== "person") {
    const left = leavesRules(categoryRules, oldTask.category, String(updates.category));
    if (left) return { ok: false, error: left, status: 403 };
  }

  // Which day a monthly series falls on, once a short month has clamped it (BP-486). Two rules, and
  // they are about intent rather than about fields:
  //
  //  - Writing `dueDate` IS the person choosing a day, so the anchor is cleared and the next mint
  //    takes it from the date they picked. That is what lets somebody retarget a series by editing
  //    its due date, which is why the anchor cannot simply live at the series' root.
  //  - Writing the rhythm alone is not. Both editors send the whole recurrence back with no anchor
  //    in it, so without carrying the stored one across, changing "every month" to "every 2 months"
  //    would quietly cost a person the 31st they had chosen.
  if (updates.recurrence !== undefined && updates.dueDate === undefined) {
    const incoming = updates.recurrence as NormalisedRecurrence | null;
    const kept = keptAnchor(oldTask.recurrence, incoming);
    if (incoming && kept !== null) incoming.anchorDay = kept;
  } else if (updates.dueDate !== undefined && updates.recurrence === undefined && oldTask.recurrence) {
    // The dotted path, not a whole subdocument: `recurrence` is required-fielded, so replacing it
    // wholesale here would need frequency and interval restated to survive validation.
    updates["recurrence.anchorDay"] = null;
  }

  // "" is what a cleared picker sends, and an ObjectId ref cannot hold it — it reached the cast and
  // left the route a 500. Normalised first, as `sprint` and `agent` above are, so unassigning has
  // one shape and the resolution below is only ever asked about a name somebody meant.
  if (updates.assignee === "") updates.assignee = null;

  // A name nobody holds is refused, never resolved to null: that wrote `assignee: null` over
  // whoever held the task and answered 200, so `update_task(assignee: "rafa")` unassigned them and
  // said nothing (BP-511).
  let incoming: ResolvedAssignee["user"] | null = null;
  if (updates.assignee !== undefined && updates.assignee !== null) {
    const resolved = await resolveAssignee(db, updates.assignee);
    if (!("user" in resolved)) return resolved;
    updates.assignee = resolved.user._id;
    incoming = resolved.user;
  }

  // Stamped only when the assignee actually moves, and after it has been resolved to an id so the
  // comparison is between two of the same thing. The same call `agent` makes further down,
  // for the same client: a REST or MCP consumer that GETs a task, edits one field and PUTs the
  // whole object back would otherwise re-stamp itself as the assigner — which silently takes the
  // task out of what any machine may claim, with no error, no activity row, and a card that looks
  // exactly as it did.
  const before = oldTask.assignee as { _id?: unknown } | null | undefined;
  const storedAssignee = String((before && before._id) ?? before ?? "");

  // Only a MOVE is judged, never an echo of what is already stored. A REST or MCP client that GETs
  // a task, edits one field and PUTs the whole object back sends the assignee too — so judging
  // every incoming value would make a task assigned before that person lost access refuse every
  // unrelated edit anyone made to it afterwards. Unassigning is never refused: taking work away
  // from somebody who cannot reach the board is the repair, not the mistake.
  if (
    incoming &&
    String(incoming._id) !== storedAssignee &&
    !(await canBeAssigned(db, String(incoming._id), projectId))
  ) {
    return assigneeRefusal(db, incoming, projectId);
  }
  // Only an echo gets here. Written back, it would undo an unassignment made since `oldTask` was read
  if (incoming?.deactivatedAt) delete updates.assignee;
  if (updates.assignee !== undefined) {
    const moved = storedAssignee !== String(updates.assignee ?? "");
    // Or when nothing is recorded yet, which is every task stored before BP-358. Without that
    // clause the documented repair — assign it again — is a no-op for the common legacy shape
    // (already assigned to you, no assigner), and the Agent row's "assign it again to record that"
    // becomes a lie.
    //
    // Narrowed to the actor putting the task in their OWN hands, because the repair is a person
    // taking on a task and there is nobody else it could be. Any other writer echoing the assignee
    // it just read — the PM agent, MCP under a second account, a REST client PUTting the whole
    // object — would otherwise stamp itself as the assigner of work it had nothing to do with,
    // which reads as a definite "somebody else handed you this" where the truth is "nobody knows",
    // and leaves the owner's own re-selection unable to change anything.
    const takesItOn = !oldTask.assignedBy && String(actorId) === String(updates.assignee ?? "");
    if (moved || takesItOn) {
      updates.assignedBy = actorId;
      // Written every time `assignedBy` is, so it can never outlive the hand-over it describes: a
      // person reassigning a task the PM once handed over clears it back to null.
      updates.pmAssignedFor = onWhoseInstruction;
    }
  }

  // The edit form PUTs the whole task, status included, so leaving the active column is
  // as much a release as changeStatus is. Keyed on the value actually changing, not on
  // the field being present: dragging a card within its own column resends the status it
  // already had, and unsetting the run there would detach a worker mid-execution.
  const leavesColumn =
    updates.status !== undefined && String(updates.status) !== String(oldTask.status);

  // Same rule as changeStatus: the edit form and the board both reach this path, and a status
  // that genuinely moves is what takes the task off the worker
  if (!force && leavesColumn) {
    const conflict = runHolding(oldTask);
    if (conflict) {
      const keyed = await db.Project.findById(projectId, "key").lean();
      const key = taskKeyOf(keyed?.key, oldTask.taskNumber);
      return refuseHeldRun(db, conflict, key);
    }
  }

  // Only a change is guarded, never an echo: a client that PUTs the whole task back changes nothing
  const reassigns = updates.assignee !== undefined && refId(updates.assignee) !== storedAssignee;
  // The assigner is stamped on an echo too when nobody was recorded, and it belongs to an assignee
  const handsOver = reassigns || updates.assignedBy !== undefined;
  const renamesAgent = updates.agent !== undefined && refId(updates.agent) !== refId(oldTask.agent);
  // Over MCP a column resent is an agent starting the task, as it is in changeStatus
  const resent = updates.status !== undefined && holdActor.kind === "connection" && holdActor.overMcp;
  // An agent naming an assignee means it, unchanged or not
  const named = updates.assignee !== undefined && !handsOver && !!oldTask.hold;
  const touchesHold = handsOver || renamesAgent || leavesColumn || resent || named;
  const keyAndColumns = touchesHold ? await db.Project.findById(projectId, `key ${RULE_PATHS}`).lean() : null;
  const taskKey = taskKeyOf(keyAndColumns?.key, oldTask.taskNumber);
  const write = {
    ...(leavesColumn || resent ? { status: String(updates.status) } : {}),
    ...(handsOver ? { assignee: refId(updates.assignee) } : {}),
    ...(renamesAgent ? { agent: refId(updates.agent) } : {}),
    ...(named ? { named: refId(updates.assignee) } : {}),
    ...(updates.category !== undefined ? { category: String(updates.category) } : {}),
    ...(updates.checklist !== undefined ? { checklist: asStored(updates.checklist as ChecklistInput[]) } : {}),
  };
  const ruledTask = leavesColumn ? await withApprovals(db, projectId, keyAndColumns, String(updates.status), oldTask) : oldTask;
  const hold = judgeHold({ ...ruledTask, confirmed: answer.confirmed, asked: answer.asked, doubted: answer.doubted }, write, holdActor, keyAndColumns);
  const undone = leavesColumn || !(handsOver || renamesAgent) ? "moved" : "reassigned";
  if (hold.conflict) return refuseHold(db, hold.conflict, taskKey, holdActor, undone);
  const back = hold.guarded ? takenBackFrom(oldTask, holdActor) : null;
  if (back) return refuseTakenBack(db, taskId, back, holdActor, taskKey, undone);
  if (movedWhileAsking(oldTask, answer, holdActor)) {
    return lostTo(db, projectId, taskId, hold, { holdActor, whileAssignedTo }, taskKey, { status: String(updates.status) }, undone, answer.askedIn!);
  }
  const ruled = await meetRules(db, projectId, oldTask, keyAndColumns, String(updates.status), hold.rules, answer, actorId, taskKey);
  if (ruled === "again") {
    // A position belongs to the column it is sent with, so it is never an echo of the old one
    answer.sentBack ??= Object.fromEntries(
      Object.keys(updates).filter((path) => path !== "order" && sendsBack(path, updates[path], oldTask, fieldDefs)).map((path) => [path, storedAs(oldTask, path)])
    );
    return writeTask(db, projectId, taskId, body, actorId, force, onWhoseInstruction, { whileAssignedTo, holdActor }, answer);
  }
  if (ruled) return ruled;
  const assignment = handsOver ? null : await stillAssignable(db, projectId, hold.assignment);

  // A pure reorder is not an edit. Without this every card dragged inside a column
  // reads as "updated just now", which is the same lie the list's reorder endpoint
  // already refuses to tell.
  const onlyOrder = updates.order !== undefined && Object.keys(updates).length === 1;

  // Same rule as changeStatus, decided in JS rather than with a pipeline because this update needs
  // runValidators, which a pipeline update does not run. An explicit assignee in the edit still
  // wins — it is spread last.
  // The same two conditions as CLEAR_WORKER_ASSIGNEE, in JS because this update needs
  // runValidators and a pipeline does not run them. workerId is the wrong one: it outlives the run
  // as history, so keying on it cleared the assignee of any task a worker had ever touched — and
  // this is the path a dragged card takes, so "assign it, then drag it" undid the assignment.
  const heldByRun = !!oldTask.execution?.runId;
  const claimAssigned = oldTask.execution?.assignedByRun !== false;
  const releasesWorker = leavesColumn && heldByRun && claimAssigned;
  const setFields: Record<string, unknown> = {
    ...(releasesWorker ? { assignee: null, assignedBy: null } : {}),
    ...updates,
    ...(hold.takes ? { hold: hold.takes } : {}),
    ...assignment,
  };
  // What is sent back unchanged is not written, or it would undo what somebody changed since the
  // read: a take, above all. A run's release clears the assignee, so there the echo is what keeps it.
  const echoed = [
    ...(updates.status !== undefined && !leavesColumn ? ["status"] : []),
    ...(updates.assignee !== undefined && !handsOver && !releasesWorker ? ["assignee"] : []),
    ...(updates.agent !== undefined && !renamesAgent ? ["agent"] : []),
  ];
  for (const field of echoed) if (!assignment || field !== "assignee") delete setFields[field];

  // Same rule as `onlyOrder`, for the other way a write can not be an edit: an empty body leaves
  // `updatedAt` as the only field that moved, which is the one a caller reads as proof something
  // was written (BP-497). `leavesColumn` is checked because that arm writes through $unset alone.
  const writesNothing = Object.keys(setFields).length === 0 && !leavesColumn;
  const unset = { ...(leavesColumn ? UNSET_RUN : {}), ...(hold.ends ? { hold: "" } : {}) };

  // Who the task belongs to once this update lands. Read off `setFields` rather than off
  // `updates`, because a status change that leaves the active column while a run holds the task
  // blanks the assignee in that same write — so a forced release leaves the task belonging to
  // nobody, and nobody is not "assigned to you".
  const assigneeAfter = "assignee" in setFields ? setFields.assignee : storedAssignee;
  // The pair a claim requires is `assignee === assignedBy === the machine's owner`, so a write
  // changing EITHER half is the hand-over coming into being. The second half is not hypothetical:
  // the legacy repair the product itself prints — assign it to yourself again — does not move the
  // assignee, and stamping the assigner is what makes such a task claimable for the first time.
  const handsItOver =
    refId(assigneeAfter) !== storedAssignee || updates.assignedBy !== undefined;

  // BP-345 kept the choice to instance admins because it could arm a machine belonging to somebody
  // else. Since BP-358 a claim requires assignee === assignedBy === the machine's owner, so the
  // routing holds that boundary for the vetted agents and the choice belongs to whoever may edit
  // the task — which the route's project gate already answers. Which agents may run here at all is
  // a separate question, and still asked; null is exempt because choosing none names no agent.
  //
  // Judged against the assignee this update LEAVES, not the one it read: assignee and agent travel
  // in the same PUT, so reading the stored one would let `{ assignee: colleague, agent: mine }`
  // through on the strength of a pairing the write is about to end.
  if (updates.agent !== undefined && updates.agent !== null) {
    const usable = await agentUsableOnProject(db, projectId, updates.agent, actorId, assigneeAfter);
    if (!usable.ok) return { ok: false, error: usable.error, status: 400 };
  }

  // An agent is the hand-over, so handing the task to a different person is a NEW hand-over and
  // the agent that rode the old one has no standing on it. Only a personal one: a project agent
  // was authored by a project admin and a global one is shipped, so the incoming assignee could
  // have chosen either, and dropping them would lose a field on every ordinary reassignment.
  //
  // Only the agent already STORED. One named in this same request was judged against the assignee
  // this write leaves, immediately above, and re-clearing it would undo a valid choice.
  if (handsItOver && updates.agent === undefined && oldTask.agent) {
    if (await personalAgentAlienTo(db, oldTask.agent, assigneeAfter)) setFields.agent = null;
  }

  const task = await db.Task.findOneAndUpdate(
    // Same guard as changeStatus, and for the same reason: the edit form reaches this path too,
    // so a status leaving its column has to be guarded here as well or the race just moves to
    // the writer nobody was watching (BP-489).
    {
      _id: taskId,
      project: projectId,
      ...hold.filter,
      ...(whileAssignedTo ? { assignee: whileAssignedTo } : {}),
      ...(hold.takes ? NO_RUN : {}),
    },
    // One `$set`, so nothing decided after `setFields` was built can reach one arm and not the other
    { $set: setFields, ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}) },
    { returnDocument: "after", runValidators: true, timestamps: !onlyOrder && !writesNothing }
  ).populate(taskPopulateFields);

  if (!task) {
    return lostTo(db, projectId, taskId, hold, { holdActor, whileAssignedTo }, taskKey, write, undone, oldTask.status, echoed);
  }

  // Log field changes (parallel)
  const activities: Promise<void>[] = [];
  // What this write did not send may still read differently, when somebody changed it meanwhile
  const trackFields = ["title", "description", "priority", "category", "status"].filter((field) => field in setFields);
  for (const field of trackFields) {
    const oldVal = refId(oldTask[field as keyof typeof oldTask]);
    const newVal = refId(task[field as keyof typeof task]);
    if (oldVal !== newVal) {
      const action = field === "status" ? "status_changed" as const : "updated" as const;
      activities.push(logActivity(db, projectId, taskId, actorId, action, field, oldVal, newVal));
    }
  }

  // The agent decides what runs on somebody's machine, so who pointed it where is recorded (BP-345).
  // Through refId: `oldTask` is lean and holds a raw ObjectId while `task` comes back populated.
  const agentMoved = "agent" in setFields && refId(oldTask.agent) !== refId(task.agent);
  if (agentMoved) {
    activities.push(
      storedAgentName(db, oldTask.agent).then((before) =>
        logActivity(db, projectId, taskId, actorId, "updated", "agent", before, populatedAgentName(task.agent))
      )
    );
  }

  if (updates.checklist !== undefined) {
    const changes = criterionChanges(oldTask.checklist ?? [], task.checklist ?? []);
    // A whole list rewritten over MCP would otherwise push the rest of the task's history out of view
    activities.push(
      changes.length > CRITERION_ROWS_PER_WRITE
        ? logActivity(db, projectId, taskId, actorId, "updated", "checklist", "", String(changes.length))
        : logActivities(
            db,
            changes.map((change) => ({
              projectId,
              taskId,
              userId: actorId,
              action: change.action,
              field: change.id,
              oldValue: change.before,
              newValue: change.after,
            }))
          )
    );
  }

  const sentFields = fieldDefs.filter((def) => "customFieldValues" in updates || `customFieldValues.${def._id}` in updates);
  // Since CP-213 the fields a project defines are most of what people actually edit, so a
  // fixed trackFields list leaves the bulk of every change unrecorded.
  activities.push(
    logActivities(
      db,
      customFieldActivityChanges(oldTask.customFieldValues, task.customFieldValues, sentFields).map(
        (change) => ({
          projectId,
          taskId,
          userId: actorId,
          action: "updated" as const,
          field: change.name,
          oldValue: change.before,
          newValue: change.after,
          customField: true,
          fieldType: fieldDefs.find((def) => def.name === change.name)?.fieldType,
        })
      )
    )
  );

  if (handsOver) {
    const oldAssignee = oldTask.assignee && typeof oldTask.assignee === "object"
      ? (oldTask.assignee as { username: string }).username
      : "";
    const newAssignee = task.assignee && typeof task.assignee === "object"
      ? (task.assignee as { username: string }).username
      : "";
    if (oldAssignee !== newAssignee) {
      activities.push(logActivity(db, projectId, taskId, actorId, "updated", "assignee", oldAssignee, newAssignee));
    }
  }

  // A whole-object PUT resends the stored assignee; that echo assigns nobody (BP-1122)
  const assigneeMoved = handsOver && refId(task.assignee) !== storedAssignee;

  // Auto-watch on assign
  if (updates.assignee && task.assignee && assigneeMoved) {
    const assigneeId = typeof task.assignee === "object" && "_id" in task.assignee
      ? task.assignee._id
      : task.assignee;
    if (assigneeId) {
      activities.push(
        db.Task.findByIdAndUpdate(taskId, { $addToSet: { watchers: assigneeId } }).then(() => {})
      );
    }
  }

  if (assignment) activities.push(logAssigneeMove(db, projectId, taskId, actorId, oldTask.assignee, assignment.assignee));
  if (hold.rules.missing.length > 0 && answer.override) {
    activities.push(recordRuleOverride(db, { projectId, taskId, actorId, missing: hold.rules.missing, reason: answer.override.reason }));
  }
  if (hold.takes) activities.push(logTake(db, projectId, taskId, actorId, oldTask.hold, hold.takes));

  await Promise.all(activities);

  // The edit form sends status inside the PUT body, so this path sets off the same things a
  // board move does. It used to fire the PM trigger alone, which is the whole of BP-253.
  if (leavesColumn && oldTask.status !== task.status) {
    await announceStatusChange(db, {
      projectId,
      taskId,
      oldTask,
      task,
      actorId,
      project: await db.Project.findById(projectId, "columns").lean(),
    });
  }

  // Choosing the agent after the assignee is the same hand-over in two writes, so it is announced
  // when the agent arrives on work somebody else already handed over
  const assigneeAfterWrite = task.assignee ? refId(task.assignee) : "";
  const agentArrivesOnAHandover =
    agentMoved &&
    !refId(oldTask.agent) &&
    !!refId(task.agent) &&
    !assigneeMoved &&
    !!assigneeAfterWrite &&
    assigneeAfterWrite !== String(actorId) &&
    !handoverIsTheirs(task, assigneeAfterWrite, await pmUserId(db));

  // In-app notification: assignee changed
  if ((updates.assignee !== undefined && task.assignee && assigneeMoved) || agentArrivesOnAHandover) {
    const newAssigneeId = assigneeAfterWrite;
    const [project, actor] = await Promise.all([
      db.Project.findById(projectId, "key name columns").lean(),
      displayNameOf(db, actorId),
    ]);
    const taskKey = taskKeyOf(project?.key, task.taskNumber);
    const column = getProjectColumns(project).find((c) => c.id === String(task.status));
    // A machine would run this the moment its assignee says yes, so the message says that is
    // what is being asked — except where the PM handed it over on the assignee's own instruction
    const waitsForAccept =
      !!task.agent && newAssigneeId !== String(actorId) && onWhoseInstruction !== newAssigneeId;
    createNotifications(db, {
      type: "task_assigned",
      taskId,
      projectId,
      actorId,
      title: waitsForAccept
        ? `${taskKey} handed to you; accept it to run it on your machine`
        : `${taskKey} assigned to you`,
      digestTitle: waitsForAccept ? "handed to you, waiting for you to accept it" : "assigned to you",
      body: task.title,
      recipientIds: [newAssigneeId],
      email: {
        kicker: waitsForAccept ? "Handed to you" : "Assigned to you",
        taskKey,
        taskTitle: task.title,
        taskPills: [
          { label: column?.label ?? String(task.status), tone: pillToneForRole(column?.role) },
          { label: capitalise(String(task.priority ?? DEFAULT_PRIORITY)), tone: "neutral" },
        ],
        taskMeta: [
          project?.name,
          agentArrivesOnAHandover ? `agent chosen by ${actor}` : `assigned by ${actor}`,
          waitsForAccept ? "accept it on the task to run it on your machine" : "",
        ]
          .filter(Boolean)
          .join(" · "),
        projectRef: project?.key,
        taskNumber: task.taskNumber,
        assigneeId: newAssigneeId,
      },
    });
  }

  return { ok: true, data: task as ITask, ...(await startAnswer(db, hold, taskKey)) };
}

export const NOT_THE_ASSIGNEE = "Only the task's assignee can accept its hand-over.";
export const CHANGED_HANDS = "The task changed hands while you were accepting it.";

function handoverIsTheirs(
  task: { assignedBy?: unknown; pmAssignedFor?: unknown },
  actorId: string,
  pm: string | null
): boolean {
  const assigner = refId(task.assignedBy);
  return assigner === actorId || (!!pm && assigner === pm && refId(task.pmAssignedFor) === actorId);
}

/**
 * The assignee taking on work somebody else handed them, which is what a claim then runs (BP-420).
 * Its own intent rather than a field on the PUT: every writer that echoes the assignee back would
 * otherwise stamp consent nobody gave. Compared and set against exactly what was read, so a
 * reassignment landing in between is refused instead of accepted on the new assignee's behalf.
 */
export async function acceptHandover(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  actorId: string
): Promise<TaskServiceResult> {
  await connectDB();
  const current = await db.Task.findOne({ _id: taskId, project: projectId }, "assignee assignedBy pmAssignedFor agent").lean();
  if (!current) return { ok: false, error: "Task not found", status: 404 };
  if (refId(current.assignee) !== actorId) return { ok: false, error: NOT_THE_ASSIGNEE, status: 403 };

  const pm = await pmUserId(db);
  const reread = () => db.Task.findOne({ _id: taskId, project: projectId }).populate(taskPopulateFields);
  if (handoverIsTheirs(current, actorId, pm)) {
    const task = await reread();
    return task ? { ok: true, data: task as ITask } : { ok: false, error: "Task not found", status: 404 };
  }

  // Accepting is a hand-over coming into being, as re-assigning is in updateTask: somebody else's
  // personal agent has no standing on it, and a claim could only hand it back unrunnable
  const dropsAgent = !!current.agent && (await personalAgentAlienTo(db, current.agent, actorId));
  const accepted = await db.Task.findOneAndUpdate(
    {
      _id: taskId,
      project: projectId,
      assignee: actorId,
      assignedBy: current.assignedBy ?? null,
      pmAssignedFor: current.pmAssignedFor ?? null,
      agent: current.agent ?? null,
    },
    { $set: { assignedBy: actorId, pmAssignedFor: null, ...(dropsAgent ? { agent: null } : {}) } },
    { returnDocument: "after" }
  ).populate(taskPopulateFields);

  if (!accepted) {
    const now = await db.Task.findOne({ _id: taskId, project: projectId }, "assignee assignedBy pmAssignedFor").lean();
    if (!now) return { ok: false, error: "Task not found", status: 404 };
    if (refId(now.assignee) === actorId && handoverIsTheirs(now, actorId, pm)) {
      const task = await reread();
      if (task) return { ok: true, data: task as ITask };
    }
    return { ok: false, error: CHANGED_HANDS, status: 409 };
  }

  const previous = current.assignedBy
    ? await db.User.findById(current.assignedBy, "username").lean<{ username?: string } | null>()
    : null;
  await logActivity(db, projectId, taskId, actorId, "handover_accepted", "assignedBy", previous?.username ?? "", "");
  if (dropsAgent) {
    await logActivity(db, projectId, taskId, actorId, "updated", "agent", await storedAgentName(db, current.agent), "");
  }
  return { ok: true, data: accepted as ITask };
}

function questionAnnouncesItself(
  { execution, question }: Pick<ITask, "execution" | "question">,
  project: Parameters<typeof getProjectColumns>[0],
  workerId: string
): boolean {
  if (!escalationColumnId(getProjectColumns(project))) return false;
  const aboutToAsk = !!execution?.runId && String(execution.workerId) === workerId;
  const hasAsked = !!question && String(question.askedBy.workerId) === workerId;
  return aboutToAsk || hasAsked;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function addComment(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  bodyText: string,
  actor: { id: string; username: string },
  // The machine that says this comment repeats a question of its own, which is announced by itself
  { repeatsQuestionOf }: { repeatsQuestionOf?: string } = {}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<TaskServiceResult<any>> {
  await connectDB();

  const task = await db.Task.findOne({ _id: taskId, project: projectId }, "+question");
  if (!task) {
    return { ok: false, error: "Task not found", status: 404 };
  }

  if (!bodyText || typeof bodyText !== "string" || !bodyText.trim()) {
    return { ok: false, error: "Comment body is required", status: 400 };
  }
  if (bodyText.trim().length > COMMENT_BODY_MAX_LENGTH) {
    return { ok: false, error: COMMENT_BODY_RULE, status: 400 };
  }

  const generatedBy = currentGeneratedBy();
  const comment = await db.Comment.create({
    task: taskId,
    author: actor.id,
    body: bodyText.trim(),
    ...(generatedBy && { generatedBy }),
    ...provenanceFields(),
  });

  const populated = await db.Comment.findById(comment._id).populate({
    path: "author",
    select: "username fullName",
  });

  await Promise.all([
    logActivity(db, projectId, taskId, actor.id, "comment_added"),
    // Auto-watch task on comment
    db.Task.findByIdAndUpdate(taskId, { $addToSet: { watchers: actor.id } }),
  ]);

  const [project, mentionedPeople] = await Promise.all([
    db.Project.findById(projectId, "key name columns").lean(),
    // A name in a worker's comment is an agent's or a program's, and calls nobody
    currentProvenance().source === "worker" ? [] : resolveMentions(db, bodyText),
  ]);
  const taskKey = taskKeyOf(project?.key, task.taskNumber);
  const plain = withoutBlockMarks(bodyText.trim());
  const eventPayload = {
    project: { key: project?.key ?? "", name: project?.name ?? "" },
    task: { taskKey, title: task.title, status: task.status },
    data: { commentBody: plain.substring(0, 200), author: actor.username },
  };
  dispatchWebhooks(db, projectId, "comment_added", eventPayload);
  dispatchNotifications(db, projectId, "comment_added", eventPayload);
  const column = getProjectColumns(project).find((c) => c.id === String(task.status));
  const mentionedIds = mentionedPeople.map((p) => p.id);
  // Named only where the comment's own pill names them, so a watcher is not told the name of
  // somebody outside the board
  const nameable = await onBoard(db, projectId, mentionedIds).catch(() => new Set<string>());
  const excerpt = nameMentions(plain, mentionedPeople.filter((p) => nameable.has(p.id))).substring(0, 120);
  const authorName = (populated?.author as { fullName?: string } | undefined)?.fullName?.trim() || actor.username;
  const author = withAiMark(authorName, actor.username);
  const sharedEmail = {
    taskKey,
    taskTitle: task.title,
    taskPills: [
      { label: column?.label ?? String(task.status), tone: pillToneForRole(column?.role) },
    ],
    taskMeta: project?.name ?? "",
    quote: { who: author, text: excerpt },
    projectRef: project?.key,
    taskNumber: task.taskNumber,
    assigneeId: assigneeIdOf(task),
  };

  // A watcher who was also mentioned used to get both, with the same excerpt in each. The
  // mention is the one that says why they were wanted, so it wins and the other skips them.
  const mentioned = new Set(mentionedIds);
  const commentRecipients = collectRecipients(task).filter((id) => !mentioned.has(id));
  const announcedByTheQuestion = !!repeatsQuestionOf && questionAnnouncesItself(task, project, repeatsQuestionOf);
  if (commentRecipients.length > 0 && !announcedByTheQuestion) {
    createNotifications(db, {
      type: "comment_added",
      taskId,
      projectId,
      actorId: actor.id,
      title: `New comment on ${taskKey}`,
      digestTitle: "New comment",
      body: excerpt,
      recipientIds: commentRecipients,
      email: { kicker: "New comment", ...sharedEmail },
    });
  }

  if (mentionedIds.length > 0) {
    createNotifications(db, {
      type: "mentioned",
      taskId,
      projectId,
      actorId: actor.id,
      title: `${author} mentioned you in ${taskKey}`,
      digestTitle: `${author} mentioned you`,
      body: excerpt,
      recipientIds: mentionedIds,
      email: { kicker: "You were mentioned", ...sharedEmail },
    });
  }

  return { ok: true, data: populated };
}

export async function assignTask(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  username: string | null,
  actorId: string,
  onWhoseInstruction: string | null = null
): Promise<TaskServiceResult> {
  return updateTask(db, projectId, taskId, { assignee: username }, actorId, false, onWhoseInstruction);
}

async function createNextRecurrence(
  db: ScopedDb,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  oldTask: any,
  projectId: string,
  userId: string
): Promise<void> {
  const { ended, dueDate: nextDue, anchorDay } = nextOccurrence(oldTask.recurrence, oldTask.dueDate);
  if (ended) return;

  // One successor per closed occurrence, whichever way the task got back into a done column —
  // dragged out of Done and back, or moved between two done-role columns. Before the counter is
  // incremented, so a refused mint burns no task number.
  if (await db.Task.exists({ recurringParentId: oldTask._id })) return;

  const project = await db.Project.findOneAndUpdate(
    { _id: projectId },
    { $inc: { taskCounter: 1 } },
    { returnDocument: "after" }
  );
  if (!project) return;

  const checklist = undoneChecklist(oldTask.checklist);

  await db.Task.create({
    project: projectId,
    taskNumber: project.taskCounter,
    title: oldTask.title,
    description: oldTask.description || "",
    priority: oldTask.priority || DEFAULT_PRIORITY,
    category: oldTask.category || "user-story",
    status: defaultStatusFor(project),
    // Nobody can be handed work they cannot see, and nobody would be told it went to them (BP-832)
    assignee: (await assigneeStillActive(db, oldTask.assignee)) ? oldTask.assignee : null,
    // Inherited, not stamped with userId: userId is whoever/whatever closed this occurrence, which
    // may be the worker's own identity finishing its run, not the person who owns the series. The
    // next occurrence continues the same standing assignment, so it carries the same assigner.
    assignedBy: oldTask.assignedBy,
    // Carried for the same reason, and BP-358 is why it has to be: choosing an agent is the whole
    // of the hand-over now, so an occurrence created without one is a task no machine looks at. A
    // weekly task that had run autonomously for months would simply stop, and the card would look
    // entirely normal — no error, no empty field a person would notice.
    //
    // Not re-judged against `oldTask.assignee` below — a decision, not an oversight (BP-369). This
    // write has no actor, so there is nothing here to run `personalAgentAlienTo` on behalf of; an
    // earlier write already chose the pairing and the copy means to reproduce it exactly.
    // `CLEAR_WORKER_ASSIGNEE` above is the only other writer that could drift it without going
    // through `updateTask`, and it can't — see the comment on `RUN_RELEASES_ASSIGNEE`. What
    // re-judging here cannot reach is a pairing already stale before `personalAgentAlienTo`
    // existed; production had none left in December 2026. `snapshotFor` still refuses to run a
    // machine on a stale pairing at claim time, so nothing unvetted executes.
    agent: oldTask.agent ?? null,
    dueDate: nextDue,
    checklist,
    // Rebuilt rather than copied, so the anchor the arithmetic just resolved travels with the
    // series: without it every occurrence re-derives the day from the one before, and a single
    // February leaves a series on the 28th for good.
    recurrence: {
      frequency: oldTask.recurrence.frequency,
      interval: oldTask.recurrence.interval,
      endDate: oldTask.recurrence.endDate ?? null,
      anchorDay,
    },
    recurringParentId: oldTask._id,
    order: 0,
    createdBy: userId,
  });
  await raiseBoardVersion(db, projectId);

  await logActivity(
    db,
    project._id,
    String(oldTask._id),
    userId,
    "updated",
    "recurrence",
    "",
    `Next occurrence created: ${project.key}-${project.taskCounter}`
  );
}

/**
 * The row a run's claim or release leaves in the task's History: a task that a worker ran has no
 * other trace of entering or leaving its active column, and the status history reads that as a hole
 * (BP-1045). Written from the document the atomic update returned, so a transition is recorded by
 * exactly the one caller whose update matched.
 */
async function logRunMove(
  db: ScopedDb,
  projectId: string,
  task: { _id: unknown; status: string; execution?: { statusBefore?: string } | null },
  actorId: string | null | undefined
): Promise<void> {
  const from = task.execution?.statusBefore ?? "";
  if (!from || from === task.status) return;
  await logActivity(db, projectId, String(task._id), actorId ?? null, "status_changed", "status", from, task.status);
}

// Swept on another machine's claim, but no machine decided it: the lease ran out
export function releaseExpiredTasks(db: ScopedDb, projectId: string, now = new Date()): Promise<number> {
  return actingThrough({ source: "system" }, () => sweepExpiredTasks(db, projectId, now));
}

async function sweepExpiredTasks(db: ScopedDb, projectId: string, now: Date): Promise<number> {
  await connectDB();

  const project = await db.Project.findById(projectId, "columns key name").lean();
  const columns = getProjectColumns(project);
  const approved = columns.find((c) => c.role === "approved")?.id;
  const active = columns.filter((c) => c.role === "active").map((c) => c.id);
  if (!approved || active.length === 0) return 0;

  const exhausted = escalationColumnId(columns) ?? approved;
  const expired = {
    project: projectId,
    status: { $in: active },
    "execution.startedAt": { $lt: new Date(now.getTime() - EXECUTION_LEASE_MS) },
    // startedAt is not cleared when a run ends, so on its own it outlives the run: a person who
    // drags a finished task back into an active column would be swept out of it (BP-1047)
    ...STILL_HELD,
    ...NOT_ARCHIVED,
  };

  // One task at a time rather than one updateMany: a row has to name the column the task left, and
  // an update many hands no document back. The filter is repeated on each, so a task claimed,
  // released or moved since the read matches nothing and writes nothing — which is also what keeps
  // two workers polling at once from recording the same expiry twice (BP-1045).
  // At most one batch per poll: after an outage hundreds can be expired together, and each is two
  // round trips on the request that is answering a worker. What is left goes on the next poll.
  const candidates = await db.Task.find(expired, "_id execution.runId execution.stop", { limit: EXPIRY_BATCH }).lean();

  const actors = new Map<string, string | null>();
  const actorOf = async (workerId: unknown): Promise<string | null> => {
    const key = workerId ? String(workerId) : "";
    if (!key) return null;
    if (!actors.has(key)) {
      // A lookup that fails costs the row its author, not the move or the announcement
      const identity = await db.User.findOne({ username: workerUsername(key) }, "_id")
        .lean()
        .catch(() => null);
      actors.set(key, identity ? String(identity._id) : null);
    }
    return actors.get(key) ?? null;
  };

  // The attempt is not refunded: a task that repeatedly outlives its worker has to run out of
  // attempts and reach a human, rather than cycling through the queue forever
  let moved = 0;
  // Read before the update, not after: the move clears an assignee the run put there, so afterwards
  // there is nobody left on the task to tell
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const abandoned: any[] = [];
  try {
    for (const { _id, execution } of candidates) {
      if (execution?.stop && execution.stop.runId === execution.runId) {
        if (await endOverdueStop(db, projectId, String(_id), execution.stop.runId)) moved++;
        continue;
      }
      const before = await Task.findOneAndUpdate(
        { ...expired, ...NOT_STOPPED, _id, organisation: db.organisation },
        [
          {
            $set: {
              status: { $cond: [{ $gte: ["$execution.attempts", MAX_EXECUTION_ATTEMPTS] }, exhausted, approved] },
              ...CLEAR_WORKER_ASSIGNEE,
            },
          },
          { $unset: RUN_FIELDS },
        ],
        // lean: the document is only read, and `before` is what it looked like when the lease ran out
        { returnDocument: "before", updatePipeline: true, lean: true }
      );
      if (!before) continue;
      moved++;

      const spent = (before.execution?.attempts ?? 0) >= MAX_EXECUTION_ATTEMPTS;
      if (spent) abandoned.push(before);
      // The machine whose lease ran out is the actor, as it is in the announcement below: it is what
      // happened, and a row with nobody on it would read as a deleted account
      await logActivity(
        db,
        projectId,
        String(_id),
        await actorOf(before.execution?.workerId),
        "status_changed",
        "status",
        before.status,
        spent ? exhausted : approved
      );
    }
  } finally {
    // Only what this call actually moved: two workers polling at once both read the list, and the
    // one whose update matched nothing must not announce the other's work a second time.
    if (abandoned.length > 0) {
      announceAbandonedRuns(db, projectId, project, abandoned, exhausted, columns).catch((err) =>
        console.error("Failed to announce an abandoned run:", err)
      );
    }
  }

  return moved;
}

/** Ends a stopped run that is past its lease without its machine. Only the call that ended it explains it. */
export async function endOverdueStop(db: ScopedDb, projectId: string, taskId: string, runId: string): Promise<boolean> {
  const ended = await settleStop(db, projectId, taskId, { runId });
  if (!ended) return false;
  await actingThrough({ source: "system" }, () => explainOverdueStop(db, projectId, taskId, ended));
  return true;
}

async function explainOverdueStop(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  { by, workerId }: { by: string; workerId: string }
): Promise<void> {
  try {
    const username = workerUsername(workerId);
    const machine = await db.User.findOne({ username }, "_id").lean();
    if (!machine) return;
    const who = plainName(await displayNameOf(db, by));
    await addComment(
      db,
      projectId,
      taskId,
      `The run was stopped by ${who}. It was past its two-hour limit, so it was ended without waiting for its machine. ` +
        "Work it had not pushed may be on that machine only.",
      { id: String(machine._id), username }
    );
  } catch (error) {
    console.error("Could not explain a stopped run:", error);
  }
}

/**
 * A run reaching its attempt limit is the one thing on a board that happens with nobody watching:
 * the lease expires on a machine that is already gone, so the move has no one to act on it: it
 * leaves a History row and nothing else, which fires no webhook and no notification.
 */
async function announceAbandonedRuns(
  db: ScopedDb,
  projectId: string,
  project: { key?: string; name?: string } | null,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tasks: any[],
  exhausted: string,
  columns: ReturnType<typeof getProjectColumns>
): Promise<void> {
  const column = columns.find((c) => c.id === exhausted);
  for (const task of tasks) {
    const taskKey = taskKeyOf(project?.key, task.taskNumber);
    const recipients = collectRecipients(task);
    if (recipients.length === 0) continue;
    // The machine that stopped answering is the actor, because that is what happened — and the
    // notification row needs one. Without its identity there is nothing truthful to put there.
    const workerId = task.execution?.workerId;
    const actor = workerId
      ? await db.User.findOne({ username: workerUsername(String(workerId)) }, "_id").lean()
      : null;
    if (!actor) continue;
    createNotifications(db, {
      type: "status_changed",
      taskId: String(task._id),
      projectId,
      actorId: String(actor._id),
      title: `${taskKey} needs a human: the run was abandoned`,
      digestTitle: "needs a human: the run was abandoned",
      body: task.title,
      recipientIds: recipients,
      email: {
        kicker: "Run abandoned",
        taskKey,
        taskTitle: task.title,
        taskPills: [
          { label: column?.label ?? exhausted, tone: pillToneForRole(column?.role) },
        ],
        taskMeta: [project?.name, `no worker report in ${EXECUTION_LEASE_MS / 3_600_000} h`]
          .filter(Boolean)
          .join(" · "),
        projectRef: project?.key,
        taskNumber: task.taskNumber,
        assigneeId: assigneeIdOf(task),
      },
    });
  }
}

// The blockers that tasks waiting in the approved column actually name, narrowed to those that have
// not finished. Bounded by the work waiting to start rather than by the size of the board: asking
// for every unfinished task instead grew the claim filter with the backlog forever, and could not
// be served from the { project, status } index because _id is not in it.
//
// A blocker always sits in the same project — the links endpoint refuses one that does not — so
// nothing outside this project has to be consulted.
async function openBlockersFor(
  db: ScopedDb,
  projectId: string,
  approved: string[],
  done: string[]
): Promise<Types.ObjectId[]> {
  const waiting = await db.Task.find(
    { project: projectId, status: { $in: approved }, blockedBy: { $exists: true, $ne: [] }, ...NOT_ARCHIVED },
    "blockedBy"
  ).lean();

  // isValid, because these are stored values going back into a query: an id that cannot be cast
  // would reject the claim and stop this project's worker until somebody repaired the data. A
  // blocker nothing can resolve reads as "not open", the same as one that was deleted.
  const named = [
    ...new Set(waiting.flatMap((t) => (t.blockedBy ?? []).map(String))),
  ].filter((id) => Types.ObjectId.isValid(id));
  if (named.length === 0) return [];

  // project, though blockers are same-project today: a foreign blocker would otherwise have its
  // status judged against this board's done ids, and a board that calls finished anything else
  // would freeze the dependent for good. Scoped, it drops out and the dependent goes through.
  const open = await db.Task.find(
    { project: projectId, _id: { $in: named }, status: { $nin: done }, ...NOT_ARCHIVED },
    "_id"
  ).lean();
  return open.map((t) => t._id);
}

const FIRST_CHANCE_MS = 10 * 60_000;

export async function claimNextTask(
  db: ScopedDb,
  projectId: string,
  workerId: string,
  runId: string,
  // The machine's owner. A machine takes the work this person handed it, and nothing else.
  ownerId?: string | null,
  // Who the claim's History row is written as: the machine's own identity, which is who its status
  // changes and comments are already authored by (BP-1045)
  actorId?: string | null,
  // Agents this machine cannot run (agentsBeyond), whose gates its checkout cannot run
  // (agentsWithGates) or holds (agentsStillHeld): a task naming one is not offered to it
  excludedAgents: string[] = [],
  // The owner's other machines that would take this project's work now. One that kept what an answered
  // run had done is offered the task before this machine is (BP-1268)
  otherMachines: string[] = [],
  // Tasks sent back to a pull request this machine's worker could not continue (tasksToContinue)
  excludedTasks: Types.ObjectId[] = []
  // A document, not a plain ITask: the caller has to know, because spreading one silently yields
  // Mongoose internals with every real field a level down.
): Promise<HydratedDocument<ITask> | null> {
  await connectDB();

  const project = await db.Project.findById(projectId, "columns").lean();
  const columns = getProjectColumns(project);
  // Thrown, not null: null is the empty queue, and a board that cannot claim at all looked exactly
  // like one with nothing to claim (BP-512). Every role the run will need, in the order it needs
  // them, not only the two this claim writes — see BoardCannotClaim for what claiming onto a board
  // that cannot route the outcome did.
  for (const role of ROLES_A_RUN_NEEDS) {
    if (!columns.some((c) => c.role === role)) throw new BoardCannotClaim(role);
  }
  const approved = columns.filter((c) => c.role === "approved").map((c) => c.id);
  const activeStatus = columns.find((c) => c.role === "active")!.id;

  // Explicit about presence, not just format: isValid(null | undefined | "") already happens to
  // return false in this bson version, but that is the library's choice, not a guarantee — a
  // missing owner should not depend on it staying that way.
  if (!ownerId || !Types.ObjectId.isValid(ownerId)) return null;

  // Finished is the done role, not a status called "done": a board that renamed its last column
  // would otherwise read every shipped blocker as still open. A board with NO done-role column
  // cannot express "finished" at all, so it cannot express "blocked" either — such a board is
  // refused above, before anything is read, rather than having this gate freeze every dependent.
  //
  // Read before the claim rather than joined inside it, because MongoDB cannot join in an update.
  // The claim itself stays the one atomic findOneAndUpdate it was, so two workers still cannot take
  // the same task.
  //
  // What can age is this gate: it is computed from the approved column as it stood a moment ago.
  // Four ways, all bounded by one round trip, and all of them settle the way acting a millisecond
  // earlier or later already would, since nothing revokes a claim that is already running:
  //   - a blocker finishes in the window — its dependent waits for the next poll;
  //   - a blocker is reopened — its dependent goes through;
  //   - a blocked task is promoted into the approved column — its blocker was not named when this
  //     was computed, so it goes through;
  //   - a blocked_by link is added to a task already in the column — same.
  // Closing the last two means keeping an open-blocker count on the task itself, maintained by
  // every link and status writer, so the gate can live inside the atomic filter. That is a much
  // larger change than this one.
  const openBlockers = await openBlockersFor(db, projectId, approved, columnIdsWithRole(project, "done"));

  // Looked up rather than upserted: a poll must not be what creates the PM account on an instance
  // that has never run one, and an instance without it simply has no PM assignments to honour.
  const pm = await pmUserId(db);

  // The runId is the only caller-controlled string any `updatePipeline: true` write in this file
  // interpolates. The rest — including this one's own `activeStatus` — are column ids resolved from
  // the project's own board, and the one route that writes those slugifies to `[a-z0-9_]`: safe by
  // a validator elsewhere, so if that rule ever loosens they want `$literal` too (BP-329).
  const claimed = await Task.findOneAndUpdate(
    {
      organisation: db.organisation,
      project: projectId,
      status: { $in: approved },
      ...(excludedTasks.length > 0 ? { _id: { $nin: excludedTasks } } : {}),
      ...NOT_ARCHIVED,
      ...notHeldAgainst(UNATTENDED),
      // Assigned to the owner, by the owner or by the PM. A *person* assigning you work is a
      // proposal until its assignee accepts it on the task (acceptHandover, BP-420), which stamps
      // them as the assigner — so it is refused rather than run unattended until then. The PM is not somebody else: it is a first-party actor on this
      // instance, and BP-419 is the decision that its assignment is a real hand-over rather than a
      // proposal nothing could ever accept. What that rests on: an actor able to steer the PM can
      // queue work onto a machine unattended, and BP-321 (injected text replayed to the model as
      // system truth) is therefore a control on this, not a neighbouring bug.
      //
      // A task stored before BP-358 has no `assignedBy` key at all, and a missing field never
      // equals an ObjectId, so this refuses every one of them. That is the decision, not an
      // oversight, and there is deliberately no backfill: the field answers "did this person hand
      // this to themselves", the document does not record it, and the obvious guess —
      // assignedBy := assignee — silently converts work somebody else handed you into work you
      // handed yourself, for every task at once. Nothing is lost by refusing: a task also has to
      // name an agent to be claimable, and the ones that do were routed by the old project-wide
      // nominee, so they are assigned to that nominee rather than to any machine's owner and have
      // to be reassigned regardless — which stamps `assignedBy` through updateTask. The agent
      // picker says so on the task itself.
      assignee: ownerId,
      // Either the owner handed it to themselves, or the PM did it on the owner's own instruction.
      // The second clause is what keeps this narrow: the PM chat is reachable by any project
      // member, so without `pmAssignedFor` a member could ask the PM to assign a task they wrote to
      // a colleague, and that colleague's machine would run their text. An unattended turn records
      // nobody, so nothing it assigns is ever claimed.
      $and: [
        {
          $or: [
            { assignedBy: ownerId },
            ...(pm ? [{ assignedBy: pm, pmAssignedFor: ownerId }] : []),
          ],
        },
      ],
      // Choosing an agent is the hand-over; a task naming none is one a person is doing. And one
      // whose agent runs on a coding CLI this machine does not report is for another machine.
      agent: excludedAgents.length > 0 ? { $ne: null, $nin: excludedAgents } : { $ne: null },
      // On an array field this means "holds none of them", so a task with no blockers, one whose
      // blockers have all finished, and one written before the field existed all still qualify
      blockedBy: { $nin: openBlockers },
      ...(otherMachines.length > 0
        ? {
            $nor: [
              {
                "question.state": "answered",
                "question.askedBy.workKept": true,
                "question.askedBy.workerId": { $in: otherMachines },
                "question.answer.at": { $gt: new Date(Date.now() - FIRST_CHANCE_MS) },
              },
            ],
          }
        : {}),
      // Mongoose applies defaults at hydration, so tasks created before the
      // execution subdocument existed have no such field — and $lt never
      // matches a missing one
      $or: [
        { "execution.attempts": { $exists: false } },
        { "execution.attempts": { $lt: MAX_EXECUTION_ATTEMPTS } },
      ],
    },
    [
      {
        $set: {
          status: activeStatus,
          // The column it came from, read off the document as it was before this stage: a board may
          // have two approved columns, so nothing else says which one the row should name. A field
          // path, so it resolves against the pre-update document like the runId comment below says.
          "execution.statusBefore": "$status",
          // Neither `assignee` nor `assignedBy` is written: the filter above matched on both, so
          // the hand-over is already exactly what it should stay.
          //
          // Written false, not omitted: releasing reads `$ifNull` over this and treats a MISSING
          // value as "the claim assigned it", which would blank the person's own assignment on
          // the first release and drop the task out of what any machine may claim.
          "execution.assignedByRun": false,
          "execution.workerId": { $literal: workerId },
          // `$literal`, because an aggregation `$set` reads a leading `$` as a FIELD PATH and
          // Mongoose casts nothing in a pipeline update. Measured: `"$$REMOVE"` stored no runId at
          // all; `"$execution.workerId"` stored nothing on a first claim and the PREVIOUS run's
          // workerId on a later one, because a field path resolves against the document as it was
          // before the `$set` and a release deliberately leaves `workerId` behind. Either way the
          // task went active held by a run nothing could address until the lease expired (BP-329).
          "execution.runId": { $literal: runId },
          "execution.lastRunId": { $literal: runId },
          "execution.startedAt": new Date(),
          "execution.lastError": "",
          "execution.attempts": { $add: [{ $ifNull: ["$execution.attempts", 0] }, 1] },
          // A change somebody was still being asked about belongs to the run that produced it, and
          // that run is over the moment this claim lands: the worktree it named is rebuilt by
          // `worktree add -B` a few seconds from now, so the commit the record points at stops
          // existing. Marked in the same update that hands the task out, because a second write
          // would leave a window in which the panel offers a button over work that is already gone.
          //
          // The whole field is replaced rather than `decision.state` alone: an aggregation `$set`
          // on a dotted path whose parent is not a document REPLACES the parent, so a task with
          // `decision: null` — which is nearly all of them — would grow a decision made of one
          // field on every claim.
          decision: {
            $cond: [
              { $in: [{ $ifNull: ["$decision.state", ""] }, SUPERSEDABLE_DECISIONS] },
              { $mergeObjects: ["$decision", { state: "superseded" }] },
              "$decision",
            ],
          },
          // Whole, for the reason above: a task nobody asked anything about must not grow a question
          question: {
            $cond: [
              { $eq: [{ $ifNull: ["$question.state", ""] }, "open"] },
              { $mergeObjects: ["$question", { state: "closed" }] },
              "$question",
            ],
          },
        },
      },
      // A run counts its own phases from one, so a phaseSeq left by an earlier run would swallow
      // the first events of this one
      { $unset: [...PHASE_FIELDS, "execution.stop", "hold"] },
    ],
    { returnDocument: "after", sort: { order: 1, createdAt: 1 }, updatePipeline: true }
  );
  if (claimed) await logRunMove(db, projectId, claimed, actorId);
  return claimed;
}

export async function releaseTask(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  options: { refund?: boolean; workerId?: string; actorId?: string | null } = {}
): Promise<ITask | null> {
  await connectDB();

  // "held by SOME run" is enough for a person clearing a stuck task from the board, but not for a
  // worker: without naming the holder, worker A could release worker B's task mid-run, decrementing
  // its attempts or parking it in escalation. Same line the events route already draws (BP-305).
  const held = options.workerId
    ? { ...STILL_HELD, "execution.workerId": options.workerId }
    : STILL_HELD;

  const project = await db.Project.findById(projectId, "columns").lean();
  const columns = getProjectColumns(project);
  const approved = columns.find((c) => c.role === "approved")?.id;
  const active = columns.filter((c) => c.role === "active").map((c) => c.id);
  if (!approved || active.length === 0) return null;

  if (options.refund === false) {
    const exhausted = escalationColumnId(columns) ?? approved;

    const released = await Task.findOneAndUpdate(
      { _id: taskId, organisation: db.organisation, project: projectId, status: { $in: active }, ...held, ...NOT_STOPPED },
      [
        {
          $set: {
            status: {
              $cond: [
                { $gte: ["$execution.attempts", MAX_EXECUTION_ATTEMPTS] },
                exhausted,
                approved,
              ],
            },
            "execution.statusBefore": "$status",
            ...CLEAR_WORKER_ASSIGNEE,
          },
        },
        { $unset: RUN_FIELDS },
      ],
      { returnDocument: "after", updatePipeline: true }
    );
    if (!released) return settleStoppedRun(db, projectId, taskId, options);
    await logRunMove(db, projectId, released, options.actorId);
    return released;
  }

  const released = await Task.findOneAndUpdate(
    {
      _id: taskId,
      organisation: db.organisation,
      project: projectId,
      status: { $in: active },
      "execution.attempts": { $gt: 0 },
      ...held,
      ...NOT_STOPPED,
    },
    [
      {
        $set: {
          status: approved,
          "execution.statusBefore": "$status",
          "execution.attempts": { $add: ["$execution.attempts", -1] },
          ...CLEAR_WORKER_ASSIGNEE,
        },
      },
      { $unset: RUN_FIELDS },
    ],
    { returnDocument: "after", updatePipeline: true }
  );
  if (!released) return settleStoppedRun(db, projectId, taskId, options);
  await logRunMove(db, projectId, released, options.actorId);
  return released;
}

/**
 * How a run a person stopped ends, whoever reports it: the machine, a release, or the lease. Matched on
 * the run and its mark in the one write, so a second report, or one about an earlier run, changes
 * nothing. A board with no review column keeps the task where it is, which no claim takes from.
 */
export async function settleStoppedRun(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  run: { workerId?: string; runId?: string } = {}
): Promise<ITask | null> {
  if (!(await settleStop(db, projectId, taskId, run))) return null;
  return db.Task.findOne({ _id: taskId, project: projectId }).populate(taskPopulateFields) as unknown as Promise<ITask | null>;
}

async function settleStop(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  { workerId, runId }: { workerId?: string; runId?: string }
): Promise<{ by: string; workerId: string } | null> {
  await connectDB();
  const project = await db.Project.findById(projectId, "columns key name").lean();
  const review = escalationColumnId(getProjectColumns(project));

  const before = await Task.findOneAndUpdate(
    {
      _id: taskId,
      organisation: db.organisation,
      project: projectId,
      "execution.stop.runId": runId ?? { $exists: true },
      $expr: { $eq: ["$execution.runId", "$execution.stop.runId"] },
      ...(workerId ? { "execution.workerId": workerId } : {}),
    },
    [
      {
        $set: {
          ...(review ? { status: review } : {}),
          "execution.statusBefore": "$status",
          "execution.attempts": { $max: [0, { $add: ["$execution.attempts", -1] }] },
          ...CLEAR_WORKER_ASSIGNEE,
        },
      },
      { $unset: RUN_FIELDS },
    ],
    { returnDocument: "before", updatePipeline: true, lean: true }
  );
  if (!before?.execution?.stop) return null;

  const by = String(before.execution.stop.by);
  if (review && before.status !== review) {
    await logActivity(db, projectId, taskId, by, "status_changed", "status", before.status, review);
    await announceStatusChange(db, {
      projectId,
      taskId,
      oldTask: before,
      task: { ...before, status: review },
      actorId: by,
      project,
      runStopped: true,
    });
  }
  return { by, workerId: String(before.execution.workerId) };
}

export interface TaskPhaseUpdate {
  taskId: string;
  workerId: string;
  runId: string;
  seq: number;
  phase: string;
}

// A phase is a short label for a board badge, and the only free text a worker can write onto a
// task without going through a comment. Anything longer, empty, or carrying control characters is
// not a label.
export function phaseFrom(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const phase = value.trim();
  if (!phase || phase.length > MAX_PHASE_LENGTH) return null;
  if (/[\u0000-\u001f\u007f]/.test(phase)) return null;
  return phase;
}

// The run is the authorization: a worker that has been released from this task, or whose run was
// superseded by a newer claim, matches nothing however valid its credential is.
export async function recordTaskPhase(db: ScopedDb, event: TaskPhaseUpdate): Promise<boolean> {
  await connectDB();

  const before = await db.Task.findOneAndUpdate(
    {
      _id: event.taskId,
      "execution.workerId": event.workerId,
      "execution.runId": event.runId,
      // Same trap as claimNextTask's attempts guard: a task that has never carried a phase has no
      // phaseSeq at all, and $lt never matches a missing field
      $or: [
        { "execution.phaseSeq": { $exists: false } },
        { "execution.phaseSeq": { $lt: event.seq } },
      ],
    },
    {
      $set: {
        "execution.phase": event.phase,
        "execution.phaseAt": new Date(),
        "execution.phaseSeq": event.seq,
      },
    },
    { returnDocument: "before", timestamps: false, projection: { project: 1, "execution.phase": 1, "execution.phaseAt": 1, "execution.startedAt": 1 } }
  ).lean();
  if (!before) return false;

  // A worker repeats its phase on every tool call. That only keeps a card from going quiet, which the board's poll shows; a card already quiet is told
  const heardAt = before.execution?.phaseAt ?? before.execution?.startedAt;
  const wasQuiet = !!heardAt && Date.now() - heardAt.getTime() > QUIET_MS;
  if (before.execution?.phase !== event.phase || wasQuiet) await raiseBoardVersion(db, before.project);
  return true;
}

// What a reader may see of a run. The subdocument carries more — runId is the authorization scope
// recordTaskPhase matches on, phaseSeq is an ordering detail, lastError is only ever "" and
// attempts counts attempts spent rather than an attempt number — and none of it belongs in a
// browser. Returning the raw document would publish all of it to every project member.
export function toApiExecution(
  execution: ITaskExecution | undefined,
  workerNames?: ReadonlyMap<string, string>
): ApiTaskExecution | undefined {
  // runId is what says a run still holds this task: every exit from the active column clears it,
  // while workerId and startedAt are left behind as history. Keying on those instead would leave a
  // finished task claiming to be starting forever, which is what live testing caught.
  if (!execution?.runId) return undefined;
  return {
    ...(execution.workerId ? { workerId: execution.workerId } : {}),
    // Resolved by the caller, which is the layer that can read the fleet. Absent rather than
    // guessed when it cannot be: a card showing the wrong machine is worse than one showing an id.
    ...(execution.workerId && workerNames?.get(execution.workerId)
      ? { workerName: workerNames.get(execution.workerId)! }
      : {}),
    ...(execution.phase ? { phase: execution.phase } : {}),
    phaseAt: execution.phaseAt ? new Date(execution.phaseAt).toISOString() : null,
    startedAt: execution.startedAt ? new Date(execution.startedAt).toISOString() : null,
    ...(execution.stop?.runId === execution.runId ? { stopAskedAt: new Date(execution.stop.at).toISOString() } : {}),
    // Both timestamps come from this clock, so a reader's clock must never be compared against
    // them: a browser five minutes fast would call a healthy run silent, and one running behind
    // would show a run dead for hours as alive. Ages are measured here and only advanced there.
    asOf: new Date().toISOString(),
  };
}
