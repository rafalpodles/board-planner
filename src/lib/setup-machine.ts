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

export interface FirstRun {
  task: FirstTask | null;
  /** The task has neither been approved and taken, nor moved on */
  waits: boolean;
  defaultAgent: NamedAgent | null;
  /** What Run would hand the first task to: the agent the task names, unless it is somebody else's own, or the board's default */
  agent: NamedAgent | null;
}

type SetupProject = Parameters<typeof judgeMachines>[1] & Pick<IProject, "_id" | "columns" | "worker">;

export async function firstRunOn(db: ScopedDb, project: SetupProject, userId: IUser["_id"]): Promise<FirstRun> {
  const [task, defaultAgent] = await Promise.all([
    db.Task.findOne({ project: project._id, ...NOT_ARCHIVED }, "_id taskNumber title status agent execution.runId")
      .sort({ taskNumber: 1 })
      .lean(),
    project.worker?.agent ? db.Agent.findById(project.worker.agent, "_id name").lean() : null,
  ]);
  const role = task ? roleOf(project, task.status) : undefined;
  const own =
    task?.agent && role !== "done"
      ? await db.Agent.findOne({ _id: String(task.agent), $or: [{ scope: { $ne: "user" } }, { owner: userId }] }, "_id name").lean()
      : null;
  return {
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
