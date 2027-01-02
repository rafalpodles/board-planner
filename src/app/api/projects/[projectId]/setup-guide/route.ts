import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { check } from "@/lib/grants";
import { projectRepositoryUrl } from "@/lib/repository";
import { isWorkerLockedByInstance } from "@/lib/worker-gate";
import { firstRunOn, JUDGED_MACHINE_FIELDS, setupMachineFor, setupSince } from "@/lib/setup-machine";
import { claimingMachineIds } from "@/lib/machine-limit";
import { getOrganisation } from "@/lib/organisation";
import { modelKeyAvailability } from "@/lib/model-keys";
import { organisationDomain } from "@/lib/organisation-host";
import {
  columnsCustomised,
  fieldsCustomised,
  MAX_DISMISSED_SETUP_GUIDES,
  setupGuideComplete,
  setupGuideEnabled,
  setupGuideSteps,
} from "@/lib/setup-guide";
import type { ApiSetupGuide } from "@/types";

const NOTHING: ApiSetupGuide = { show: false, steps: [] };

/**
 * The setup guide in the sidebar. Only somebody who can change the board's settings is shown one,
 * and every step is derived from data that already exists: nothing is stored per step. The machine
 * step reads the reader's own machines only, judged as the handover readiness and the "Set up with
 * your coding agent" checklist judge them; the organisation's steps are an instance admin's alone.
 */
export const GET = withProjectPermission("project.read", async (request, { params, user, db }) => {
  if (!setupGuideEnabled()) return NextResponse.json(NOTHING);
  const { projectId } = await params;
  await connectDB();

  if (!(await check(db, user, projectId, "project.settings"))) return NextResponse.json(NOTHING);

  // Hidden, or finished and then hidden: nothing else is worth reading
  const me = await db.User.findById(user._id, "dismissedSetupGuides").lean();
  if ((me?.dismissedSetupGuides ?? []).some((id) => String(id) === String(projectId))) {
    return NextResponse.json(NOTHING);
  }

  const instanceAdmin = user.role === "admin";
  const [project, workers, claiming, hasTasks, grantCount, hasSprint, handedOver, mcpClient, settings, organisation, modelKey] =
    await Promise.all([
      db.Project.findById(
        projectId,
        "repositoryUrl repositories githubRepo gitlabRepo worker columns customFields categories notificationChannels webhooks pm createdAt"
      ).lean(),
      db.Worker.find({ owner: user._id }, JUDGED_MACHINE_FIELDS).lean(),
      claimingMachineIds(db),
      db.Task.exists({ project: projectId }),
      db.Grant.countDocuments({ objectType: "project", object: projectId }),
      db.Sprint.exists({ project: projectId }),
      db.Task.exists({ project: projectId, agent: { $ne: null } }),
      db.OAuthToken.exists({ user: user._id, refreshExpiresAt: { $gt: new Date() } }),
      instanceAdmin ? db.Settings.findOne({}, "sso").lean() : null,
      instanceAdmin ? getOrganisation(db.organisation) : null,
      instanceAdmin ? modelKeyAvailability(db) : null,
    ]);
  if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });

  const now = new Date();
  const { agent } = workers.length > 0 ? await firstRunOn(db, project, user._id, setupSince(request, now)) : { agent: null };
  const machine = await setupMachineFor(db, project, workers, { userId: user._id, claiming, agentId: agent ? String(agent._id) : null, now });

  const steps = setupGuideSteps({
    hasTasks: !!hasTasks,
    grantCount,
    columnsCustomised: columnsCustomised(project.columns),
    fieldsCustomised: fieldsCustomised(project.customFields, project.categories),
    hasSprint: !!hasSprint,
    repositoryUrl: projectRepositoryUrl(project),
    hasChannel: (project.notificationChannels?.length ?? 0) > 0,
    hasWebhook: (project.webhooks?.length ?? 0) > 0,
    mcpConnected: !!mcpClient,
    pmEnabled: !!project.pm?.enabled,
    // Something to run on, whoever supplies it; a key of its own that cannot be read is still one to re-enter elsewhere
    aiKeySet: !!modelKey && (modelKey.available || modelKey.unreadable),
    workerEnabled: !!project.worker?.enabled,
    lockedByInstance: isWorkerLockedByInstance(project.worker),
    machine: machine.state,
    machineFallsShort: machine.obstacle !== null,
    handedOver: !!handedOver,
    ssoConfigured: !!settings?.sso,
    paidPlan: organisation?.entitlements.plan === "pro" && organisation.entitlements.trial !== true,
    readerIsInstanceAdmin: instanceAdmin,
    hosted: organisationDomain() !== null,
  });

  const body: ApiSetupGuide = { show: !setupGuideComplete(steps), steps };
  return NextResponse.json(body);
});

export const PUT = withProjectPermission("project.read", async (_request, { params, user, db }) => {
  const { projectId } = await params;
  await connectDB();

  // Only somebody who is shown a guide has one to hide; a narrowed token or a member hides nothing
  if (!(await check(db, user, projectId, "project.settings"))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const me = await db.User.findById(user._id, "dismissedSetupGuides").lean();
  if (!(me?.dismissedSetupGuides ?? []).some((id) => String(id) === String(projectId))) {
    await db.User.updateOne(
      { _id: user._id, dismissedSetupGuides: { $ne: projectId } },
      { $push: { dismissedSetupGuides: { $each: [projectId], $slice: -MAX_DISMISSED_SETUP_GUIDES } } }
    );
  }
  return NextResponse.json({ ok: true });
});
