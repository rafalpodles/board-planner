import { Types } from "mongoose";
import type { ApiTaskHold, ITaskHold, IUser, RunConflict } from "@/types";
import type { ScopedDb } from "@/lib/db-scope";
import { provenanceOfRequest } from "@/lib/activity-source";
import { roleOf } from "@/lib/columns";
import { echo } from "@/lib/echo";
import { permissionsIn } from "@/lib/grants";
import { stripControlCharacters } from "@/lib/identifiers";
import { TAKES_ASSIGNMENTS } from "@/lib/permissions";

export const HOLD_LEASE_MS = 2 * 60 * 60 * 1000;
// A tool call makes several requests, and a hold this fresh needs no second write
const RENEW_AFTER_MS = 60 * 1000;

/** What a service reads to judge a hold. Never the projection of a task that is answered with. */
export const WITH_HOLD = "+hold +hold.sessionHash +hold.credentialHash";
/** The same for a read that lists its fields */
export const HOLD_PATHS = "hold.user hold.client hold.takenAt hold.renewedAt hold.from hold.sessionHash hold.credentialHash";

/**
 * Who is writing, as a hold sees them. A writer that does not say is `UNATTENDED`, which every hold
 * refuses, so a new caller is refused until somebody decides otherwise.
 */
export type HoldActor =
  | { kind: "person" }
  | { kind: "unattended" }
  | { kind: "connection"; user: string; credential: string; session: string | null; client: string; overMcp: boolean };

export type Connection = Extract<HoldActor, { kind: "connection" }>;

export const PERSON: HoldActor = { kind: "person" };
export const UNATTENDED: HoldActor = { kind: "unattended" };

export function holdActorOf(user: IUser, request: Request): HoldActor {
  if (!user.viaMachineCredential) return PERSON;
  if (!user.agentCredential) return UNATTENDED;
  return {
    kind: "connection",
    user: String(user._id),
    credential: user.agentCredential,
    session: user.agentSession ?? null,
    client: echo(stripControlCharacters(user.oauthClientName ?? "").trim() || "an API token"),
    overMcp: provenanceOfRequest(request, user).source === "mcp",
  };
}

type Held = { hold?: ITaskHold | null };

const cutoff = (now: Date) => new Date(now.getTime() - HOLD_LEASE_MS);

export function liveHold(task: Held, now = new Date()): ITaskHold | null {
  const hold = task.hold;
  return hold?.renewedAt && hold.renewedAt >= cutoff(now) ? hold : null;
}

export function isHolder(hold: ITaskHold, actor: HoldActor): actor is Connection {
  return (
    actor.kind === "connection" &&
    hold.credentialHash === actor.credential &&
    (hold.sessionHash ?? null) === actor.session
  );
}

/** The hold that stops this writer, or null */
export function heldAgainst(task: Held, actor: HoldActor, now = new Date()): ITaskHold | null {
  if (actor.kind === "person") return null;
  const hold = liveHold(task, now);
  return hold && !isHolder(hold, actor) ? hold : null;
}

/** `heldAgainst` as a filter, for the write itself: a read before a write proves nothing about the write */
export function notHeldAgainst(actor: HoldActor, now = new Date()): Record<string, unknown> {
  if (actor.kind === "person") return {};
  const live = { "hold.renewedAt": { $gte: cutoff(now) } };
  if (actor.kind === "unattended") return { $nor: [live] };
  return {
    $nor: [
      { ...live, "hold.credentialHash": { $ne: actor.credential } },
      { ...live, "hold.sessionHash": { $ne: actor.session } },
    ],
  };
}

interface HoldableTask extends Held {
  status: string;
  assignee?: unknown;
  assignedBy?: unknown;
  pmAssignedFor?: unknown;
  agent?: unknown;
}

const idOf = (ref: unknown): string => {
  const id = ref && typeof ref === "object" && "_id" in ref ? (ref as { _id: unknown })._id : ref;
  return id ? String(id) : "";
};
const objectId = (ref: unknown): Types.ObjectId | null => (idOf(ref) ? new Types.ObjectId(idOf(ref)) : null);

/** The assignment a hold invented dies with it; one somebody made since stays */
function assignmentBefore(task: HoldableTask): Omit<ITaskHold["from"], "status"> {
  const source = task.hold && idOf(task.assignee) === idOf(task.hold.user) ? task.hold.from : task;
  return {
    assignee: objectId(source.assignee),
    assignedBy: objectId(source.assignedBy),
    pmAssignedFor: objectId(source.pmAssignedFor),
  };
}

export function newHold(task: HoldableTask, actor: Connection, now: Date): ITaskHold {
  return {
    user: new Types.ObjectId(actor.user),
    client: actor.client,
    sessionHash: actor.session,
    credentialHash: actor.credential,
    takenAt: now,
    renewedAt: now,
    from: { status: task.hold?.from.status ?? task.status, ...assignmentBefore(task) },
  };
}

type Assignment = { assignee: Types.ObjectId | null; assignedBy: Types.ObjectId | null; pmAssignedFor: Types.ObjectId | null };

/**
 * What a held task goes back to when it returns to the queue, or null when its assignment stays.
 * A task that came to name an agent meanwhile goes back with no assigner unless a person moves it:
 * the assigner is what starts a machine, and giving a task back must not start the holder's.
 */
export function givenBack(task: HoldableTask, actor: HoldActor): Assignment | null {
  if (!task.hold || idOf(task.assignee) !== idOf(task.hold.user)) return null;
  const before = assignmentBefore(task);
  if (!before.assignee) return { assignee: null, assignedBy: null, pmAssignedFor: null };
  return task.agent && actor.kind !== "person" ? { ...before, assignedBy: null, pmAssignedFor: null } : before;
}

type Board = Parameters<typeof roleOf>[0];

export interface HoldVerdict {
  /** Whether this write is one a hold guards at all: then the filter below goes into it */
  guarded: boolean;
  conflict: ITaskHold | null;
  /** Older installed skills start a task by moving it, so over MCP such a move is a take */
  takes: ITaskHold | null;
  /** Goes into the write as an unset of `hold` */
  ends: boolean;
  filter: Record<string, unknown>;
  assignment: Assignment | null;
}

/**
 * The one check every status, assignee or agent write on a single task goes through. Column rules
 * (BP-1253) guard the same writes and belong here too.
 *
 * A hold is true only while the task is its user's, in an active column. So a permitted write that
 * takes the task out of there or gives it to anybody else ends it, and any other one drops a hold
 * that has run out, which a late call of its session would otherwise revive.
 *
 * `assignee` and `agent` are the values written, "" for nobody; a field that is not written is left out.
 */
export function judgeHold(
  task: HoldableTask,
  write: { status?: string; assignee?: string; agent?: string },
  actor: HoldActor,
  board: Board,
  now = new Date()
): HoldVerdict {
  const leaves = write.status !== undefined && write.status !== task.status;
  const active = write.status !== undefined && roleOf(board, write.status) === "active";
  const starts = active && actor.kind === "connection" && actor.overMcp;
  const guarded = leaves || starts || write.assignee !== undefined || write.agent !== undefined;
  const live = liveHold(task, now);
  const mine = !!live && isHolder(live, actor);
  // Two agents on a connection that sends no session id look the same, so the second start is refused
  const indistinct = starts && !leaves && mine && !live.sessionHash;
  const role = write.status === undefined ? null : roleOf(board, write.status);
  const keeper = starts && !mine ? (actor as Connection).user : idOf(task.hold?.user);
  const givesAway = write.assignee !== undefined && (!write.assignee || write.assignee !== keeper);
  const takes = starts && !mine && !givesAway ? newHold(task, actor, now) : null;
  const ends = !takes && ((leaves && !active) || givesAway || (guarded && !!task.hold && !live));
  const requeues = leaves && (role === "approved" || role === "backlog");
  // Somebody dragging a card days after the session went quiet is not giving its work back
  const restores = requeues && (!!live || actor.kind !== "person");

  return {
    guarded,
    conflict: guarded ? (indistinct ? live : heldAgainst(task, actor, now)) : null,
    takes,
    ends,
    filter: guarded ? notHeldAgainst(takes ? UNATTENDED : actor, now) : {},
    assignment: restores ? givenBack(task, actor) : null,
  };
}

const utc = (at: Date) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export function toApiHold(
  hold: ITaskHold | null | undefined,
  user: { username?: string; fullName?: string } | null
): ApiTaskHold | undefined {
  if (!hold) return undefined;
  return {
    user: user?.username ? { username: user.username, fullName: user.fullName ?? "" } : null,
    client: hold.client,
    since: new Date(hold.takenAt).toISOString(),
    renewedAt: new Date(hold.renewedAt).toISOString(),
    expiresAt: new Date(new Date(hold.renewedAt).getTime() + HOLD_LEASE_MS).toISOString(),
  };
}

export async function shownHold(db: ScopedDb, hold: ITaskHold | null | undefined): Promise<ApiTaskHold | undefined> {
  if (!hold) return undefined;
  return toApiHold(hold, await db.User.findById(hold.user, "username fullName").lean());
}

/** A refusal as a route answers it: who holds the task travels beside the sentence, for a screen to use */
export function refusalBody(refusal: { error: string; runConflict?: RunConflict; holdConflict?: ApiTaskHold }) {
  const { error, runConflict, holdConflict } = refusal;
  return { error, ...(runConflict ? { runConflict } : {}), ...(holdConflict ? { holdConflict } : {}) };
}

export interface HoldRefusal {
  ok: false;
  error: string;
  status: 409;
  holdConflict: ApiTaskHold;
}

/** An agent cannot see its session id, so the time it took the task is all it can tell itself by */
function whatNext(hold: ITaskHold, actor: HoldActor): string {
  if (actor.kind !== "connection") {
    return "It is free again when that session gives it back, moves it on, or is silent for 2 hours; a person can move it in the app.";
  }
  if (hold.credentialHash !== actor.credential) {
    return "Leave it and take another task. If you were working on it before, your hold ended and this session has it now, so stop.";
  }
  const compare =
    "That is your own connection, so compare that time with when you took the task yourself, by take_task or by moving it. " +
    "Later than that, or you never took it: another agent has it now, so stop and take another task. ";
  return isHolder(hold, actor)
    ? `${compare}The same time: you have it already, so carry on; your client sends no session id, so call take_task with resume: true now and then to keep it.`
    : `${compare}The same time: your connection was opened anew since, so call take_task with resume: true.`;
}

export async function refuseHold(
  db: ScopedDb,
  hold: ITaskHold,
  taskKey: string,
  actor: HoldActor,
  undone = "changed"
): Promise<HoldRefusal> {
  const shown = (await shownHold(db, hold))!;
  const by = actor.kind === "connection" ? `${actor.client} of user ${actor.user}` : actor.kind;
  console.warn(`${taskKey} not ${undone} by ${by}: held by @${shown.user?.username ?? "?"} through ${hold.client} since ${shown.since}`);
  const person = shown.user ? `${echo(shown.user.fullName || shown.user.username)} (@${shown.user.username})` : "a deleted user";
  return {
    ok: false,
    error: `${taskKey} is held by ${person} through ${hold.client} since ${utc(hold.takenAt)}, so it was not ${undone}. ${whatNext(hold, actor)}`,
    status: 409,
    holdConflict: shown,
  };
}

async function mayStillWorkOn(db: ScopedDb, user: IUser, projectId: string): Promise<boolean> {
  const permissions = await permissionsIn(db, user, projectId);
  return permissions.includes("task.move") || TAKES_ASSIGNMENTS.some((p) => permissions.includes(p));
}

/**
 * Every call of an agent session keeps what it holds, reads included: an agent writing code says
 * nothing to the board for long. A connection with no session id renews only by taking again, since
 * any other use of the same token would keep an abandoned task held for ever.
 */
export async function renewHolds(db: ScopedDb, user: IUser): Promise<void> {
  if (!user.agentSession) return;
  const now = new Date();
  const due = { "hold.sessionHash": user.agentSession, "hold.renewedAt": { $lt: new Date(now.getTime() - RENEW_AFTER_MS) } };
  try {
    const held = await db.Task.find(due).select("project").lean();
    for (const project of new Set(held.map((t) => String(t.project)))) {
      // Somebody taken off one board and still at work on another keeps nothing on the first
      if (!(await mayStillWorkOn(db, user, project))) continue;
      await db.Task.updateMany({ ...due, project }, { $set: { "hold.renewedAt": now } }, { timestamps: false });
    }
  } catch (err) {
    console.warn("Failed to renew an agent session's hold:", err);
  }
}
