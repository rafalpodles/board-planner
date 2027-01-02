import { NextResponse } from "next/server";
import { raiseBoardVersion } from "@/lib/board-version";
import { connectDB } from "@/lib/db";
import { protocolOf, resolveProjectId, withWorker } from "@/lib/middleware";
import { claimNextTask, releaseExpiredTasks } from "@/lib/task-service";
import { BoardCannotClaim } from "@/lib/claim-refusal";
import { liveMachinesFor, ownerReachableProjectIds, verdictFor } from "@/lib/worker-service";
import { claimedRules } from "@/lib/board-rules";
import { BOARD_RULES, capabilitiesOf, PLAN_STEP, SKILLS } from "@/lib/worker-capabilities";
import { snapshotFor } from "@/lib/agent-snapshot";
import { keepWithheld } from "@/lib/agent-skills";
import { agentsBeyond, lackedBy } from "@/lib/agent-providers";
import { agentsWithGates, commandGatesFrom, gateAmong, GATES_STEPPED_OVER_HEADER } from "@/lib/command-gates";
import { AGENTS_HELD_HEADER, agentsStillHeld, heldAgentsFrom } from "@/lib/held-agents";
import { releaseTask } from "@/lib/task-service";
import { answeredBeforeOf, lastQuestionOf, openSendBack, stopsSinceDelivery } from "@/lib/last-question";
import { acceptedCommits } from "@/lib/task-decisions";
import { canCorrect, everSentBack, tasksToContinue } from "@/lib/task-send-back";
import { taskContextOf } from "@/lib/task-context";
import { filesNamedBy } from "@/lib/task-pictures";
import { agentsThatPlan, asLastQuestion, claimedPlanOf, plans, withRemarksInPlace, withRemarksOnAPlan, type ClaimedPlan } from "@/lib/task-plan";
import { claimingMachineIds, HELD_BY_PLAN_ON_THE_MACHINE, isHeldByPlan } from "@/lib/machine-limit";

// The ref, never a populated document: `IWorker["owner"]` admits both since the fleet route
// populates it, and `String(<document>)` yields something that is not an id — which claimNextTask
// answers by claiming nothing, silently, for the whole fleet.
function ownerIdOf(owner: unknown): string | null {
  if (!owner) return null;
  const ref = owner as { _id?: unknown };
  return String(ref._id ?? owner);
}

// The machine's own user, the one its status changes and comments are authored by. Null for a
// machine that has none yet, whose row then reads as a deleted account rather than as nobody.
function identityOf(worker: { identity?: unknown }): string | null {
  return worker.identity ? String(worker.identity) : null;
}

export const POST = withWorker(async (request, { params, worker, db }) => {
  const { projectId: identifier } = await params;
  await connectDB();

  const projectId = await resolveProjectId(db, identifier);
  if (!projectId) return NextResponse.json({ error: "Project not found" }, { status: 404 });

  // Before the verdict on purpose: locking the only worker of a project must not also stop the
  // queue from healing tasks its previous run abandoned
  const swept = await releaseExpiredTasks(db, projectId).catch(() => "some, maybe" as const);
  if (swept !== 0) await raiseBoardVersion(db, projectId);

  const [project, others, reachable] = await Promise.all([
    db.Project.findById(projectId).select("_id repositoryUrl repositories githubRepo gitlabRepo gitlabHost worker boardRules").lean(),
    // A worker that lost a contested checkout must be refused here too, not merely left unassigned
    db.Worker.find({ _id: { $ne: worker._id } }).select(
      "_id name host repos enabled lastSeenAt createdAt owner preflight command commandIssuedAt commandAckedAt bindingError halt"
    ),
    ownerReachableProjectIds(db, worker),
  ]);
  const verdict = verdictFor(
    worker,
    project as never,
    protocolOf(request),
    new Date(),
    others as never,
    reachable,
    capabilitiesOf(request)
  );
  if (!verdict.ok) return NextResponse.json({ error: verdict.reason }, { status: 403 });
  // 409, the refusal a worker says once and shows in the menubar app (BP-512). Its assignments stay, so
  // decisions it already holds still settle.
  const claiming = await claimingMachineIds(db);
  if (isHeldByPlan(worker, claiming)) {
    return NextResponse.json({ error: HELD_BY_PLAN_ON_THE_MACHINE }, { status: 409 });
  }

  const { runId, heldAgents, cannotRunGates } = (await request.json().catch(() => ({}))) ?? {};
  if (typeof runId !== "string" || !runId.trim()) {
    return NextResponse.json({ error: "runId is required" }, { status: 400 });
  }
  // The claim writes this through an update pipeline, where a leading `$` is a field path rather
  // than text (BP-329). The worker mints `randomUUID()`, which this admits with room to spare.
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(runId)) {
    return NextResponse.json(
      { error: "runId must be 1-64 characters of letters, digits, hyphen or underscore" },
      { status: 400 }
    );
  }

  const held = heldAgentsFrom(heldAgents);
  if (!held) {
    return NextResponse.json({ error: "heldAgents must list agent ids with their gates" }, { status: 400 });
  }
  const unrunnableGates = commandGatesFrom(cannotRunGates);
  if (!unrunnableGates) {
    return NextResponse.json({ error: "cannotRunGates must list gate kinds" }, { status: 400 });
  }

  const machineOwnerId = ownerIdOf(worker.owner);
  const capabilities = capabilitiesOf(request);
  const knowsPlans = capabilities.includes(PLAN_STEP);

  const stillHeld = await agentsStillHeld(db, projectId, held, machineOwnerId);
  // Which of the machine's holds the board still honours, so a hold lifted here by a change to the
  // agent's gates leaves the machine's own account of it too. JSON, so that none is `[]` and not an
  // empty value a proxy may drop
  const answer = (response: NextResponse) => {
    if (held.length > 0) response.headers.set(AGENTS_HELD_HEADER, JSON.stringify(stillHeld));
    if (cannotRunGates !== undefined) response.headers.set(GATES_STEPPED_OVER_HEADER, JSON.stringify(unrunnableGates));
    return response;
  };

  const sameOwner = others.filter((other) => ownerIdOf(other.owner) === machineOwnerId);
  const otherMachines = liveMachinesFor(sameOwner, project as never, new Date(), claiming).map((other) => String(other._id));

  let task: Awaited<ReturnType<typeof claimNextTask>>;
  try {
    task = await claimNextTask(
      db,
      projectId,
      String(worker._id),
      runId,
      machineOwnerId,
      identityOf(worker),
      // What this machine says it can run, read from this request and never from a stored heartbeat,
      // and what a project's own commands stopped it running
      [...(await agentsBeyond(db, capabilities)), ...(await agentsWithGates(db, unrunnableGates)), ...(knowsPlans ? [] : await agentsThatPlan(db)), ...stillHeld],
      otherMachines,
      await tasksToContinue(db, projectId, capabilities)
    );
  } catch (error) {
    // 409 with the reason, never 204: 204 is what an empty queue answers, and a board with no
    // column to claim into read as an idle machine for as long as nobody happened to look at the
    // board's settings (BP-512)
    if (error instanceof BoardCannotClaim) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    throw error;
  }
  if (!task) return answer(new NextResponse(null, { status: 204 }));
  await raiseBoardVersion(db, projectId);

  // Resolved here rather than referenced, so the run means what it meant when it started even if
  // the agent is edited while it holds the task.
  //
  // The owner goes with it: a personal agent is a composition nobody vetted, and this is the last
  // point before it runs at which anyone can ask whether the machine about to run it is that
  // person's own.
  const claimed = { projectId, taskId: String(task._id) };
  const stopped = stopsSinceDelivery(db, projectId, claimed.taskId);
  const [agent, lastQuestion, answeredBefore, taskContext, namedFiles] = await Promise.all([
    snapshotFor(db, projectId, task.agent, machineOwnerId, { withSkills: capabilities.includes(SKILLS) }),
    // The task is held by now, so a failure here would strand it for the lease over something extra
    stopped.then((stops) => lastQuestionOf(db, claimed, stops)).catch((error) => {
      console.error(`Could not read the last question of ${projectId}/${String(task._id)}; claimed without it`, error);
      return null;
    }),
    stopped.then((stops) => answeredBeforeOf(db, claimed, stops)).catch((error) => {
      console.error(`Could not read the earlier answers of ${projectId}/${String(task._id)}; claimed without them`, error);
      return [];
    }),
    taskContextOf(db, { projectId, taskId: String(task._id), readerId: machineOwnerId }).catch((error) => {
      console.error(`Could not read what surrounds ${projectId}/${String(task._id)}; claimed without it`, error);
      return null;
    }),
    filesNamedBy(db, claimed, stopped).catch((error) => {
      console.error(`Could not read which files ${projectId}/${String(task._id)} names; claimed without them`, error);
      return null;
    }),
  ]);
  // Kept beside lastQuestion: a worker compares it with its next refusal, and one from before BP-1266 reads only this
  const previousRejectionReason = lastQuestion?.outcome === "refused" ? lastQuestion.text : "";
  if (!agent) {
    // Holding a task a machine cannot run would park it behind a lease for two hours. Hand it back
    // at once instead.
    //
    // Without the refund, deliberately. Refunding the attempt made this unbounded: the task returns
    // to the head of the approved column, sorts first again on the next poll thirty seconds later,
    // and every other claimable task on the project waits behind it — for good, because attempts
    // never accumulate and nothing ever escalates. Spending the attempt bounds it at
    // MAX_EXECUTION_ATTEMPTS, after which releaseTask parks the task in the escalation column where
    // a person sees it.
    //
    // The everyday way in was an agent nobody had composed yet; task-service now refuses to write
    // one of those onto a task at all. This is what happens to the ones that are left: an agent
    // emptied or deleted after it was chosen, or one naming a block this instance does not have.
    await releaseTask(db, projectId, String(task._id), {
      refund: false,
      workerId: String(worker._id),
      actorId: identityOf(worker),
    }).catch(() => {});
    await raiseBoardVersion(db, projectId);
    // Logged, because nothing else says why: the task moves back a column with a History row and
    // no comment, and no run to attach an error to.
    console.error(
      `Claim released: ${projectId}/${String(task._id)} names agent ${String(task.agent)}, which resolves to nothing runnable`
    );
    // 204, not an error: the worker's loop treats a failed claim as a cycle failure and retries on
    // the next poll. Nothing is claimable here until somebody fixes the agent, which is what 204
    // means.
    return answer(new NextResponse(null, { status: 204 }));
  }

  // The filter above judged the agent as it stood a moment ago. An agent edited in that window can
  // need a coding CLI this machine does not have, or a gate its checkout cannot run, and the run
  // would be refused on the machine, so it goes back now. Refunded, because nothing ran: and it
  // cannot loop, since the next claim filters it.
  const handBack = async (why: string, refund = true) => {
    await releaseTask(db, projectId, String(task._id), {
      refund,
      workerId: String(worker._id),
      actorId: identityOf(worker),
    }).catch(() => {});
    await raiseBoardVersion(db, projectId);
    console.error(`Claim released: ${projectId}/${String(task._id)} ${why}`);
    return answer(new NextResponse(null, { status: 204 }));
  };
  const hasPlanStep = plans(agent.sequence);
  const lacking =
    lackedBy(agent.sequence, capabilities) ??
    gateAmong(agent.sequence, unrunnableGates) ??
    (hasPlanStep && !knowsPlans ? PLAN_STEP : null);
  if (lacking) return handBack(`needs ${lacking}, which this machine cannot run here`);

  let sentBack: ReturnType<typeof openSendBack>;
  try {
    sentBack = openSendBack(await stopped);
  } catch {
    // Claimed without it, a run would start from base and replace the pull request's commits
    if (await everSentBack(db, String(task._id))) return handBack("was sent back, and to which pull request could not be read", false);
    sentBack = null;
  }
  if (sentBack && !canCorrect(sentBack, capabilities)) return handBack("was sent back to correct its pull request, which this machine's worker cannot do yet");
  const accepted = sentBack
    ? await acceptedCommits(db, String(task._id), [String(worker._id), ...sameOwner.map((other) => String(other._id))]).catch((error) => {
        console.error(`Could not read what was accepted on ${projectId}/${String(task._id)}; claimed without it`, error);
        return [];
      })
    : [];

  let standing: ClaimedPlan;
  try {
    standing = await claimedPlanOf(db, projectId, task);
  } catch (error) {
    // Claimed without it, a run would go against what a person approved. An agent that plans is not refunded,
    // as above: a plan that is never readable would hold up every task behind this one
    console.error(error);
    return handBack("has a plan that could not be read", !hasPlanStep);
  }
  // An approval outlives the agent's Plan step: what was agreed about the task still holds
  const plan = hasPlanStep || standing.approved ? standing : null;
  const toldInAComment = () =>
    standing.approved ? asLastQuestion(standing.approved, lastQuestion) : withRemarksOnAPlan(standing.previous, lastQuestion);
  // A worker that knows plans reads `answeredBefore` as well, so what was said of a plan stands where it was said
  const told = !knowsPlans
    ? { lastQuestion: toldInAComment(), answeredBefore }
    : plan
      ? { lastQuestion, answeredBefore }
      : withRemarksInPlace(standing.previous, { lastQuestion, answeredBefore });

  const { boardRules, rulesLeftOut } = claimedRules(project?.boardRules);
  const takesRules = capabilities.includes(BOARD_RULES);
  const rulesWithheld = takesRules ? { rulesLeftOut } : { rulesUnsupported: boardRules.length > 0 };
  await keepWithheld(db, String(task._id), runId, { ...agent, ...rulesWithheld }).catch((error) => {
    console.error(`Could not keep what ${projectId}/${String(task._id)} was claimed without`, error);
  });

  // toJSON, not a spread: claimNextTask returns a hydrated document, and spreading one yields
  // `$__`, `$isNew` and `_doc` — every real field one level down, where the worker never looks. It
  // read taskNumber as undefined, refused the key "BP-undefined", and left the task held for the
  // full lease. This route used to hand the document straight to NextResponse.json, which called
  // toJSON itself; adding a field alongside it is what removed that.
  const correction = sentBack && {
    pullRequest: sentBack.pullRequest,
    ...(accepted.length > 0 ? { accepted } : {}),
    ...(sentBack.round ? { round: sentBack.round } : {}),
  };
  return answer(NextResponse.json({ ...task.toJSON(), agent, previousRejectionReason, ...told, taskContext, namedFiles, ...(plan ? { plan } : {}), ...(correction ? { sentBack: correction } : {}), ...(takesRules ? { boardRules } : {}) }));
});
