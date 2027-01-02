import type { ApiHandoverReadiness } from "@/types";
import type { ScopedDb } from "@/lib/db-scope";
import { type AgentReader, agentsOutOfReach } from "@/lib/agent-providers";
import { agentsSplitOutOfReach, gatesOutOfReach } from "@/lib/command-gates";
import { hasSeveralRepositories } from "@/lib/repositories";
import { agentsThatPlanHere } from "@/lib/task-plan";
import { repositoryCoverage } from "@/lib/repo-match";
import { GATE_COMMANDS, MULTI_REPOSITORY, PLAN_STEP } from "@/lib/worker-capabilities";
import { liveMachinesFor, machineReadinessFor, namesGateCommands } from "@/lib/worker-service";

/** What judgeMachines reads of a worker, for every route that asks it */
export const JUDGED_MACHINE_FIELDS =
  "enabled owner lastSeenAt repos capabilities preflight command commandIssuedAt commandAckedAt bindingError gatesRefused halt";

export type MachineVerdict = Pick<
  ApiHandoverReadiness,
  | "machine"
  | "bindingError"
  | "haltedBy"
  | "machineMissing"
  | "machineNeedsUpdate"
  | "agentsOutOfReach"
  | "gatesOutOfReach"
  | "splitOutOfReach"
  | "plansOutOfReach"
>;

type JudgedProject = Parameters<typeof hasSeveralRepositories>[0] &
  Parameters<typeof repositoryCoverage>[0] &
  Parameters<typeof namesGateCommands>[0] &
  Parameters<typeof machineReadinessFor>[1];

type JudgedMachine = Parameters<typeof machineReadinessFor>[0][number] & {
  capabilities?: string[];
  gatesRefused?: { project: unknown; reason?: string }[] | null;
};

type MachineShortfall = Pick<MachineVerdict, "machineMissing" | "machineNeedsUpdate">;

const runsGateCommands = (worker: JudgedMachine) => (worker.capabilities ?? []).includes(GATE_COMMANDS);

/**
 * What one person's own machines can do for a board: the best one's state, and, for those that would
 * take its work now, which agents none of them is offered and why.
 */
export async function judgeMachines(
  db: ScopedDb,
  project: JudgedProject,
  workers: JudgedMachine[],
  { userId, claiming, now = new Date() }: { userId: unknown; claiming: Set<string> | null; now?: Date }
): Promise<MachineVerdict> {
  const serving = machinesHolding(project, workers);
  const { counted, extra } = serving.extra
    ? { counted: serving.counted, extra: serving.extra }
    : machinesRunningItsCommands(project, serving.counted, liveMachinesFor(serving.counted, project, now, claiming));
  const readiness = machineReadinessFor(counted, project, now, claiming);
  const live = liveMachinesFor(counted, project, now, claiming);
  const reader = { projectId: project._id, userId };
  const planning = live.filter((worker) => (worker.capabilities ?? []).includes(PLAN_STEP));
  const plansSome = planning.length < live.length ? await agentsThatPlanHere(db, reader) : [];
  const reach = await reachOf(db, live, reader);
  return {
    machine: readiness.state,
    bindingError: readiness.bindingError,
    haltedBy: readiness.haltedBy,
    ...extra,
    ...(plansSome.length === 0
      ? reach
      : planning.length === 0
        ? { ...reach, plansOutOfReach: plansSome }
        : judgedApart(reach, await reachOf(db, planning, reader), plansSome)),
  };
}

type Reach = Pick<MachineVerdict, "agentsOutOfReach" | "gatesOutOfReach" | "splitOutOfReach">;

async function reachOf(db: ScopedDb, machines: JudgedMachine[], reader: AgentReader): Promise<Reach> {
  const [outOfReach, gatesRefused, split] = await Promise.all([
    agentsOutOfReach(db, machines.map((worker) => worker.capabilities ?? []), reader),
    gatesOutOfReach(db, machines, reader),
    agentsSplitOutOfReach(db, machines, reader),
  ]);
  return {
    ...(outOfReach.length > 0 ? { agentsOutOfReach: outOfReach } : {}),
    ...(gatesRefused ? { gatesOutOfReach: gatesRefused } : {}),
    ...(split.length > 0 ? { splitOutOfReach: split } : {}),
  };
}

/** An agent with a Plan step is offered only to the machines that know the step, so only they speak for it */
function judgedApart(all: Reach, planning: Reach, plansSome: string[]): Reach {
  const own = <T extends { agent: string }>(everyone: T[] = [], planners: T[] = []) => [
    ...everyone.filter(({ agent }) => !plansSome.includes(agent)),
    ...planners.filter(({ agent }) => plansSome.includes(agent)),
  ];
  const outOfReach = own(all.agentsOutOfReach, planning.agentsOutOfReach);
  const split = own(all.splitOutOfReach, planning.splitOutOfReach);
  const gates = planning.gatesOutOfReach ?? all.gatesOutOfReach;
  const gated = [
    ...(all.gatesOutOfReach?.agents ?? []).filter((agent) => !plansSome.includes(agent)),
    ...(planning.gatesOutOfReach?.agents ?? []).filter((agent) => plansSome.includes(agent)),
  ];
  return {
    ...(outOfReach.length > 0 ? { agentsOutOfReach: outOfReach } : {}),
    ...(gates && gated.length > 0 ? { gatesOutOfReach: { agents: gated, reason: gates.reason } } : {}),
    ...(split.length > 0 ? { splitOutOfReach: split } : {}),
  };
}

/**
 * Which of the reader's machines count for a board that lists several repositories, and what to say
 * when none of them can take it. The claim takes a machine only with every checkout and a worker that
 * can run them together, so the state shown is that of the machines the claim would accept, never of a
 * machine that holds one repository and would be refused: a laptop that is online with one checkout
 * must not hide a desktop that is switched off with both.
 *
 * Only the reader's own machines ever reach this: whose machine holds what is not a member's business.
 */
function machinesHolding(
  project: JudgedProject,
  workers: JudgedMachine[]
): { counted: JudgedMachine[]; extra?: MachineShortfall } {
  if (namesGateCommands(project) && !workers.some(runsGateCommands)) {
    return { counted: workers, extra: { machineNeedsUpdate: true } };
  }
  if (!hasSeveralRepositories(project)) return { counted: workers };

  const covered = workers.map((worker) => ({
    worker,
    missing: repositoryCoverage(project, worker.repos ?? []).missing.map((r) => r.name),
    capable: (worker.capabilities ?? []).includes(MULTI_REPOSITORY),
  }));
  const whole = covered.filter((c) => c.missing.length === 0);

  const ready = whole.filter((c) => c.capable);
  if (ready.length > 0) return { counted: ready.map((c) => c.worker) };
  if (whole.length > 0) return { counted: whole.map((c) => c.worker), extra: { machineNeedsUpdate: true } };

  const fewest = Math.min(...covered.map((c) => c.missing.length), Infinity);
  const nearest = covered.filter((c) => c.missing.length === fewest);
  return {
    counted: nearest.map((c) => c.worker),
    extra: nearest.length > 0 ? { machineMissing: nearest[0].missing } : {},
  };
}

/**
 * For a board with its own gate commands, the machines whose worker runs them. Judged among the live
 * ones, since the board is never offered to an older worker: a newer one that is switched off must not
 * speak for the one that is on.
 */
function machinesRunningItsCommands(
  project: JudgedProject,
  counted: JudgedMachine[],
  live: JudgedMachine[]
): { counted: JudgedMachine[]; extra: MachineShortfall } {
  if (!namesGateCommands(project) || live.length === 0) return { counted, extra: {} };
  const able = live.filter(runsGateCommands);
  return able.length > 0 ? { counted: able, extra: {} } : { counted, extra: { machineNeedsUpdate: true } };
}
