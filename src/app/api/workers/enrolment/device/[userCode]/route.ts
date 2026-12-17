import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { withAuth } from "@/lib/middleware";
import { accessibleProjectIds, projectIdsPermitting } from "@/lib/grants";
import { isWorkerLockedByInstance, projectRunsWorkers } from "@/lib/worker-gate";
import { findPendingByUserCode, formatUserCode } from "@/lib/device-enrolment";
import { projectRepositoryUrl } from "@/lib/repository";
import { machineLimitRefusal } from "@/lib/machine-limit";

// What the confirmation page renders: which machine is asking, which projects this person can give
// it, and whether this machine already has a worker — the case that silently killed a running one.
//
// withAuth, not withAdmin (BP-358): a machine now runs only its owner's own work inside permissions
// that person already holds, so admitting one is no longer an instance-level decision. The list is
// narrowed to the boards the person confirming may run work on (run.manage), which is also exactly what the machine will be
// able to reach afterwards.
export const GET = withAuth(async (_request, { params, user, db }) => {
  await connectDB();
  const { userCode } = await params;

  if (user.viaMachineCredential) {
    return NextResponse.json({ error: "Interactive session required" }, { status: 403 });
  }

  const enrolment = await findPendingByUserCode(db, userCode);
  if (!enrolment) {
    return NextResponse.json({ error: "This code is not valid any more" }, { status: 404 });
  }

  const reachable = await accessibleProjectIds(db, user, "run.manage");
  const projects = await db.Project.find(reachable === null ? {} : { _id: { $in: reachable } })
    .select("_id name key repositoryUrl githubRepo gitlabRepo gitlabHost worker")
    .lean();
  // The same rule PUT /api/projects/:id applies to `worker`: the project's owner (or an instance
  // admin) commits it to machines, and nobody is offered it while an instance admin's lock is on.
  const administered = await projectIdsPermitting(
    db,
    user,
    projects.map((p) => String(p._id)),
    "worker.manage"
  );
  // A boolean pair, not the record. The name and host it is looked up by come from the
  // UNAUTHENTICATED start route, so returning `_id`, `name`, `host` and `lastSeenAt` turned this
  // into a probe for whose machines exist and when they last ran — reconnaissance that was behind
  // withAdmin until BP-358. What the page needs is only whether connecting replaces something, and
  // whether it will be refused for belonging to somebody else.
  const existing = await db.Worker.findOne({
    name: enrolment.machineName,
    host: enrolment.machineHost,
  }).select("_id owner");
  const existingWorker = existing
    ? { mine: String(existing.owner ?? "") === String(user._id) || !existing.owner }
    : null;

  const overLimit = await machineLimitRefusal(db, {
    machine: { name: enrolment.machineName, host: enrolment.machineHost, owner: user._id },
  });

  return NextResponse.json({
    userCode: formatUserCode(enrolment.userCode),
    machineName: enrolment.machineName,
    machineHost: enrolment.machineHost,
    status: enrolment.status,
    expiresAt: enrolment.expiresAt.toISOString(),
    // A project with no repository cannot be served, so it is offered as unavailable rather than
    // hidden — "where is my project" is a worse question than "why is it greyed out"
    projects: projects.map((p) => ({
      _id: String(p._id),
      name: p.name,
      key: p.key,
      // Judged the way the approve route judges it, which also accepts the legacy githubRepo /
      // gitlabRepo pair — reading repositoryUrl alone told an instance that had not run
      // src/migrations/0003-repository-url.ts that no project names a repository at all.
      repositoryUrl: projectRepositoryUrl(p),
      workersEnabled: projectRunsWorkers(p.worker),
      // Whether confirming here can also turn machines on for that project. Rendered rather than
      // discovered afterwards: a project left switched off takes the machine and then runs
      // nothing, which is the one outcome nobody can diagnose from the machine's own logs.
      canEnable: administered.has(String(p._id)) && !isWorkerLockedByInstance(p.worker),
      // Said apart from canEnable, because who can fix it differs: the owner, or only an admin
      locked: isWorkerLockedByInstance(p.worker),
    })),
    existingWorker,
    machineLimit: overLimit ? ((await overLimit.json()) as { error: string }).error : null,
  });
});
