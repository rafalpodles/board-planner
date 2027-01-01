import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { permissionsIn } from "@/lib/grants";
import { getProjectColumns } from "@/lib/columns";
import { projectRepositoryUrl } from "@/lib/repository";
import { isWorkerLockedByInstance } from "@/lib/worker-gate";
import { JUDGED_MACHINE_FIELDS, judgeMachines } from "@/lib/machine-judgement";
import type { ApiHandoverReadiness } from "@/types";
import { claimingMachineIds } from "@/lib/machine-limit";

/**
 * What the task screen needs to say why a hand-over will not run, beyond the task itself: the
 * board's own readiness and whether the READER's own machines serve this board's repository. Never
 * anyone else's machine, and never who holds a role on the board (BP-763).
 */
export const GET = withProjectPermission("project.read", async (_request, { params, user, db }) => {
  const { projectId } = await params;
  await connectDB();

  const [project, workers, permissions, claiming] = await Promise.all([
    db.Project.findById(projectId, "repositoryUrl repositories githubRepo gitlabRepo worker columns").lean(),
    db.Worker.find({ owner: user._id }, JUDGED_MACHINE_FIELDS).lean(),
    permissionsIn(db, user, projectId),
    claimingMachineIds(db),
  ]);
  if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });

  const body: ApiHandoverReadiness = {
    permissions,
    repositoryUrl: projectRepositoryUrl(project),
    workerEnabled: !!project.worker?.enabled,
    lockedByInstance: isWorkerLockedByInstance(project.worker),
    columns: getProjectColumns(project).map((c) => ({ role: c.role })),
    ...(await judgeMachines(db, project, workers, { userId: user._id, claiming })),
  };
  return NextResponse.json(body);
});
