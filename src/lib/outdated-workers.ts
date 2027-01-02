import type { ScopedDb } from "@/lib/db-scope";
import { matchRepo, repositoryCoverage } from "@/lib/repo-match";
import { canServe, ownerReachableProjectIds } from "@/lib/worker-service";
import type { IWorker, OutdatedWorkers } from "@/types";

/** A machine switched off for the night still counts, and one nobody uses any more does not */
const IN_USE_MS = 7 * 24 * 60 * 60 * 1000;

type Board = Parameters<typeof matchRepo>[0] & { _id: unknown };
type Machine = Pick<IWorker, "owner" | "repos" | "capabilities">;

async function servesBoard(db: ScopedDb, machine: Machine, board: Board): Promise<boolean> {
  const repos = machine.repos ?? [];
  if (!matchRepo(board, repos) || repositoryCoverage(board, repos).missing.length > 0) return false;
  return canServe(await ownerReachableProjectIds(db, machine), String(board._id));
}

/** Whether the machines in use, those of one board or all, run a worker that does not say it has this capability. */
export async function workersWithout(db: ScopedDb, capability: string, board?: Board): Promise<OutdatedWorkers> {
  const inUse = await db.Worker.find(
    { enabled: true, owner: { $ne: null }, lastSeenAt: { $gte: new Date(Date.now() - IN_USE_MS) } },
    "owner repos capabilities"
  ).lean<Machine[]>();
  const serving = board ? await Promise.all(inUse.map((machine) => servesBoard(db, machine, board))) : inUse.map(() => true);
  const able = inUse.filter((_, i) => serving[i]).map(({ capabilities = [] }) => capabilities.includes(capability));
  if (!able.includes(false)) return null;
  return able.includes(true) ? "some" : "all";
}
