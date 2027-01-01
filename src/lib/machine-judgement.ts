import type { ApiHandoverReadiness } from "@/types";
import type { ScopedDb } from "@/lib/db-scope";
import { agentsOutOfReach } from "@/lib/agent-providers";
import { agentsSplitOutOfReach, gatesOutOfReach } from "@/lib/command-gates";
import { hasSeveralRepositories } from "@/lib/repositories";
import { repositoryCoverage } from "@/lib/repo-match";
import { GATE_COMMANDS, MULTI_REPOSITORY } from "@/lib/worker-capabilities";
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
  const [outOfReach, gatesRefused, split] = await Promise.all([
    agentsOutOfReach(db, live.map((worker) => worker.capabilities ?? []), reader),
    gatesOutOfReach(db, live, reader),
    agentsSplitOutOfReach(db, live, reader),
  ]);
  return {
    machine: readiness.state,
    bindingError: readiness.bindingError,
    haltedBy: readiness.haltedBy,
    ...extra,
    ...(outOfReach.length > 0 ? { agentsOutOfReach: outOfReach } : {}),
    ...(gatesRefused ? { gatesOutOfReach: gatesRefused } : {}),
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
