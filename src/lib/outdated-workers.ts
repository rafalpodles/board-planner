import type { ScopedDb } from "@/lib/db-scope";
import { accessibleProjectIds } from "@/lib/grants";
import { matchRepo, repositoryCoverage } from "@/lib/repo-match";
import { canServe } from "@/lib/worker-service";
import type { IWorker, OutdatedWorkers } from "@/types";

/** A machine switched off for the night still counts, and one nobody uses any more does not */
const IN_USE_MS = 7 * 24 * 60 * 60 * 1000;

type Board = Parameters<typeof matchRepo>[0] & { _id: unknown };
type Machine = Pick<IWorker, "owner" | "repos" | "capabilities">;

const holdsRepositories = (board: Board, repos: IWorker["repos"] = []) =>
  matchRepo(board, repos) !== null && repositoryCoverage(board, repos).missing.length === 0;

/** The active owners, or for a board those of them who can take its tasks */
async function ownersOf(db: ScopedDb, machines: Machine[], board?: Board): Promise<Set<string>> {
  const owners = await db.User.find({ _id: { $in: [...new Set(machines.map(({ owner }) => String(owner)))] }, deactivatedAt: null });
  const serving = await Promise.all(
    owners.map(async (owner) => !board || canServe(await accessibleProjectIds(db, owner, "run.manage"), String(board._id)))
  );
  return new Set(owners.filter((_, i) => serving[i]).map(({ _id }) => String(_id)));
}

/** Whether the machines in use, of one person or board or of all, run a worker that does not say it has this capability. */
export async function workersWithout(
  db: ScopedDb,
  capability: string,
  { owner, board }: { owner?: unknown; board?: Board } = {}
): Promise<OutdatedWorkers> {
  const inUse = await db.Worker.find(
    { enabled: true, owner: owner ?? { $ne: null }, lastSeenAt: { $gte: new Date(Date.now() - IN_USE_MS) } },
    "owner repos capabilities"
  ).lean<Machine[]>();
  const machines = board ? inUse.filter(({ repos }) => holdsRepositories(board, repos)) : inUse;
  if (machines.length === 0) return null;
  const owners = await ownersOf(db, machines, board);
  const able = machines
    .filter((machine) => owners.has(String(machine.owner)))
    .map(({ capabilities = [] }) => capabilities.includes(capability));
  if (!able.includes(false)) return null;
  return able.includes(true) ? "some" : "all";
}
