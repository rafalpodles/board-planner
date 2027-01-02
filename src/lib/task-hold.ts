import { Types } from "mongoose";
import type { ApiTaskHold, ITaskHold, ITaskHoldTakenBack, IUser, RuleConflict, RunConflict } from "@/types";
import type { ScopedDb } from "@/lib/db-scope";
import { provenanceOfRequest } from "@/lib/activity-source";
import { raiseBoardVersion } from "@/lib/board-version";
import { judgeRules, NO_RULES, type RuleBoard, type RuledTask, type RuleVerdict } from "@/lib/column-rules";
import { roleOf } from "@/lib/columns";
import { echo } from "@/lib/echo";
import { stripControlCharacters } from "@/lib/identifiers";
import { SESSION_QUIET_MS } from "@/lib/run-state";
import { taskVerdict } from "@/lib/task-permission";

export const HOLD_LEASE_MS = 2 * 60 * 60 * 1000;
// A tool call makes several requests, and a hold this fresh needs no second write
const RENEW_AFTER_MS = 60 * 1000;
// Long enough for an agent that works through a day without a word, and then the task is anybody's again
const TAKEN_BACK_MS = 24 * 60 * 60 * 1000;

/** What a service reads to judge a hold. Never the projection of a task that is answered with. */
export const WITH_HOLD = "+hold +hold.sessionHash +hold.credentialHash +holdTakenBack +holdTakenBack.sessionHash +holdTakenBack.credentialHash";
/** The same for a read that lists its fields */
export const HOLD_PATHS = "hold.user hold.client hold.takenAt hold.renewedAt hold.question hold.from hold.sessionHash hold.credentialHash";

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

type Held = { hold?: ITaskHold | null; holdTakenBack?: ITaskHoldTakenBack | null };

const cutoff = (now: Date) => new Date(now.getTime() - HOLD_LEASE_MS);

export function liveHold(task: Held, now = new Date()): ITaskHold | null {
  const hold = task.hold;
  return hold?.renewedAt && (hold.question || hold.renewedAt >= cutoff(now)) ? hold : null;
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
  const live = [{ "hold.renewedAt": { $gte: cutoff(now) } }, { "hold.question": { $ne: null } }];
  if (actor.kind === "unattended") return { $nor: live };
  return {
    $nor: live.flatMap((clause) => [
      { ...clause, "hold.credentialHash": { $ne: actor.credential } },
      { ...clause, "hold.sessionHash": { $ne: actor.session } },
    ]),
  };
}

export const takenFromThis = (back: ITaskHoldTakenBack, actor: HoldActor): boolean =>
  actor.kind === "connection" && back.credentialHash === actor.credential && (back.sessionHash ?? null) === actor.session;

/**
 * The take-back that stops this writer, or null: of its very session, or once of any other session of
 * the same connection, since an agent that reconnected before it was told cannot be told apart from a new one
 */
export function takenBackFrom(task: Held, actor: HoldActor, now = new Date()): ITaskHoldTakenBack | null {
  const back = task.holdTakenBack;
  if (actor.kind !== "connection" || !back || back.at < new Date(now.getTime() - TAKEN_BACK_MS)) return null;
  return takenFromThis(back, actor) || (back.credentialHash === actor.credential && !back.toldAnother) ? back : null;
}

const takenBackClause = (actor: Connection, now: Date) => ({
  "holdTakenBack.credentialHash": actor.credential,
  "holdTakenBack.at": { $gte: new Date(now.getTime() - TAKEN_BACK_MS) },
  $or: [{ "holdTakenBack.sessionHash": actor.session }, { "holdTakenBack.toldAnother": { $ne: true } }],
});

interface HoldableTask extends Held, RuledTask {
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

type Board = RuleBoard | null | undefined;

export interface HoldVerdict {
  /** Whether this write is one a hold guards at all: then the filter below goes into it */
  guarded: boolean;
  conflict: ITaskHold | null;
  /**
   * Older installed skills start a task by moving it, so over MCP such a move is a take, unless the
   * task is somebody else's: a lead's agent moving a card must not lock out the person it belongs to
   */
  takes: ITaskHold | null;
  /** What this session has once it has started the task */
  holds: ITaskHold | null;
  /** Or whose the task is instead, "" for nobody, when it was started and not taken */
  leftTo: string | null;
  /** Goes into the write as an unset of `hold` */
  ends: boolean;
  filter: Record<string, unknown>;
  assignment: Assignment | null;
  /** What the column entered asks for; what it rested on is in `filter` already */
  rules: RuleVerdict;
}

/**
 * The one check every status, assignee or agent write on a single task goes through: what an agent
 * session's hold says of it, and the rules of the column it moves the task into (BP-1253). The two are
 * separate questions, and the caller refuses each in its own words.
 *
 * A hold is true only while the task is its user's, in an active column. So a permitted write that
 * takes the task out of there or gives it to anybody else ends it, and any other one drops a hold
 * that has run out, which a late call of its session would otherwise revive.
 *
 * `assignee` and `agent` are the values that change, "" for nobody; one that does not is left out.
 * `named` is an assignee sent back unchanged: an agent naming one over MCP means it, a form does not.
 * `category` and `checklist` are what the same write sets, since a rule is judged by what it leaves.
 */
export function judgeHold(
  task: HoldableTask,
  write: { status?: string; assignee?: string; agent?: string; named?: string } & Pick<RuledTask, "category" | "checklist">,
  actor: HoldActor,
  board: Board,
  now = new Date()
): HoldVerdict {
  const leaves = write.status !== undefined && write.status !== task.status;
  const active = write.status !== undefined && roleOf(board, write.status) === "active";
  const overMcp = actor.kind === "connection" && actor.overMcp;
  const live = liveHold(task, now);
  const starts = active && overMcp;
  const holder = idOf(task.hold?.user);
  const namesAnother = overMcp && !!holder && !!write.named && write.named !== holder && !heldAgainst(task, actor, now);
  const guarded = leaves || starts || namesAnother || write.assignee !== undefined || write.agent !== undefined;
  const mine = !!live && isHolder(live, actor);
  // Two agents on a connection that sends no session id look the same, so the second start is refused
  const indistinct = starts && !leaves && mine && !live.sessionHash;
  const role = write.status === undefined ? null : roleOf(board, write.status);
  const owner = write.assignee ?? idOf(task.assignee);
  const own = actor.kind === "connection" && (owner === actor.user || (!owner && write.assignee === undefined));
  const givesAway = namesAnother || (write.assignee !== undefined && (!write.assignee || write.assignee !== holder));
  const takes = starts && !mine && own ? newHold(task, actor, now) : null;
  const ends = !takes && ((leaves && !active) || givesAway || (guarded && !!task.hold && !live));
  const holds = takes ?? (starts && mine && !ends ? live : null);
  const free = guarded ? notHeldAgainst(takes ? UNATTENDED : actor, now) : {};
  const requeues = leaves && (role === "approved" || role === "backlog");
  // Somebody dragging a card days after the session went quiet is not giving its work back
  const restores = requeues && (!!live || actor.kind !== "person");
  const rules = leaves ? rulesEntering(task, write, board, actor) : NO_RULES;

  return {
    guarded,
    conflict: guarded ? (indistinct ? live : heldAgainst(task, actor, now)) : null,
    takes,
    holds,
    leftTo: starts && !holds ? owner : null,
    ends,
    filter: {
      ...free,
      ...(guarded && actor.kind === "connection" ? { $nor: [...(free.$nor as object[]), takenBackClause(actor, now)] } : {}),
      ...(leaves || starts ? { status: task.status } : {}),
      // Whose the task is decided the take, and that nobody held it any more decided the drop
      ...(takes ? { assignee: objectId(task.assignee) } : {}),
      ...(actor.kind === "person" && guarded && !live ? { "hold.renewedAt": task.hold?.renewedAt ?? null } : {}),
      ...rules.filter,
    },
    assignment: restores ? givenBack(task, actor) : null,
    rules,
  };
}

function rulesEntering(task: HoldableTask, write: { status?: string } & Pick<RuledTask, "category" | "checklist">, board: Board, actor: HoldActor): RuleVerdict {
  const ruled = {
    category: write.category ?? task.category,
    checklist: write.checklist ?? task.checklist,
    linkedPRs: task.linkedPRs,
    confirmed: task.confirmed,
    doubted: task.doubted,
    asked: task.asked,
    approvals: task.approvals,
  };
  const verdict = judgeRules(board, write.status!, ruled, { byPerson: actor.kind === "person" });
  // What the write itself sets is not there yet to be matched. A rule that was not met leaves nothing to pin:
  // the write goes ahead only past the rules
  const filter = Object.fromEntries(
    Object.entries(verdict.filter).filter(([field]) => verdict.missing.length === 0 && !(field in write && write[field as keyof typeof write] !== undefined))
  );
  return { ...verdict, filter };
}

// To the millisecond, as `since` in an answer: an agent compares the two
const utc = (at: Date) => `${new Date(at).toISOString()} (UTC)`;

// Enough to tell a person's few sessions apart, and no key: the hash it is cut from is never in an answer
const sessionLabel = (hash: string) => hash.slice(0, 4);

export function toApiHold(
  hold: ITaskHold | null | undefined,
  user: { username?: string; fullName?: string } | null
): ApiTaskHold | undefined {
  if (!hold) return undefined;
  return {
    user: user?.username ? { username: user.username, fullName: user.fullName ?? "" } : null,
    client: hold.client,
    ...(hold.sessionHash ? { session: sessionLabel(hold.sessionHash) } : {}),
    since: new Date(hold.takenAt).toISOString(),
    renewedAt: new Date(hold.renewedAt).toISOString(),
    expiresAt: hold.question ? null : new Date(new Date(hold.renewedAt).getTime() + HOLD_LEASE_MS).toISOString(),
    quiet: Date.now() - new Date(hold.renewedAt).getTime() > SESSION_QUIET_MS,
    over: !liveHold({ hold }),
  };
}

export async function shownHold(db: ScopedDb, hold: ITaskHold | null | undefined): Promise<ApiTaskHold | undefined> {
  if (!hold) return undefined;
  return toApiHold(hold, await db.User.findById(hold.user, "username fullName").lean());
}

const personNamed = (user: { username: string; fullName?: string }) => `${echo(user.fullName || user.username)} (@${user.username})`;

/** What an agent that started a task by moving it is told beside the task: what it holds, or that it holds nothing */
export async function startAnswer(
  db: ScopedDb,
  { holds, leftTo }: HoldVerdict,
  taskKey: string
): Promise<{ hold?: ApiTaskHold; notice?: string }> {
  if (holds) return { hold: await shownHold(db, holds) };
  if (leftTo === null) return {};
  const owner = leftTo ? await db.User.findById(leftTo, "username fullName").lean() : null;
  const whose = owner ? personNamed(owner) : leftTo ? "a deleted user" : "nobody";
  return {
    notice: `${taskKey} is assigned to ${whose}, so nothing holds it for this session. If you moved it for them, nothing more is needed. To work on it yourself, call take_task: assigning it to yourself does not hold it.`,
  };
}

export const heldBeside = ({ hold, notice }: { hold?: ApiTaskHold; notice?: string }) => ({
  ...(hold ? { hold } : {}),
  ...(notice ? { notice } : {}),
});

/** A refusal as a route answers it: who holds the task travels beside the sentence, for a screen to use */
export function refusalBody(refusal: { error: string; runConflict?: RunConflict; holdConflict?: ApiTaskHold; ruleConflict?: RuleConflict }) {
  const { error, runConflict, holdConflict, ruleConflict } = refusal;
  return {
    error,
    ...(runConflict ? { runConflict } : {}),
    ...(holdConflict ? { holdConflict } : {}),
    ...(ruleConflict ? { reason: "column_rules" as const, ruleConflict } : {}),
  };
}

export interface HoldRefusal {
  ok: false;
  error: string;
  status: 409;
  holdConflict: ApiTaskHold;
}

/** What a session reads once a person took its task back. From then on it may take it again, on purpose */
export async function refuseTakenBack(db: ScopedDb, taskId: string, back: ITaskHoldTakenBack, actor: HoldActor, taskKey: string, undone: string) {
  const fromThis = takenFromThis(back, actor);
  const by = await db.User.findById(back.by, "username fullName").lean();
  await db.Task.updateOne({ _id: taskId, "holdTakenBack.at": back.at }, { $set: { [fromThis ? "holdTakenBack.told" : "holdTakenBack.toldAnother"]: true } }, { timestamps: false });
  console.warn(`${taskKey} not ${undone}: @${by?.username ?? "?"} took it back from ${fromThis ? "this session" : "another session of this connection"}`);
  if (!fromThis) {
    return {
      ok: false as const,
      error: `${by ? personNamed(by) : "A person"} took ${taskKey} back from another session of your connection at ${utc(back.at)}, so it was not ${undone}. If you worked on it before a reconnect, that was you: stop working on it and say so to the person you work for. If not, and you were asked for this task, send the same call again; if you were picking, take another.`,
      status: 409,
    };
  }
  return {
    ok: false as const,
    error: `${by ? personNamed(by) : "A person"} took ${taskKey} back from this session at ${utc(back.at)}, so it was not ${undone} and it is no longer yours. Stop working on it and say so to the person you work for. Call take_task again only if they ask you to go on.`,
    status: 409,
  };
}

/** The hold a person saw and took back is no longer the one the task has */
export async function refuseOtherHold(db: ScopedDb, hold: ITaskHold, taskKey: string): Promise<HoldRefusal> {
  const shown = (await shownHold(db, hold))!;
  const person = shown.user ? personNamed(shown.user) : "a deleted user";
  return {
    ok: false,
    error: `${taskKey} was not taken back: the hold on it is no longer the one this page showed. ${person} has held it through ${hold.client} since ${utc(hold.takenAt)}.`,
    status: 409,
    holdConflict: shown,
  };
}

/** Only a person moves a done task again once a person took it back: the agent would be sent from one tool to the other */
export async function refuseReopening(db: ScopedDb, back: ITaskHoldTakenBack, taskKey: string): Promise<string> {
  const by = await db.User.findById(back.by, "username fullName").lean();
  return `${by ? personNamed(by) : "A person"} took ${taskKey} back from this session and it is in a done column, so it was not taken. Stop working on it. If it needs more work, a person has to move it out of that column in the app first; say so to the person you work for.`;
}

/** An agent asked for one task by name must not come back with a different one */
export const OR_ANOTHER = "If you were asked for this one, say so and stop; if you were picking, take another.";

/** An agent cannot see its session id, so the time it took the task is all it can tell itself by */
function whatNext(hold: ITaskHold, actor: HoldActor): string {
  if (actor.kind !== "connection") {
    if (hold.question) return "It stays held until a person answers or takes it back in the app.";
    return "It is free again when that session gives it back, moves it on, or is silent for 2 hours; a person can move it in the app.";
  }
  if (hold.credentialHash !== actor.credential) {
    return `Leave it. ${OR_ANOTHER} If you were working on it before, your hold ended and this session has it now, so stop.`;
  }
  const compare =
    "That is your own connection, so compare that time with the latest hold.since you were given, by take_task, by a resume or by moving the task. " +
    `Later than that, or you never had one: another agent has it now, so stop working on it, and if you were asked for this one, say so; if you were picking, take another. `;
  return isHolder(hold, actor)
    ? `${compare}The same time: you have it already, so carry on; your client sends no session id, so to keep it read the task now and then and, while its hold.since is still that time, call take_task with resume: true.`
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
  const person = shown.user ? personNamed(shown.user) : "a deleted user";
  return {
    ok: false,
    error: `${taskKey} is held by ${person} through ${hold.client} since ${utc(hold.takenAt)}${hold.question ? " and waits for a person's answer" : ""}, so it was not ${undone}. ${whatNext(hold, actor)}`,
    status: 409,
    holdConflict: shown,
  };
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
    for (const { _id, project, hold } of await db.Task.find(due).select("project hold.renewedAt").lean()) {
      // Somebody taken off one board and still at work on another keeps nothing on the first
      if ((await taskVerdict(db, user, String(project), String(_id), "move")).kind !== "allowed") continue;
      const { matchedCount } = await db.Task.updateOne({ ...due, _id }, { $set: { "hold.renewedAt": now } }, { timestamps: false });
      const wasQuiet = !!hold && now.getTime() - hold.renewedAt.getTime() > SESSION_QUIET_MS;
      if (matchedCount > 0 && wasQuiet) await raiseBoardVersion(db, project);
    }
  } catch (err) {
    console.warn("Failed to renew an agent session's hold:", err);
  }
}
