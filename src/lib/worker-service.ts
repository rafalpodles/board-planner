import crypto from "crypto";
import bcrypt from "bcryptjs";
import { isValidObjectId, Types } from "mongoose";
import { connectDB } from "./db";
import { Worker } from "@/models/worker";
import { ApiUserSummary, ApiWorker, ApiWorkerTask, IUser, IWorker } from "@/types";
import { GATE_COMMAND_FIELDS, PROJECT_POLICY_DEFAULTS, WORKER_POLICY_DEFAULTS } from "@/lib/worker-policy";
import { MatchableProject, RepoReport, matchRepo, repositoryCoverage, type HeldRepository } from "@/lib/repo-match";
import { hasSeveralRepositories } from "@/lib/repositories";
import { GATE_COMMANDS, MULTI_REPOSITORY } from "@/lib/worker-capabilities";
import { projectRepositoryUrl } from "@/lib/repository";
import { ensureWorkerUser } from "@/lib/worker-user";
import { accessibleProjectIds } from "@/lib/grants";
import { isWorkerLockedByInstance, projectRunsWorkers } from "@/lib/worker-gate";
import type { ApiMachineCondition, MachineState, WorkerHalt, WorkerHaltSource } from "@/types";
import { bindingErrorFor } from "@/lib/binding-error";
import type { ScopedDb } from "@/lib/db-scope";
import { acrossOrganisations } from "./organisation-wall";
import { isHeldByPlan } from "./machine-limit";

export const PROTOCOL_VERSION = 1;
export const WORKER_STALE_MS = 5 * 60 * 1000;
export const WORKER_HEARTBEAT_MS = 60 * 1000;

export type Verdict = { ok: true } | { ok: false; reason: string };

/**
 * The projects this machine may serve: the ones its owner can reach, resolved on every call.
 *
 * BP-358 removed the stored per-worker list an admin used to approve. That list was the right shape
 * while a machine took work assigned to a project-wide nominee — anyone's work — so admitting it to
 * a project was an instance-level decision. A machine now runs only its owner's own work, entirely
 * inside permissions that person already holds, so the list had nothing left to decide that the
 * owner's own grants do not. Resolving it live also means a revoked grant reaches the machine on
 * its next poll instead of leaving a stale approval behind.
 *
 * `null` means no restriction, which is what `accessibleProjectIds` returns for an instance admin.
 * An empty array means this machine reaches nothing — a worker with no owner, or one whose owner
 * has been deleted.
 */
export async function ownerReachableProjectIds(
  db: ScopedDb,
  worker: Pick<IWorker, "owner">
): Promise<string[] | null> {
  if (!worker.owner) return [];
  await connectDB();
  const owner = await db.User.findById(worker.owner);
  if (!owner) return [];
  // The stored account, with none of getAuthUser's runtime narrowing on it — so this is that
  // person's whole reach rather than the reach of whatever credential they happened to hold at
  // enrolment. That is the right answer: enrolling always goes through an interactive session, and
  // a machine credential is refused there, so there is no narrowed principal to inherit.
  return accessibleProjectIds(db, owner, "run.manage");
}

export function canServe(reachable: string[] | null, projectId: string): boolean {
  return reachable === null || reachable.includes(projectId);
}

export function verdictFor(
  worker: IWorker,
  project: AssignableProject | null,
  requestProtocol: number,
  now = new Date(),
  // Every live worker on this instance. Without them a worker that lost a contested checkout would
  // still be allowed to claim for it — the assignment would be withheld while the claim went
  // through, which is the same working tree shared by two processes.
  others: CheckoutClaimant[] = [],
  // What ownerReachableProjectIds() answered for this machine. Defaults to reaching nothing, so a
  // caller that forgets it is refused rather than trusted.
  reachable: string[] | null = [],
  // What the claiming request said the worker can do (capabilitiesOf). Nothing by default.
  capabilities: readonly string[] = []
): Verdict {
  if (requestProtocol !== PROTOCOL_VERSION) {
    return {
      ok: false,
      reason: `this worker speaks protocol ${requestProtocol || "none"}; the server speaks ${PROTOCOL_VERSION}`,
    };
  }
  if (!worker.enabled) return { ok: false, reason: "this worker is disabled" };

  // A non-finite lastSeenAt (unparseable, missing) must count as maximally stale, not as fresh
  const seenAt = worker.lastSeenAt ? new Date(worker.lastSeenAt).getTime() : NaN;
  const isFresh = Number.isFinite(seenAt) && now.getTime() - seenAt <= WORKER_STALE_MS;
  if (!isFresh) return { ok: false, reason: "this worker has not reported in" };

  // Assignment is no longer stored on the worker: it is the project being enabled AND its owner
  // being able to reach it AND this machine reporting a checkout of that project's repository —
  // the three checks below, in that order. Deciding it here keeps them in one place rather than
  // trusting a list the server would have had to write.
  if (!projectRunsWorkers(project?.worker)) {
    return {
      ok: false,
      reason: isWorkerLockedByInstance(project?.worker)
        ? "an admin has locked workers off for this project"
        : "this project is not enabled for workers",
    };
  }
  // Ownership first, because it is the answer to both questions: an ownerless machine reaches
  // nothing, and saying so beats saying it cannot reach this particular project.
  if (!worker.owner) {
    return { ok: false, reason: "this machine has no owner; enrol it again from the machine" };
  }
  // The repos a worker reports are self-asserted and a remote is public information, so they can
  // only narrow what its owner can already reach — never stand in for it (BP-305)
  if (!canServe(reachable, String(project._id))) {
    return { ok: false, reason: "this machine's owner cannot reach this project" };
  }
  if (namesGateCommands(project) && !capabilities.includes(GATE_COMMANDS)) {
    return { ok: false, reason: "this project names its own gate commands and this worker cannot run them yet; update the worker" };
  }
  const usable = usableRepos(worker as unknown as CheckoutClaimant, others, now);
  // A project that lists several repositories is one run in several working trees, so the machine has
  // to hold a usable checkout of every one of them and know how to run them together. Holding some is
  // not serving the project: the agent would be handed a change it cannot make whole.
  if (hasSeveralRepositories(project)) {
    if (!capabilities.includes(MULTI_REPOSITORY)) {
      return {
        ok: false,
        reason: "this project lists several repositories and this worker cannot run more than one yet; update the worker",
      };
    }
    const { missing } = repositoryCoverage(project, usable);
    if (missing.length > 0) {
      return { ok: false, reason: `this worker reports no checkout of ${missing.map((r) => r.name).join(", ")}` };
    }
    return { ok: true };
  }
  if (!matchRepo(project, usable)) {
    const lost = lostCheckouts(worker as unknown as CheckoutClaimant, others, now);
    const holder = matchRepo(project, worker.repos ?? []) ? [...lost.values()][0] : null;
    return {
      ok: false,
      reason: holder
        ? `${holder} already runs this checkout on the same machine`
        : "this worker reports no checkout of this project's repository",
    };
  }

  return { ok: true };
}

export interface ResolvedAssignment {
  project: string;
  // What the project is called, the same way an offer already names one (BP-375) — so a pane
  // rendering an assignment has something an operator recognises rather than the id above.
  key: string;
  name: string;
  // Exactly the string the worker reported. Never a path: the worker looks its own checkout up by
  // this, so the server has no way to name a directory on someone else's machine.
  remote: string;
  // Every repository of a project that lists several, in the project's order, each with the remote the
  // machine reported for it. Absent for a project with one, where `remote` says it all.
  repositories?: HeldRepository[];
  policy: Record<string, unknown>;
}

export interface AssignableProject extends MatchableProject {
  key?: string;
  name?: string;
  worker?: {
    enabled?: boolean;
    lockedByInstance?: boolean;
    policy?: Record<string, unknown>;
    policyOverrides?: string[];
  };
}

function isLive(worker: IWorker, now: Date): boolean {
  if (!worker.enabled) return false;
  const seenAt = worker.lastSeenAt ? new Date(worker.lastSeenAt).getTime() : NaN;
  return Number.isFinite(seenAt) && now.getTime() - seenAt <= WORKER_STALE_MS;
}

type ServingMachine = Pick<IWorker, "enabled" | "lastSeenAt" | "repos"> &
  Partial<Pick<IWorker, "_id" | "owner">> &
  Partial<
    Pick<
      IWorker,
      "preflight" | "command" | "commandIssuedAt" | "commandAckedAt" | "bindingError" | "halt"
    >
  >;

// The name the worker gives the check that always stops it claiming (worker/src/preflight.ts)
const SANDBOX_CHECK = "sandbox";

// Proven only by the machine's acknowledgement, the way the fleet console reads it: a command
// issued and not yet acked may still be finishing a run. `stop` aborts the run and pauses the loop.
function haltAcknowledged(worker: ServingMachine): "paused" | "stopped" | null {
  if ((worker.command !== "pause" && worker.command !== "stop") || !worker.commandAckedAt) return null;
  const ackedAt = new Date(worker.commandAckedAt).getTime();
  const issuedAt = worker.commandIssuedAt ? new Date(worker.commandIssuedAt).getTime() : null;
  if (issuedAt !== null && ackedAt <= issuedAt) return null;
  return worker.command === "pause" ? "paused" : "stopped";
}

// A report is as old as the heartbeat that carried it, so a machine replaced by a worker too old to
// send one stops refreshing it — and is then read from its command again, not from what it once said
export function currentHalt(
  worker: Pick<IWorker, "halt">,
  now = new Date()
): WorkerHalt | null {
  const reportedAt = worker.halt ? new Date(worker.halt.reportedAt).getTime() : NaN;
  return Number.isFinite(reportedAt) && now.getTime() - reportedAt <= WORKER_STALE_MS
    ? worker.halt!
    : null;
}

// A machine that reports its halt is read from that report, the only place a pause or resume made
// at the machine shows; one too old to report it, from the command it acknowledged.
function haltOf(
  worker: ServingMachine,
  now: Date
): { state: "paused" | "stopped"; by: WorkerHaltSource } | null {
  const acknowledged = haltAcknowledged(worker);
  const halt = currentHalt(worker, now);
  if (!halt) return acknowledged ? { state: acknowledged, by: "board" } : null;
  if (!halt.paused) return null;
  return {
    state: halt.command === "stop" ? "stopped" : "paused",
    by: halt.by ?? (acknowledged ? "board" : "machine"),
  };
}

// The sandbox check and any check the worker says stops the claim. Other failed checks may belong to
// another project's checkout, which the report does not attribute, so they say nothing about this board.
function failsAClaimCheck(worker: ServingMachine): boolean {
  return (worker.preflight?.checks ?? []).some((c) => !c.ok && (c.name === SANDBOX_CHECK || c.stopsClaims === true));
}

const MACHINE_RANK: Record<MachineState, number> = {
  none: 0,
  disabled: 1,
  stale: 2,
  held: 3,
  unbound: 4,
  failing: 5,
  stopped: 6,
  paused: 7,
  live: 8,
};

export interface MachineReadiness {
  state: MachineState;
  bindingError: string;
  haltedBy: WorkerHaltSource | null;
}

type ServedProject = MatchableProject & { _id?: unknown };

export type MachineCondition = ApiMachineCondition;

/**
 * Whether a machine is taking work at all, whatever project is asking. Switched off comes first: it
 * is refused its heartbeat, so it goes stale too, and "check it is running" is advice its owner
 * cannot act on.
 */
export function machineCondition(worker: ServingMachine, now = new Date(), heldByPlan = false): MachineCondition {
  if (!worker.enabled) return { state: "disabled", haltedBy: null };
  if (!isLive(worker as IWorker, now)) return { state: "stale", haltedBy: null };
  if (heldByPlan) return { state: "held", haltedBy: null };
  const halt = haltOf(worker, now);
  if (halt) return { state: halt.state, haltedBy: halt.by };
  return { state: failsAClaimCheck(worker) ? "failing" : "live", haltedBy: null };
}

/**
 * The best of these machines, for this project's repository. A machine that reports in but will
 * not take work — paused, stopped, failing a check it cannot claim without, or refusing its checkout of this very
 * project — is not `live`, and says why.
 */
export function machineReadinessFor(
  workers: ServingMachine[],
  project: ServedProject,
  now = new Date(),
  // claimingMachineIds(): the machines a Free organisation's limit lets claim, null for all of them
  claiming: Set<string> | null = null
): MachineReadiness {
  let best: MachineReadiness = { state: "none", bindingError: "", haltedBy: null };
  for (const worker of workers) {
    const readiness = readinessOf(worker, project, now, claiming);
    if (readiness && MACHINE_RANK[readiness.state] > MACHINE_RANK[best.state]) best = readiness;
  }
  return best;
}

/** The machines among these that would take this project's work right now */
export function liveMachinesFor<W extends ServingMachine>(
  workers: W[],
  project: ServedProject,
  now = new Date(),
  claiming: Set<string> | null = null
): W[] {
  return workers.filter((worker) => readinessOf(worker, project, now, claiming)?.state === "live");
}

function readinessOf(
  worker: ServingMachine,
  project: ServedProject,
  now: Date,
  claiming: Set<string> | null
): MachineReadiness | null {
  if (!matchRepo(project, worker.repos ?? [])) return null;
  const refused = bindingErrorFor(worker.bindingError, project._id ? String(project._id) : "");
  const condition = machineCondition(worker, now, isHeldByPlan(worker as never, claiming));
  const state: MachineState = condition.state !== "live" ? condition.state : refused ? "unbound" : "live";
  return { state, bindingError: state === "unbound" ? refused : "", haltedBy: condition.haltedBy };
}

export function machineStateFor(
  workers: ServingMachine[],
  project: ServedProject,
  now = new Date()
): MachineState {
  return machineReadinessFor(workers, project, now).state;
}

// Only what an operator actually set. Sending the stored policy would pin every field forever,
// because the schema materialises a default into each one at creation — so a changed default would
// reach nobody. The worker resolves the rest against its own copy of the defaults.
export function overriddenPolicy(
  holder: { policy?: Record<string, unknown> | null; policyOverrides?: string[] | null },
  known: Record<string, unknown>
): Record<string, unknown> {
  const stored = (holder.policy ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const field of holder.policyOverrides ?? []) {
    if (field in known && field in stored) out[field] = stored[field];
  }
  return out;
}

export function namesGateCommands(project: { worker?: { policy?: unknown; policyOverrides?: string[] | null } | null }): boolean {
  const policy = overriddenPolicy(
    { policy: project.worker?.policy as Record<string, unknown> | null, policyOverrides: project.worker?.policyOverrides },
    PROJECT_POLICY_DEFAULTS
  );
  return [...GATE_COMMAND_FIELDS, "workingDirectory"].some((field) => Boolean(policy[field]));
}

export const overriddenWorkerPolicy = (worker: IWorker) =>
  overriddenPolicy(worker as never, WORKER_POLICY_DEFAULTS);

// A project is offered to a worker when the operator enabled it there AND its owner can reach it
// AND that machine reports a checkout whose remote matches the project's repository. The path never
// travels; the remote does. An ownerless machine reaches nothing, which is `reachable` being empty
// rather than a separate gate — a non-empty list here is what a worker's own loop iterates and
// attempts to claim, so it must never carry a project the claim will refuse.
export function assignmentsFor(
  reported: RepoReport[],
  projects: AssignableProject[],
  reachable: string[] | null,
  capabilities: readonly string[] = []
): ResolvedAssignment[] {
  const out: ResolvedAssignment[] = [];
  for (const project of projects) {
    if (!projectRunsWorkers(project.worker)) continue;
    if (!canServe(reachable, String(project._id))) continue;
    // An assignment the claim would refuse must never be offered, for the reason below
    if (namesGateCommands(project) && !capabilities.includes(GATE_COMMANDS)) continue;
    let remote: string | null;
    let repositories: HeldRepository[] | undefined;
    if (hasSeveralRepositories(project)) {
      // Only a worker that runs several worktrees per run, and only with every checkout in hand: an
      // assignment the claim would refuse must never be offered, or the worker's loop retries it
      if (!capabilities.includes(MULTI_REPOSITORY)) continue;
      const coverage = repositoryCoverage(project, reported);
      if (coverage.missing.length > 0) continue;
      repositories = coverage.held;
      remote = repositories[0].remote;
    } else {
      remote = matchRepo(project, reported);
    }
    if (!remote) continue;
    out.push({
      project: String(project._id),
      key: project.key ?? "",
      name: project.name ?? "",
      remote,
      ...(repositories ? { repositories } : {}),
      policy: overriddenPolicy(
        { policy: project.worker.policy, policyOverrides: project.worker.policyOverrides },
        PROJECT_POLICY_DEFAULTS
      ),
    });
  }
  return out;
}

// The offer and the catalogue are about the one address a machine is handed to clone, the primary
// repository's, and they answer exactly as they did before a project could list several. A machine
// holding only a later entry is therefore not asked to clone the primary on its own (`wanted` defaults
// to `servedHere`). Offering exactly the checkouts a machine lacks, one row per repository, comes with
// the app and the worker learning several (BP-1067, BP-1069).
function holdsPrimary(project: MatchableProject, reported: RepoReport[]): boolean {
  return !!matchRepo({ ...project, repositories: null }, reported);
}

// The same question assignmentsFor asks, minus the checkout — "what could this machine serve if
// somebody cloned the repository". assignmentsFor is deliberately silent about those, because it
// feeds a claim loop that must never iterate a project the claim would refuse; the app needs the
// other half, or adding a second project stays a git clone in a terminal that no screen mentions.
//
// No path and no policy here: this is a list to render and one address to clone from. The machine
// decides where its own checkout lives, exactly as it does for an assignment.
export function offersFor(
  reported: RepoReport[],
  projects: OfferableProject[],
  reachable: string[] | null
): ProjectOffer[] {
  const out: ProjectOffer[] = [];
  for (const project of projects) {
    if (!projectRunsWorkers(project.worker)) continue;
    if (!canServe(reachable, String(project._id))) continue;
    // Already served: offering it again invites a second clone of a repository this machine has
    if (holdsPrimary(project, reported)) continue;

    const repositoryUrl = projectRepositoryUrl(project);
    if (!repositoryUrl) continue;

    out.push({
      project: String(project._id),
      key: project.key ?? "",
      name: project.name ?? "",
      repositoryUrl,
    });
  }
  return out;
}

// Everything the machine's owner can reach, with the state that decides how each row renders: is
// it available to pick at all, is it switched on, does this machine already serve it, and was it
// picked. offersFor answers a narrower question — what could be ADDED — and a checkbox list cannot
// be built from that, because the ticked rows and the switched-off rows are exactly what it omits.
export function catalogueFor(
  reported: RepoReport[],
  projects: OfferableProject[],
  reachable: string[] | null,
  desired: string[] | undefined
): ProjectCatalogueEntry[] {
  const wanted = desired ? new Set(desired.map(String)) : null;
  const out: ProjectCatalogueEntry[] = [];

  for (const project of projects) {
    const id = String(project._id);
    if (!canServe(reachable, id)) continue;

    const repositoryUrl = projectRepositoryUrl(project);
    const servedHere = holdsPrimary(project, reported);

    out.push({
      project: id,
      key: project.key ?? "",
      name: project.name ?? "",
      repositoryUrl,
      // A project naming no repository cannot be given to a machine, but it is shown rather than
      // hidden: the operator can fix it, and an absence with no reason is the worse screen.
      available: !!repositoryUrl,
      workersEnabled: projectRunsWorkers(project.worker),
      servedHere,
      // No stored selection means nobody has opened the screen yet, and the honest answer for
      // "what does this machine want" is then "what it already has". Reading an absent selection
      // as an empty one would open the screen proposing to delete every checkout.
      wanted: wanted ? wanted.has(id) : servedHere,
    });
  }

  return out;
}

export interface ProjectCatalogueEntry {
  project: string;
  key: string;
  name: string;
  repositoryUrl: string;
  available: boolean;
  workersEnabled: boolean;
  servedHere: boolean;
  wanted: boolean;
}

export interface ProjectOffer {
  project: string;
  // What the checkout is named on disk, and what the operator recognises it by. The app renders the
  // name; CloneStep keys the directory on the project key, as it does at onboarding.
  key: string;
  name: string;
  repositoryUrl: string;
}

// key/name now live on AssignableProject itself — assignmentsFor needs them for exactly the same
// reason offersFor always has (BP-377).
export type OfferableProject = AssignableProject;

export interface CheckoutClaimant {
  _id: unknown;
  name: string;
  host: string;
  repos?: RepoReport[];
  enabled?: boolean;
  lastSeenAt?: Date | string | null;
  createdAt?: Date | string;
}

function registeredAt(worker: CheckoutClaimant): number {
  const at = worker.createdAt ? new Date(worker.createdAt).getTime() : NaN;
  // A worker with no usable createdAt must never win by accident, so it sorts last
  return Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER;
}

// Two worker processes sharing one working tree both build worktrees in it and both run git in it.
// On different machines that cannot happen, so only a same-host, same-path pair collides.
//
// The winner is decided, not merely detected: the earliest-registered live claimant keeps the
// checkout. An earlier version answered symmetrically — both processes saw a collision and both
// stood down, leaving two idle workers and a green console.
export function lostCheckouts(
  worker: CheckoutClaimant,
  others: CheckoutClaimant[],
  now = new Date()
): Map<string, string> {
  const lost = new Map<string, string>();
  if (!isLive(worker as IWorker, now)) return lost;

  const mine = registeredAt(worker);
  const myId = String(worker._id);

  for (const other of others) {
    if (String(other._id) === myId) continue;
    if (!isLive(other as IWorker, now) || other.host !== worker.host) continue;

    const theirs = registeredAt(other);
    // Ties break on id so two workers created in the same millisecond still agree who wins
    const otherWins = theirs < mine || (theirs === mine && String(other._id) < myId);
    if (!otherWins) continue;

    const taken = new Set((other.repos ?? []).map((r) => r.path));
    for (const repo of worker.repos ?? []) {
      if (taken.has(repo.path)) lost.set(repo.path, other.name);
    }
  }
  return lost;
}

// The checkouts this worker may actually use: everything it reported, minus what an
// earlier-registered live process on the same machine already holds.
export function usableRepos(
  worker: CheckoutClaimant,
  others: CheckoutClaimant[],
  now = new Date()
): RepoReport[] {
  const lost = lostCheckouts(worker, others, now);
  return (worker.repos ?? []).filter((r) => !lost.has(r.path));
}

/**
 * A machine already belongs to somebody else.
 *
 * Registration upserts on name+host, so without this an enrolment would silently take over an
 * existing machine: mint a new credential (killing the process running there, whose stored one
 * stops working), rewrite `owner`, and inherit that record's reported checkouts. That was an
 * admin's act while enrolment needed approval. Since BP-358 anyone signed in can enrol, and the
 * enrolment-start route is unauthenticated and takes an arbitrary name and host — so guessing a
 * colleague's hostname would have been enough.
 */
export class WorkerAlreadyOwned extends Error {
  constructor() {
    super("That machine is already enrolled to somebody else");
    this.name = "WorkerAlreadyOwned";
  }
}

export async function registerWorker(db: ScopedDb, input: {
  name: string;
  host: string;
  platform: string;
  version: string;
  // Whoever enrolled the machine. Only used to name the machine's identity.
  owner?: string;
  // The account the machine belongs to, which is what the claim and its reach key on.
  ownerId?: string;
}): Promise<{ worker: IWorker; credential: string }> {
  await connectDB();
  const credential = `cpw_${crypto.randomBytes(32).toString("hex")}`;
  const { owner, ownerId, ...fields } = input;

  // Read only to decide whether this record is changing hands — the authorization itself is the
  // filter below, atomically, because a read-then-write here would let two registrations racing on
  // the same name+host both see it unowned and the second silently overwrite the first's owner.
  const existing = await db.Worker.findOne({ name: fields.name, host: fields.host })
    .select("owner")
    .lean();
  // A record changing hands is a different machine as far as the server can tell, so it must not
  // inherit the last one's reported checkouts — those are paths on somebody else's disk, and the
  // worker re-reports its own inventory on its first heartbeat anyway.
  const adopted = !!existing && !existing.owner && !!ownerId;

  // Re-registration reclaims the identity rather than creating a ghost that holds the assignments
  // while the live worker sits idle with none — but only for a machine that is already yours, or
  // one nobody owns. Somebody else's is refused: the filter simply does not match it, so the upsert
  // tries to insert a duplicate name+host and the unique index answers, atomically.
  const mine = ownerId
    ? [{ owner: null }, { owner: { $exists: false } }, { owner: new Types.ObjectId(ownerId) }]
    : [{ owner: null }, { owner: { $exists: false } }];

  let worker;
  try {
    worker = await db.Worker.findOneAndUpdate(
      { name: fields.name, host: fields.host, $or: mine },
      {
        $set: {
          ...fields,
          ...(ownerId ? { owner: new Types.ObjectId(ownerId) } : {}),
          ...(adopted ? { repos: [], bindingError: "" } : {}),
          protocolVersion: PROTOCOL_VERSION,
          credentialHash: await bcrypt.hash(credential, 10),
          lastSeenAt: new Date(),
        },
      },
      { returnDocument: "after", upsert: true, setDefaultsOnInsert: true }
    );
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) throw new WorkerAlreadyOwned();
    throw error;
  }
  if (!worker) throw new WorkerAlreadyOwned();

  // The user this machine will act as. Created after the worker so it can be keyed on the worker's
  // id, which is what makes two machines two identities rather than one shared "worker" account.
  const identity = await ensureWorkerUser(db, {
    workerId: String(worker._id),
    machine: fields.name,
    owner: owner ?? "",
  });
  worker.identity = identity._id;
  await db.Worker.updateOne({ _id: worker._id }, { $set: { identity: identity._id } });

  return { worker: worker as IWorker, credential };
}

export async function verifyWorkerCredential(
  workerId: string,
  credential: string
): Promise<IWorker | null> {
  if (!isValidObjectId(workerId) || typeof credential !== "string") return null;
  await connectDB();
  // credentialHash is select: false on the schema; it must be asked for explicitly
  const worker = await acrossOrganisations(
    Worker.findById(workerId).select("+credentialHash"),
    "a machine names its organisation only once its credential is found"
  );
  if (!worker) return null;
  return (await bcrypt.compare(credential, worker.credentialHash)) ? worker : null;
}

export async function touchWorker(
  db: ScopedDb,
  workerId: string,
  patch: Partial<
    Pick<
      IWorker,
      "protocolVersion" | "version" | "capabilities" | "commandAckedAt" | "bindingError" | "preflight" | "halt"
    >
  > & { gatesRefused?: { project: string; reason: string }[] } = {}
): Promise<void> {
  await connectDB();
  await db.Worker.updateOne({ _id: workerId }, { $set: { lastSeenAt: new Date(), ...patch } });
}

// Whose machine this is, rendered only when the caller populated it. An unpopulated ref is an id
// and no name, which would put "6a70…" in the column that exists to answer "whose is this" — so it
// reads as unknown instead, and the route that wants a name populates.
function apiOwner(owner: IWorker["owner"]): ApiUserSummary | null {
  const user = owner as IUser | null | undefined;
  if (!user || !user.username) return null;
  return { _id: String(user._id), username: user.username, fullName: user.fullName };
}

// Built field-by-field so credentialHash can never leak through, even if a caller
// passes in a document that was queried with it selected
export function toApiWorker(
  worker: IWorker,
  now = new Date(),
  currentTask?: ApiWorkerTask,
  heldByPlan = false
): ApiWorker {
  const seenAt = worker.lastSeenAt ? new Date(worker.lastSeenAt).getTime() : NaN;
  const stale = !Number.isFinite(seenAt) || now.getTime() - seenAt > WORKER_STALE_MS;
  const halt = currentHalt(worker, now);

  return {
    _id: String(worker._id),
    name: worker.name,
    host: worker.host,
    platform: worker.platform,
    version: worker.version,
    protocolVersion: worker.protocolVersion,
    repos: (worker.repos ?? []).map((r) => ({ remote: r.remote, path: r.path })),
    owner: apiOwner(worker.owner),
    policy: worker.policy,
    policyOverrides: [...(worker.policyOverrides ?? [])],
    enabled: worker.enabled,
    lastSeenAt: worker.lastSeenAt ? new Date(worker.lastSeenAt).toISOString() : null,
    bindingError: worker.bindingError,
    preflight: worker.preflight
      ? {
          ok: worker.preflight.ok,
          account: worker.preflight.account,
          checks: (worker.preflight.checks ?? []).map((c) => ({
            name: c.name,
            ok: c.ok,
            warn: Boolean(c.warn),
            detail: c.detail,
          })),
          reportedAt: new Date(worker.preflight.reportedAt).toISOString(),
        }
      : null,
    command: worker.command,
    commandIssuedAt: worker.commandIssuedAt ? new Date(worker.commandIssuedAt).toISOString() : null,
    commandAckedAt: worker.commandAckedAt ? new Date(worker.commandAckedAt).toISOString() : null,
    halt: halt ? { paused: halt.paused, by: halt.by ?? null, command: halt.command ?? null } : null,
    condition: machineCondition(worker, now, heldByPlan),
    createdAt: new Date(worker.createdAt).toISOString(),
    updatedAt: new Date(worker.updatedAt).toISOString(),
    stale,
    ...(currentTask ? { currentTask } : {}),
  };
}
