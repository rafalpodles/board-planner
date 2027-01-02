import { parseBoardRules } from "./board-rules.js";
import { capabilityHeaders } from "./capabilities.js";
import { existsSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { Bootstrap } from "./config.js";
import { OBJECT_ID, PR_URL_EXACT } from "./delivery.js";
import type { JournalBatch } from "./journal.js";
import { Identity, loadIdentity, PROTOCOL_VERSION, Store } from "./registration.js";
import { parseLibrarySkills } from "./library-skills.js";
import { RunRecord } from "./run-record.js";
import { parseStops, RunStop } from "./run-stops.js";
import { AgentSnapshot, ClaimedTask, FailedCheck, LastQuestion, NamedFile, PickedComment, SnapshotEntry, TaskContext, TaskPlan } from "./types.js";

type Fetch = typeof globalThis.fetch;

const NOT_REGISTERED_MESSAGE = "this worker is not registered; see worker/README.md";

export interface StatusIds {
  approved: string;
  review: string;
  done: string;
}

// What the run is doing, addressed by the task and the run that holds it. `seq` is not here: the
// client stamps it as the call is made, so ordering follows the order events were reported rather
// than the order the network happened to deliver them in.
export interface PhaseEvent {
  taskId: string;
  runId: string;
  phase: string;
}

// An agent this machine will not claim for, with the gates it had when a project's own commands
// stopped it. The server judges those, since this machine sees an agent only by claiming a task.
const AGENTS_HELD_HEADER = "x-agents-held";

// Null for a board that says nothing, or something unreadable: no hold is dropped on either
function agentIdsIn(header: string | null): string[] | null {
  if (header === null) return null;
  try {
    const parsed: unknown = JSON.parse(header);
    return Array.isArray(parsed) && parsed.every((id) => typeof id === "string") ? parsed : null;
  } catch {
    return null;
  }
}

// The gates that run the project's own commands in the checkout (BP-1164)
export const COMMAND_GATES = ["build", "test-run"];
const GATES_STEPPED_OVER_HEADER = "x-gates-stepped-over";

// A board that names fewer gates than were sent does not know the rest, and hands their agents out
function steppedOverAll(header: string | null, gates: string[]): boolean {
  if (header === null) return false;
  try {
    const named: unknown = JSON.parse(header);
    return Array.isArray(named) && gates.every((gate) => named.includes(gate));
  } catch {
    return false;
  }
}

/** Gates this machine's checkout cannot run, and what to do when the board's answer shows it did not step over them. */
export interface UnrunnableGates {
  gates: string[];
  ignored: () => void;
}

export interface HeldAgent {
  agentId: string;
  gates: string[];
}

export interface StatusOptions {
  refundAttempt?: boolean;
  /** The board gives the attempt back for a task's first few questions; one from before BP-1266 ignores it */
  endedWithQuestion?: boolean;
  from?: string;
  fromRun?: string;
}

export interface ApiClient {
  /** `onStillHeld` hears which of `heldAgents` the board still steps over; a board older than that says nothing. */
  claim(
    projectId: string,
    runId: string,
    heldAgents?: HeldAgent[],
    onStillHeld?: (agentIds: string[]) => void,
    unrunnable?: UnrunnableGates
  ): Promise<ClaimedTask | null>;
  setStatus(projectId: string, taskId: string, status: string, options?: StatusOptions): Promise<void>;
  comment(projectId: string, taskId: string, body: string, options?: CommentOptions): Promise<void>;
  release(projectId: string, taskId: string, options?: { refund?: boolean; stoppedRun?: string }): Promise<void>;
  statusIds(projectId: string): Promise<StatusIds>;
  /**
   * The board's columns, each with the role automation keys on. The ids alone were enough while
   * the only question was "does this id still exist"; a run also has to know that the column it
   * will deliver INTO still carries the role it was resolved for (BP-381).
   */
  boardColumns(projectId: string): Promise<BoardColumnRole[]>;
  // `applied` is the server's answer to "did this land": false when it wrote nothing, because the
  // run no longer holds the task or a newer event got there first
  postEvent(event: PhaseEvent): Promise<{ applied: boolean; stops?: RunStop[] }>;
  /** Entries of a run's journal. `full` is the board taking no more for that run. */
  postJournal(batch: JournalBatch, signal: AbortSignal): Promise<{ full: boolean }>;
  /** What a run leaves behind once execution.runId is cleared and nothing else remembers it. */
  postRun(projectId: string, record: RunRecord): Promise<void>;
  /**
   * The refused change, offered to a person. Not on a project path, deliberately:
   * `withProjectAccessOrWorker` falls through to project access when no worker header is present,
   * so a project route would let any member post a record marked acceptable and then accept it.
   */
  createDecision(record: DecisionRequest): Promise<void>;
  /** The question a run ended with, which also moves the task to review and ends the run. */
  askQuestion(request: QuestionRequest | PlanRequest): Promise<void>;
  /** What came of the verdict. Only the machine holding the record may say. */
  settleDecision(settlement: DecisionSettlement): Promise<void>;
  /** What the board says of CI on a pull request this machine delivered, and with `start` the round that corrects it. */
  ci(delivered: { taskId: string; runId: string; pullRequest: string; head: string }, start?: string[]): Promise<CiAnswer>;
  /** A file the claimed task names, while this run holds it. The body is unread and of any size. */
  picture(task: Pick<ClaimedTask, "projectId" | "taskId" | "runId">, fileId: string, signal: AbortSignal): Promise<Response>;
}

export interface CommentOptions {
  /** The question follows and is announced by itself, so this comment is not; an older board ignores it */
  repeatsQuestion?: boolean;
}

export interface QuestionRequest {
  kind: "question";
  taskId: string;
  runId: string;
  question: string;
  reason: string;
  options: string[];
  recommended: string;
  step: string;
  stepName: string;
  stepIndex: number | null;
  /** This machine can go on from what the run had done; an older board ignores it */
  workKept: boolean;
}

export interface PlanRequest {
  kind: "plan";
  taskId: string;
  runId: string;
  question: string;
  basis: string;
  step: string;
  stepName: string;
  stepIndex: number | null;
}

export interface DecisionRequest {
  taskId: string;
  runId: string;
  gate: string;
  // No counts: the route derives them from the lists it actually stores, after discarding the
  // entries that are not paths. A count sent alongside would be a second source for one fact, and
  // the one the panel renders as "how much am I consenting to".
  files: string[];
  protectedFiles: string[];
  patch: string;
  patchTruncated: boolean;
  patchSha256: string;
  commit: string;
  taskKey: string;
  title: string;
  acceptable: boolean;
  unacceptableReason: string;
}

export interface DecisionSettlement {
  taskId: string;
  state: "delivered" | "refused" | "failed" | "discarded";
  prUrl?: string;
  error?: string;
  attempts?: number;
}

// A task key is server-controlled text that the worker turns into a directory name under its own
// worktree root and into a positional git argument. Refused here rather than sanitised: a key this
// worker cannot name safely is one it must not run under some other name nobody chose.
const SAFE_TASK_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]*-\d+$/;

function isSafeTaskKey(taskKey: string): boolean {
  return SAFE_TASK_KEY.test(taskKey);
}

interface RawTask {
  _id: string;
  project?: unknown;
  taskNumber: number;
  title: string;
  description: string;
  checklist?: Array<{ text?: unknown }>;
  execution?: { attempts?: number; runId?: unknown };
  agent?: unknown;
  previousRejectionReason?: unknown;
  lastQuestion?: unknown;
  answeredBefore?: unknown;
  sentBack?: unknown;
  taskContext?: unknown;
  namedFiles?: unknown;
  plan?: unknown;
  boardRules?: unknown;
}

function momentOf(value: unknown): string {
  const moment = new Date(typeof value === "string" ? value : NaN);
  return Number.isNaN(moment.valueOf()) ? "" : moment.toISOString();
}

// Kept where it cannot be read: a run that took it for absent would start over from base
function parseSentBack(value: unknown): ClaimedTask["sentBack"] {
  if (value === undefined || value === null) return null;
  const { pullRequest: named, accepted, round } = (typeof value === "object" ? value : {}) as Record<string, unknown>;
  const commits = Array.isArray(accepted) ? accepted.filter((each): each is string => typeof each === "string" && OBJECT_ID.test(each)) : [];
  return { pullRequest: typeof named === "string" && PR_URL_EXACT.test(named) ? named : "", ...(commits.length > 0 ? { accepted: commits } : {}), ...(round ? { round: parseRound(round) } : {}) };
}

function parseFailedCheck(value: unknown): FailedCheck | null {
  const { name, url, job } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  if (typeof name !== "string" || !name) return null;
  return { name, url: typeof url === "string" ? url : null, job: Number.isSafeInteger(job) && (job as number) > 0 ? (job as number) : null };
}

// An unreadable head is kept empty, which no pull request is at, so that run does not start
function parseRound(value: unknown): { head: string; failed: FailedCheck[] } {
  const { head, failed } = (typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    head: typeof head === "string" && OBJECT_ID.test(head) ? head : "",
    failed: (Array.isArray(failed) ? failed : []).map(parseFailedCheck).filter((check) => check !== null),
  };
}

const WHY_NOT_CARRIED_OUT = ["rejected", "outdated", "finished", "unanswered"] as const;

// A plan that cannot be read is not approved: the run then writes a new one and a person reads it
function parsePlan(value: unknown): TaskPlan | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  const written = (entry: unknown) => {
    const plan = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const text = (field: unknown) => (typeof field === "string" ? field : "");
    return text(plan.text).trim() ? { text: text(plan.text), remarks: text(plan.remarks), by: text(plan.by), username: text(plan.username), why: plan.why } : null;
  };
  const approved = written(raw.approved);
  const previous = written(raw.previous);
  const why = WHY_NOT_CARRIED_OUT.find((known) => known === previous?.why);
  return {
    basis: typeof raw.basis === "string" ? raw.basis : "",
    approved: approved && { text: approved.text, remarks: approved.remarks, by: approved.by, username: approved.username, at: momentOf((raw.approved as Record<string, unknown>).at) },
    previous: previous && why ? { text: previous.text, remarks: previous.remarks, by: previous.by, why } : null,
  };
}

function parsePicked(value: unknown): PickedComment[] {
  return entriesOf(value).flatMap(({ author, bot, place, resolved, outdated, text, at }) =>
    typeof text === "string"
      ? [{ author: textOr(author), bot: bot === true, place: textOr(place), resolved: resolved === true, outdated: outdated === true, text, writtenAt: momentOf(at) }]
      : []
  );
}

function parseLastQuestion(value: unknown): LastQuestion | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (raw.outcome !== "blocked" && raw.outcome !== "refused") return null;
  return {
    refused: raw.outcome === "refused",
    text: typeof raw.text === "string" ? raw.text : "",
    askedAt: momentOf(raw.askedAt),
    answers: (Array.isArray(raw.comments) ? raw.comments : []).flatMap((entry: unknown) => {
      const comment = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
      if (typeof comment.body !== "string" || typeof comment.username !== "string") return [];
      return [
        {
          author: typeof comment.author === "string" ? comment.author : comment.username,
          username: comment.username,
          body: comment.body,
          writtenAt: momentOf(comment.createdAt),
          ...(Array.isArray(comment.picked) ? { picked: parsePicked(comment.picked) } : {}),
        },
      ];
    }),
    olderLeftOut: raw.olderLeftOut === true,
    ...(raw.isPlan === true ? { isPlan: true } : {}),
    ...(raw.answerNoLongerCounts === true ? { answerNoLongerCounts: true } : {}),
    ...(typeof raw.runId === "string" && raw.runId ? { runId: raw.runId } : {}),
    ...(raw.workKept === true ? { workKept: true } : {}),
    ...(raw.sentBack === true ? { sentBack: true } : {}),
  };
}

function entriesOf(value: unknown): Record<string, unknown>[] {
  return (Array.isArray(value) ? value : []).filter((entry) => typeof entry === "object" && entry !== null);
}

const textOr = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);

function parseTaskContext(value: unknown): TaskContext | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  const epic = entriesOf([raw.epic]).find((entry) => isSafeTaskKey(textOr(entry.key)));
  return {
    fields: entriesOf(raw.fields).flatMap(({ name, value: held }) =>
      typeof name === "string" && typeof held === "string" ? [{ name, value: held }] : []
    ),
    epic: epic
      ? { key: textOr(epic.key), title: textOr(epic.title), status: textOr(epic.status), description: textOr(epic.description), descriptionCut: epic.descriptionCut === true }
      : null,
    links: entriesOf(raw.links).flatMap((link) =>
      isSafeTaskKey(textOr(link.key))
        ? [{ key: textOr(link.key), kind: textOr(link.kind), title: typeof link.title === "string" ? link.title : null, status: textOr(link.status) }]
        : []
    ),
  };
}

const FILE_ID = /^[0-9a-f]{24}$/;
const FILE_SOURCES: NamedFile["from"][] = ["description", "criteria", "comment"];

function parseNamedFiles(value: unknown): ClaimedTask["namedFiles"] {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  return {
    files: entriesOf(raw.files).flatMap((file) => {
      const from = FILE_SOURCES.find((source) => source === file.from);
      // It becomes part of an address and of a prompt
      if (!from || !FILE_ID.test(textOr(file.fileId))) return [];
      const writtenAt = new Date(textOr(file.writtenAt));
      return [
        {
          fileId: textOr(file.fileId),
          from,
          ...(typeof file.author === "string" ? { author: file.author } : {}),
          ...(Number.isNaN(writtenAt.valueOf()) ? {} : { writtenAt: writtenAt.toISOString() }),
        },
      ];
    }),
    more: raw.more === true,
  };
}

function parseEntry(value: unknown): SnapshotEntry | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  const key = typeof raw.key === "string" ? raw.key : "";
  const kind = raw.kind === "step" || raw.kind === "gate" ? raw.kind : null;
  if (!key || !kind) return null;

  const params: Record<string, string> = {};
  if (typeof raw.params === "object" && raw.params !== null) {
    for (const [name, value] of Object.entries(raw.params as Record<string, unknown>)) {
      if (typeof value === "string") params[name] = value;
    }
  }

  return {
    key,
    kind,
    name: typeof raw.name === "string" ? raw.name : key,
    prompt: typeof raw.prompt === "string" ? raw.prompt : "",
    capability: raw.capability === "edit" || raw.capability === "plan" ? raw.capability : "read-only",
    // A server older than BP-987 names none, and every step was Claude Code
    provider: typeof raw.provider === "string" && raw.provider ? raw.provider : "claude",
    model: typeof raw.model === "string" ? raw.model : "",
    fallbackModel: typeof raw.fallbackModel === "string" ? raw.fallbackModel : "",
    deterministic: raw.deterministic === true,
    gateKind: typeof raw.gateKind === "string" ? raw.gateKind : "",
    params,
  };
}

// A malformed entry fails the whole snapshot rather than being dropped: dropping one runs a shorter
// agent than the one somebody composed, and a missing check looks exactly like a check that passed.
function parseAgent(value: unknown): AgentSnapshot | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.sequence) || raw.sequence.length === 0) return null;

  const sequence = raw.sequence.map(parseEntry);
  if (sequence.some((entry) => entry === null)) return null;

  return {
    agentId: typeof raw.agentId === "string" ? raw.agentId : "",
    name: typeof raw.name === "string" ? raw.name : "",
    sequence: sequence as SnapshotEntry[],
    skills: parseLibrarySkills(raw.skills),
    ...(raw.followUp === true ? { followUp: true } : {}),
  };
}

/** What a caller outside this module needs of a column: which one it is, and what it means. */
export interface BoardColumnRole {
  id: string;
  role: string;
}

interface BoardColumn extends BoardColumnRole {
  order: number;
  triggersPmReview: boolean;
}

// The board the server itself falls back to for a project stored with no columns of its own
const SEEDED_BOARD: BoardColumn[] = [
  { id: "planned", role: "backlog", order: 0, triggersPmReview: false },
  { id: "todo", role: "approved", order: 1, triggersPmReview: false },
  { id: "in_progress", role: "active", order: 2, triggersPmReview: false },
  { id: "in_review", role: "review", order: 3, triggersPmReview: false },
  { id: "needs_human_review", role: "review", order: 4, triggersPmReview: true },
  { id: "ready_to_test", role: "review", order: 5, triggersPmReview: false },
  { id: "done", role: "done", order: 6, triggersPmReview: false },
];

function statusIdsFrom(columns: BoardColumn[]): StatusIds {
  const withRole = (role: string) => columns.filter((column) => column.role === role);
  const review = withRole("review");
  return {
    approved: withRole("approved")[0]?.id ?? "",
    review: (review.find((column) => column.triggersPmReview) ?? review[0])?.id ?? "",
    done: withRole("done")[0]?.id ?? "",
  };
}

// The status kept on the error rather than flattened into its message, so a caller can act on one
// answer without parsing text
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly detail: string
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export type FailedOnCommit = FailedCheck & { blocks: boolean; cancelled: boolean; onBase: boolean };

export type CiAnswer =
  | { state: "over"; why: string }
  | { state: "wait" }
  | { state: "green" }
  | { state: "red"; base: string; failed: FailedOnCommit[]; round: number; of: number }
  | { state: "started"; round: number; of: number };

/** One that cannot be read says nothing yet. */
function parseCiAnswer(value: unknown): CiAnswer {
  const raw = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const [round, of] = [raw.round, raw.of].map((each) => (Number.isSafeInteger(each) ? (each as number) : 0));
  if (raw.state === "over") return { state: "over", why: textOr(raw.why) };
  if (raw.state === "green") return { state: "green" };
  if (round < 1 || of < 1) return { state: "wait" };
  if (raw.state === "started") return { state: "started", round, of };
  if (raw.state !== "red") return { state: "wait" };
  const failed = entriesOf(raw.failed).flatMap((each) => {
    const check = parseFailedCheck(each);
    return check ? [{ ...check, blocks: each.blocks === true, cancelled: each.cancelled === true, onBase: each.onBase === true }] : [];
  });
  return failed.length > 0 ? { state: "red", base: textOr(raw.base), failed, round, of } : { state: "wait" };
}

// The board refused the claim as a whole — nothing wrong with the queue or with this machine — in
// the server's own words. The loop says it once and the menubar shows it, instead of a failed
// cycle being logged on every poll (BP-512).
export class ClaimRefused extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "ClaimRefused";
  }
}

const UNREADABLE_RULES = "this worker cannot read the board's rules; update the worker";

// One line, bounded: the reason goes into the log and onto the menubar as the server wrote it
const MAX_REASON_CHARS = 300;

export function reasonIn(detail: string): string {
  let reason = "";
  try {
    const body = JSON.parse(detail) as { error?: unknown };
    if (typeof body.error === "string") reason = body.error;
  } catch {
    // not JSON — a proxy's page, say; the raw text is the best there is
    reason = detail;
  }
  reason = reason.replace(/\s+/g, " ").trim().slice(0, MAX_REASON_CHARS);
  return reason || "the board refused the claim without saying why";
}

// Only an explicit `false` is a refusal. The caller ends the run on one, so a body that will not
// parse — a proxy's error page, a server that predates the field — must not read as one.
async function eventAnswer(response: Response): Promise<{ applied: boolean; stops?: RunStop[] }> {
  try {
    const body = (await response.json()) as { applied?: unknown; stops?: unknown };
    const stops = parseStops(body.stops);
    return { applied: body.applied !== false, ...(stops.length > 0 ? { stops } : {}) };
  } catch {
    return { applied: true };
  }
}

function toColumn(value: unknown): BoardColumn | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || typeof raw.role !== "string") return null;
  return {
    id: raw.id,
    role: raw.role,
    order: typeof raw.order === "number" ? raw.order : 0,
    triggersPmReview: raw.triggersPmReview === true,
  };
}

// The claim credential lives at <stateDir>/worker.json, written by registration.ts. Read fresh on
// every worker-credentialed call rather than cached at construction time, so a credential that
// registration.ts refreshes (first registration, or re-registration after a 401) takes effect on
// the very next call without restarting the process.
//
// Same mode discipline as config.ts's readSecretFile and repos.ts's createAllowlistReader: a copy
// readable by group or others is refused, not silently trusted. writeFileSync's mode option only
// applies at file creation, so an existing loose file would otherwise stay loose forever.
function fileIdentityReader(stateDir: string): Pick<Store, "read"> {
  const path = join(stateDir, "worker.json");
  return {
    read: () => {
      if (!existsSync(path)) return "";
      const { mode } = statSync(path);
      if (mode & 0o077) {
        throw new Error(
          `${path} is readable by group or others (mode ${(mode & 0o777).toString(8)}); run chmod 600 on it`
        );
      }
      return readFileSync(path, "utf8");
    },
  };
}

// A worker may hold assignments to several projects, so the base URL is no longer fixed at
// construction — it is built per call from the project the call concerns. One client is built
// once, from Bootstrap alone, before any assignment or repository is known.
export function createApiClient(
  config: Bootstrap,
  fetchImpl: Fetch = fetch,
  identitySource?: Pick<Store, "read">
): ApiClient {
  let warnedNotRegistered = false;

  function warnNotRegistered(): void {
    if (warnedNotRegistered) return;
    warnedNotRegistered = true;
    console.error(NOT_REGISTERED_MESSAGE);
  }

  function identityOrThrow(): Identity {
    const identity = loadIdentity(identitySource ?? fileIdentityReader(config.stateDir));
    if (!identity) {
      warnNotRegistered();
      throw new Error(NOT_REGISTERED_MESSAGE);
    }
    return identity;
  }

  // Path from the api root, so a call can address /api/workers/... as readily as a project
  // One credential for everything. A second, project-scoped API token cannot work here: a worker's
  // grant is recomputed every heartbeat from the checkouts it reports crossed with every enabled
  // project, while a minted token carries a list fixed at mint time. Enable a second project and
  // the claim would travel on the worker credential while the report 403s on the API one, leaving
  // the task in the active column until its lease expired — silently, to every project added.
  async function request(path: string, method: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    const identity = identityOrThrow();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${identity.credential}`,
      "X-Worker-Id": identity.workerId,
      "X-CP-Protocol": String(PROTOCOL_VERSION),
      ...capabilityHeaders(),
    };

    const response = await fetchImpl(`${config.apiBaseUrl}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      if (response.status === 401) warnNotRegistered();
      const detail = await response.text().catch(() => "");
      throw new ApiError(
        `${method} ${path} failed: ${response.status} ${detail}`,
        response.status,
        detail
      );
    }
    return response;
  }

  function send(projectId: string, path: string, method: string, body?: unknown): Promise<Response> {
    return request(`/api/projects/${projectId}${path}`, method, body);
  }

  async function readColumns(projectId: string): Promise<BoardColumn[]> {
    const body = (await (await send(projectId, "", "GET")).json()) as { columns?: unknown };
    const columns = (Array.isArray(body.columns) ? body.columns : [])
      .map(toColumn)
      .filter((column): column is BoardColumn => column !== null)
      .sort((a, b) => a.order - b.order);
    return columns.length > 0 ? columns : SEEDED_BOARD;
  }

  const projectKeys = new Map<string, string>();
  let eventSeq = 0;

  // The assignment addresses a project by its ObjectId, and the route accepts a key as readily
  // as an id — so the key a task is named by has to come from the project itself
  async function keyForTasks(projectId: string): Promise<string> {
    const cached = projectKeys.get(projectId);
    if (cached) return cached;
    try {
      const body = (await (await send(projectId, "", "GET")).json()) as { key?: unknown };
      if (typeof body.key === "string" && body.key.trim()) {
        const key = body.key.trim();
        projectKeys.set(projectId, key);
        return key;
      }
    } catch {
      // The task is claimed by the time this runs; the id used to claim it keeps it moving
    }
    return projectId;
  }

  return {
    async claim(projectId, runId, heldAgents, onStillHeld, unrunnable) {
      let response: Response;
      try {
        response = await send(projectId, "/tasks/claim", "POST", {
          runId,
          ...(heldAgents?.length ? { heldAgents } : {}),
          ...(unrunnable?.gates.length ? { cannotRunGates: unrunnable.gates } : {}),
        });
      } catch (error) {
        // 409 is the server saying the BOARD cannot claim — no column to take from or move into —
        // which is neither an empty queue nor this machine failing (BP-512)
        if (error instanceof ApiError && error.status === 409) {
          throw new ClaimRefused(reasonIn(error.detail));
        }
        throw error;
      }
      const stillHeld = heldAgents?.length ? agentIdsIn(response.headers?.get(AGENTS_HELD_HEADER) ?? null) : null;
      if (stillHeld) onStillHeld?.(stillHeld);
      if (unrunnable?.gates.length && !steppedOverAll(response.headers?.get(GATES_STEPPED_OVER_HEADER) ?? null, unrunnable.gates)) {
        unrunnable.ignored();
      }
      if (response.status === 204) return null;

      const raw = (await response.json()) as RawTask;
      const taskKey = `${await keyForTasks(projectId)}-${raw.taskNumber}`;
      if (!isSafeTaskKey(taskKey)) {
        // Handed back with the attempt charged, not refunded: no later attempt can name this key
        // either, so charging is what eventually parks the task for a human instead of claiming
        // and refusing it again on every poll.
        await send(projectId, `/tasks/${raw._id}/release`, "POST", { refund: false }).catch(
          () => {}
        );
        throw new Error(
          `refusing task key ${JSON.stringify(taskKey)}: expected a project key followed by a task number`
        );
      }

      const agent = parseAgent(raw.agent);
      if (!agent) {
        // Returning null alone would hold the task for the full EXECUTION_LEASE_MS — two hours in
        // the active column with nothing on the board to say why.
        //
        // Charged, not refunded, for the same reason the key check above charges: nothing about
        // the next poll is different, so a refund makes this task claim and release itself every
        // thirty seconds for good — at the head of the column, where every other claimable task on
        // the project waits behind it. The server's own claim route made the same correction
        // (BP-358). What reaches here is an agent this worker cannot parse — a block kind it does
        // not know, which is version skew between a machine and the server it polls — and that
        // needs a person, which is what spending the attempts eventually gets.
        await send(projectId, `/tasks/${raw._id}/release`, "POST", { refund: false }).catch(
          () => {}
        );
        return null;
      }

      const boardRules = parseBoardRules(raw.boardRules);
      if (!boardRules) {
        // Charged, as above: the next poll would be told the same
        await send(projectId, `/tasks/${raw._id}/release`, "POST", { refund: false }).catch(() => {});
        throw new ClaimRefused(UNREADABLE_RULES);
      }

      return {
        taskId: raw._id,
        agent,
        projectId: typeof raw.project === "string" && raw.project ? raw.project : projectId,
        taskKey,
        taskNumber: raw.taskNumber,
        title: raw.title,
        description: raw.description,
        acceptanceCriteria: (raw.checklist ?? [])
          .filter((item): item is { text: string } => typeof item.text === "string")
          .map((item) => item.text),
        attempts: raw.execution?.attempts ?? 0,
        previousRejectionReason:
          typeof raw.previousRejectionReason === "string" ? raw.previousRejectionReason : "",
        lastQuestion: parseLastQuestion(raw.lastQuestion),
        answeredBefore: entriesOf(raw.answeredBefore).flatMap((entry) => parseLastQuestion(entry) ?? []),
        sentBack: parseSentBack(raw.sentBack),
        taskContext: parseTaskContext(raw.taskContext),
        namedFiles: parseNamedFiles(raw.namedFiles),
        plan: parsePlan(raw.plan),
        boardRules,
        // The run stored on the task wins over the one this call proposed: the server is what
        // every later event is checked against
        runId:
          typeof raw.execution?.runId === "string" && raw.execution.runId
            ? raw.execution.runId
            : runId,
      };
    },

    async postRun(projectId, record) {
      // The machine is added here rather than travelling in the record: this is where the identity
      // already is, and "which machine ran this" is the first question a bad run raises.
      await send(projectId, "/runs", "POST", {
        ...record,
        workerId: identityOrThrow().workerId,
        sentAt: new Date().toISOString(),
      });
    },

    async setStatus(projectId, taskId, status, options) {
      await send(projectId, `/tasks/${taskId}/status`, "PATCH", {
        status,
        ...(options?.refundAttempt ? { refundAttempt: true } : {}),
        ...(options?.endedWithQuestion ? { endedWithQuestion: true } : {}),
        ...(options?.from ? { from: options.from } : {}),
        ...(options?.fromRun ? { fromRun: options.fromRun } : {}),
      });
    },

    async comment(projectId, taskId, body, options) {
      await send(projectId, `/tasks/${taskId}/comments`, "POST", { body, ...options });
    },

    async release(projectId, taskId, options) {
      await send(
        projectId,
        `/tasks/${taskId}/release`,
        "POST",
        options?.stoppedRun
          ? { stoppedRun: options.stoppedRun }
          : options?.refund === false
            ? { refund: false }
            : undefined
      );
    },

    async boardColumns(projectId) {
      return (await readColumns(projectId)).map(({ id, role }) => ({ id, role }));
    },

    // A role no column carries resolves to "", which resolveStatusIds refuses at run start. It used
    // to fall back to the seeded id per role, so a board that had demoted its Done column while
    // keeping the id `done` resolved done -> "done": a column that still existed, now meaning
    // review, and finished work was delivered into it (BP-512). The seeded board is only for a
    // project with no columns of its own, which readColumns already handles.
    async statusIds(projectId) {
      return statusIdsFrom(await readColumns(projectId));
    },

    picture({ projectId, taskId, runId }, fileId, signal) {
      return request(`/api/projects/${projectId}/tasks/${taskId}/pictures/${fileId}?runId=${encodeURIComponent(runId)}`, "GET", undefined, signal);
    },

    async createDecision(record) {
      const { workerId } = identityOrThrow();
      await request(`/api/workers/${workerId}/decisions`, "POST", record);
    },

    async askQuestion(question) {
      const { workerId } = identityOrThrow();
      await request(`/api/workers/${workerId}/questions`, "POST", question);
    },

    async settleDecision(settlement) {
      const { workerId } = identityOrThrow();
      await request(`/api/workers/${workerId}/decisions`, "PATCH", settlement);
    },

    async ci(delivered, start) {
      const { workerId } = identityOrThrow();
      return parseCiAnswer(await (await request(`/api/workers/${workerId}/ci`, "POST", { ...delivered, ...(start ? { start } : {}) })).json());
    },

    // The worker id in the path comes from the same identity that signs the request, so the two
    // cannot disagree — the server 403s a path that names anyone else
    async postEvent(event) {
      const { workerId } = identityOrThrow();
      eventSeq += 1;
      const response = await request(
        `/api/workers/${workerId}/events`,
        "POST",
        { ...event, seq: eventSeq }
      );
      return eventAnswer(response);
    },

    async postJournal(batch, signal) {
      const { workerId } = identityOrThrow();
      const response = await request(`/api/workers/${workerId}/journal`, "POST", batch, signal);
      const answer = (await response.json().catch(() => null)) as { full?: unknown } | null;
      return { full: answer?.full === true };
    },
  };
}
