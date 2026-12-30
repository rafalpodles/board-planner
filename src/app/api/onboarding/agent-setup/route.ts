import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { resolveProjectId, withAuth } from "@/lib/middleware";
import { originFor } from "@/lib/organisation-host";
import { projectRepositoryUrl } from "@/lib/repository";
import { projectRunsWorkers } from "@/lib/worker-gate";
import { machineCondition, machineReadinessFor } from "@/lib/worker-service";
import { claimingMachineIds } from "@/lib/machine-limit";
import { columnIdsWithRole, roleOf } from "@/lib/columns";
import { check, permissionsIn } from "@/lib/grants";
import type { Permission } from "@/lib/permissions";
import { getBuildInfo } from "@/lib/build-info";
import { taskKeyOf } from "@/lib/task-key";
import { NOT_ARCHIVED } from "@/lib/task-archive";
import { agentSetupPrompt, agentSetupSteps } from "@/lib/agent-setup";
import type { ApiAgentSetup } from "@/types";

const PROJECT_FIELDS = "_id key name repositoryUrl repositories githubRepo gitlabRepo gitlabHost worker columns";

/**
 * The "Set up with your coding agent" screen: the prompt for this organisation, and what has been
 * done since the screen opened, read from the board. Without `project` the board is the newest one
 * this person created since `since`; an older board is never claimed as the agent's work. With
 * `project` it is that board, which the person was given rather than made.
 */
export const GET = withAuth(async (request, { user, db }) => {
  if (user.viaMachineCredential) {
    return NextResponse.json({ error: "Interactive session required" }, { status: 403 });
  }
  await connectDB();
  const origin = await originFor(db);
  if (!origin) {
    return NextResponse.json({ error: "This organisation has no address yet, so a coding agent has nothing to connect to" }, { status: 500 });
  }

  const now = new Date();
  const params = new URL(request.url).searchParams;
  const sinceParam = params.get("since");
  const parsed = sinceParam ? new Date(sinceParam) : null;
  const since = parsed && !Number.isNaN(parsed.getTime()) && parsed <= now ? parsed : now;

  const boardParam = params.get("project");
  const variant = boardParam ? "board" : "new";
  let project = null;
  let held: Permission[] = [];
  if (boardParam) {
    const projectId = await resolveProjectId(db, boardParam);
    held = projectId ? await permissionsIn(db, user, projectId) : [];
    const found = held.includes("project.read") ? await db.Project.findById(projectId, PROJECT_FIELDS).lean() : null;
    if (!found) return NextResponse.json({ error: "Board not found" }, { status: 404 });
    project = found;
  } else {
    const created = await db.Project.findOne({ createdBy: user._id, createdAt: { $gte: since } }, PROJECT_FIELDS)
      .sort({ createdAt: -1 })
      .lean();
    project = created && (await check(db, user, String(created._id), "project.read")) ? created : null;
  }

  const [mcp, workers, claiming] = await Promise.all([
    db.OAuthToken.exists({
      user: user._id,
      refreshExpiresAt: { $gt: now },
      ...(variant === "new"
        ? { createdAt: { $gte: since } }
        : { $or: [{ allowedProjects: { $exists: false } }, { allowedProjects: { $size: 0 } }, { allowedProjects: project!._id }] }),
    }),
    db.Worker.find(
      { owner: user._id },
      "_id name enabled owner lastSeenAt repos preflight command commandIssuedAt commandAckedAt bindingError halt"
    )
      .sort({ lastSeenAt: -1 })
      .lean(),
    project ? claimingMachineIds(db) : null,
  ]);
  const firstRunDone =
    workers.length > 0 && !!(await db.AgentRun.exists({ worker: { $in: workers.map((w) => w._id) } }));
  const connected = workers.find((w) => !["disabled", "stale"].includes(machineCondition(w, now).state)) ?? null;

  let agent: { _id: unknown; name: string } | null = null;
  let firstTask: { _id: unknown; taskNumber: number; title: string; status: string; agent?: unknown; execution?: { runId?: unknown } } | null = null;
  let wantsFirstTask = variant === "new";
  let machine: ReturnType<typeof machineReadinessFor>["state"] = "none";
  if (project) {
    const [agentRow, earlier] = await Promise.all([
      project.worker?.agent ? db.Agent.findById(project.worker.agent, "_id name").lean() : null,
      variant === "board" ? db.Task.exists({ project: project._id, createdAt: { $lt: since }, ...NOT_ARCHIVED }) : null,
    ]);
    agent = agentRow;
    if (variant === "board") wantsFirstTask = !earlier;
    firstTask = wantsFirstTask
      ? await db.Task.findOne({ project: project._id, ...NOT_ARCHIVED }, "_id taskNumber title status agent execution.runId")
          .sort({ taskNumber: 1 })
          .lean()
      : null;
    machine = machineReadinessFor(workers, project, now, claiming!).state;
  }

  const repositoryUrl = project ? projectRepositoryUrl(project) ?? "" : "";
  const runsOn = !!project && projectRunsWorkers(project.worker);
  const mayFinishBoard =
    held.includes("run.manage") &&
    (!!repositoryUrl || held.includes("integration.manage")) &&
    (runsOn || (!project?.worker?.lockedByInstance && held.includes("worker.manage")));
  const offered = !firstRunDone && (variant === "new" ? user.role === "admin" : mayFinishBoard);

  const steps = agentSetupSteps({
    variant,
    mcpConnected: !!mcp || (variant === "new" && !!project),
    project: project ? { key: project.key, name: project.name, repositoryUrl } : null,
    agentName: agent?.name ?? null,
    machine,
    runsOn,
    firstTask: project && firstTask ? { key: taskKeyOf(project.key, firstTask.taskNumber), title: firstTask.title } : null,
    wantsFirstTask,
    connectedMachine: connected ? { id: String(connected._id), name: connected.name } : null,
  });

  const firstTaskWaits =
    !!project && !!firstTask && !firstTask.execution?.runId && ["backlog", "approved"].includes(roleOf(project, firstTask.status) ?? "");

  const ownAgent = firstTask?.agent
    ? await db.Agent.exists({ _id: firstTask.agent, $or: [{ scope: { $ne: "user" } }, { owner: user._id }] })
    : null;
  const runsWith = ownAgent?._id ?? agent?._id ?? null;

  const body: ApiAgentSetup = {
    since: since.toISOString(),
    variant,
    offered,
    machineConnected: !!connected,
    prompt: agentSetupPrompt(origin, getBuildInfo().version, {
      board: variant === "board" && project ? { key: project.key, name: project.name, needsRepository: !repositoryUrl && held.includes("integration.manage"), repositoryByPerson: runsOn } : null,
      machineConnected: !!connected,
      firstTask: wantsFirstTask,
    }),
    projectKey: project?.key ?? null,
    steps,
    run:
      project && runsWith && firstTask && firstTaskWaits
        ? {
            projectId: String(project._id),
            projectKey: project.key,
            taskId: String(firstTask._id),
            taskNumber: firstTask.taskNumber,
            agentId: String(runsWith),
            status: columnIdsWithRole(project, "approved")[0] ?? null,
          }
        : null,
    needsAgent:
      firstTask && firstTaskWaits && !runsWith
        ? { taskNumber: firstTask.taskNumber, maySetDefault: held.includes("worker.manage") }
        : null,
  };
  return NextResponse.json(body);
});
