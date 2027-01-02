import type { IAgent, IProject, ITask, IUser, MachineState } from "@/types";
import type { ScopedDb } from "@/lib/db-scope";
import { roleOf } from "@/lib/columns";
import { JUDGED_MACHINE_FIELDS, judgeMachines } from "@/lib/machine-judgement";
import { agentReach, liveMachineGap, type LiveMachineGap } from "@/lib/project-readiness";
import { NOT_ARCHIVED } from "@/lib/task-archive";
import { machineReadinessFor } from "@/lib/worker-service";

export { JUDGED_MACHINE_FIELDS };

type NamedAgent = Pick<IAgent, "_id" | "name">;
type FirstTask = Pick<ITask, "_id" | "taskNumber" | "title" | "status" | "agent" | "execution">;

/** The moment the setup screen was opened, as its requests name it; now, for one that names none */
export function setupSince(request: Request, now: Date): Date {
  const named = new Date(new URL(request.url).searchParams.get("since") ?? NaN);
  return !Number.isNaN(named.getTime()) && named <= now ? named : now;
}

export interface FirstRun {
  /** The board is newer than the opening of the setup, or had no task then, so its first task is the one Run offers. Newer is asked apart, because imported tasks keep their older dates */
  wanted: boolean;
  /** That first task, once there is one */
  task: FirstTask | null;
  /** The task has neither been approved and taken, nor moved on */
  waits: boolean;
  defaultAgent: NamedAgent | null;
  /** What Run would hand that task to: the agent the task names, unless it is somebody else's own. With no such task, and once it is done, the board's default */
  agent: NamedAgent | null;
}

type SetupProject = Parameters<typeof judgeMachines>[1] & Pick<IProject, "_id" | "columns" | "worker" | "createdAt">;

export async function firstRunOn(db: ScopedDb, project: SetupProject, userId: IUser["_id"], since: Date): Promise<FirstRun> {
  const [earlier, defaultAgent] = await Promise.all([
    project.createdAt >= since ? null : db.Task.exists({ project: project._id, createdAt: { $lt: since }, ...NOT_ARCHIVED }),
    project.worker?.agent ? db.Agent.findById(project.worker.agent, "_id name").lean() : null,
  ]);
  if (earlier) return { wanted: false, task: null, waits: false, defaultAgent, agent: defaultAgent };

  const task = await db.Task.findOne({ project: project._id, ...NOT_ARCHIVED }, "_id taskNumber title status agent execution.runId")
    .sort({ taskNumber: 1 })
    .lean();
  const role = task ? roleOf(project, task.status) : undefined;
  const own =
    task?.agent && role !== "done"
      ? await db.Agent.findOne({ _id: String(task.agent), $or: [{ scope: { $ne: "user" } }, { owner: userId }] }, "_id name").lean()
      : null;
  return {
    wanted: true,
    task,
    waits: !!task && !task.execution?.runId && (role === "backlog" || role === "approved"),
    defaultAgent,
    agent: own ?? defaultAgent,
  };
}

/** Why a machine that is otherwise ready would not be given the work of this agent on this board */
export interface MachineObstacle {
  gap: LiveMachineGap;
  missing: string[];
  lacks: string[];
  lacksTogether: boolean;
  reason: string;
}

export interface SetupMachine {
  state: MachineState;
  obstacle: MachineObstacle | null;
}

/** The machine row of both setup screens. With no agent there is nothing to run, so only the machine itself is judged */
export async function setupMachineFor(
  db: ScopedDb,
  project: SetupProject,
  workers: Parameters<typeof judgeMachines>[2],
  { userId, claiming, agentId, now = new Date() }: { userId: unknown; claiming: Set<string> | null; agentId: string | null; now?: Date }
): Promise<SetupMachine> {
  if (!agentId) return { state: machineReadinessFor(workers, project, now, claiming).state, obstacle: null };

  const verdict = await judgeMachines(db, project, workers, { userId, claiming, now });
  const reach = agentReach(verdict, agentId);
  const gap = liveMachineGap({ ...verdict, ...reach, agentSplit: reach.agentSplit !== null });
  return {
    state: verdict.machine,
    obstacle: gap && {
      gap,
      missing: verdict.machineMissing ?? [],
      lacks: reach.agentSplit?.lacks ?? reach.agentLacks,
      lacksTogether: reach.agentLacksTogether,
      reason: reach.agentSplit?.reason ?? reach.gatesRefusedReason,
    },
  };
}
