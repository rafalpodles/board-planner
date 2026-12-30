import { ROLES_A_RUN_NEEDS } from "@/lib/claim-refusal";
import { ROLE_LABELS, type ColumnRole, type MachineState } from "@/types";
import { isWorkerLockedByInstance, projectRunsWorkers } from "@/lib/worker-gate";

export type { MachineState };

export type ReadinessGap =
  | "no-repository"
  | "runs-off"
  | "runs-locked"
  | "missing-columns"
  | "no-machine"
  | "machine-disabled"
  | "machine-stale"
  | "machine-held"
  | "machine-unbound"
  | "machine-paused"
  | "machine-stopped"
  | "machine-failing"
  | "machine-missing-repository"
  | "machine-needs-update"
  | "machine-lacks-cli"
  | "machine-refuses-gates"
  | "machines-split";

export interface ReadinessFacts {
  repositoryUrl?: string | null;
  workerEnabled?: boolean | null;
  /** An instance admin's lock, which wins over `workerEnabled` (see projectRunsWorkers) */
  lockedByInstance?: boolean | null;
  /** Omitted, the board's columns are not judged */
  columns?: RoleBearing[];
  /** Unknown (`null`/omitted) is not judged: only the machine's own owner is ever told its state. */
  machine?: MachineState | null;
  /** The repositories of a board that lists several which the reader's best machine lacks a checkout of */
  machineMissing?: string[] | null;
  /** The reader's machine holds every repository but its worker cannot run several in one go */
  machineNeedsUpdate?: boolean | null;
  /** The coding CLIs the task's agent needs that none of the reader's live machines can run */
  agentLacks?: string[] | null;
  /** The task's agent has a build or test gate, and every one of the reader's live machines' checkouts refuses them */
  agentGatesRefused?: boolean | null;
  /** Every live machine of the reader's refuses the task's agent, some for a missing CLI and the others for its gates */
  agentSplit?: boolean | null;
}

type RoleBearing = { role: ColumnRole };

export function missingRunRoles(columns: RoleBearing[]): ColumnRole[] {
  return ROLES_A_RUN_NEEDS.filter((role) => !columns.some((c) => c.role === role));
}

/** "A", "A or B", "A, B or C" */
export function orList(items: string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;
}

/** The roles a run needs that this board lacks, as their labels: "Awaiting review or Done" */
export function missingRolesText(columns: RoleBearing[]): string {
  return orList(missingRunRoles(columns).map((role) => ROLE_LABELS[role].label));
}

const MACHINE_GAPS: Partial<Record<MachineState, ReadinessGap>> = {
  none: "no-machine",
  disabled: "machine-disabled",
  stale: "machine-stale",
  held: "machine-held",
  unbound: "machine-unbound",
  paused: "machine-paused",
  stopped: "machine-stopped",
  failing: "machine-failing",
};

/**
 * What stops any agent run on a board, apart from the task itself. Derived from facts the board
 * already stores, so it goes away on its own once they are in place.
 */
export function readinessGaps(facts: ReadinessFacts): ReadinessGap[] {
  const gaps: ReadinessGap[] = [];
  const noRepository = !facts.repositoryUrl?.trim();
  if (noRepository) gaps.push("no-repository");
  const enabled = facts.workerEnabled === true;
  const worker = { enabled, lockedByInstance: facts.lockedByInstance === true };
  if (!projectRunsWorkers(worker)) {
    // Both when both, the lock first: switching runs on changes nothing while the lock stands
    if (isWorkerLockedByInstance(worker)) gaps.push("runs-locked");
    if (!enabled) gaps.push("runs-off");
  }
  if (facts.columns && missingRunRoles(facts.columns).length > 0) gaps.push("missing-columns");
  // With no repository no machine can serve the board, and "connect a machine" would be advice
  // that cannot work until the repository is named
  const machineGap = facts.machine ? MACHINE_GAPS[facts.machine] : undefined;
  if (machineGap && !noRepository) gaps.push(machineGap);
  // Only for a machine that is otherwise ready: a stopped or failing one has a better reason to give
  if (facts.machine === "live") {
    if (facts.machineMissing?.length) gaps.push("machine-missing-repository");
    else if (facts.machineNeedsUpdate) gaps.push("machine-needs-update");
    else if (facts.agentLacks?.length) gaps.push("machine-lacks-cli");
    else if (facts.agentGatesRefused) gaps.push("machine-refuses-gates");
    else if (facts.agentSplit) gaps.push("machines-split");
  }
  return gaps;
}
