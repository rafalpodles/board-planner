import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { withProjectAccessOrWorker } from "@/lib/middleware";
import { changeStatus } from "@/lib/task-service";
import { withApiExecution } from "@/lib/task-execution-view";
import { heldBeside, holdActorOf, refusalBody } from "@/lib/task-hold";
import { machineMayNotForce, MACHINE_FORCE_REFUSAL } from "@/lib/force-guard";
import { overrideAsked } from "@/lib/rule-override";

export const PATCH = withProjectAccessOrWorker("task.move", async (request, { params, user, workerId, db, heldAsAssignee }) => {
  const { projectId, taskId } = await params;
  await connectDB();

  // `force` is how a person says "take the task from that worker" after being told it is running.
  // Opt-in per request rather than a setting: the refusal is only useful if it is the default.
  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const { status, force, refundAttempt, endedWithQuestion, from, fromRun, overrideReason } = read.value;
  if (from !== undefined && typeof from !== "string") {
    return NextResponse.json({ error: "from must be a column id" }, { status: 400 });
  }
  if (fromRun !== undefined && typeof fromRun !== "string") {
    return NextResponse.json({ error: "fromRun must be a run id" }, { status: 400 });
  }

  // Never for a machine credential. CLAUDE.md already records that the PM agent gets no force
  // because "an unattended agent must not take work off a machine"; a worker is exactly such an
  // agent, and force here took a task off another worker mid-run (BP-305). The rule moved into
  // one named place once BP-320 found the sibling route missing it.
  if (machineMayNotForce(user, force)) {
    return NextResponse.json({ error: MACHINE_FORCE_REFUSAL }, { status: 403 });
  }

  // A machine's report on its own run: a person or a token moving a task has no attempt to give back
  if ((refundAttempt === true || endedWithQuestion === true) && !workerId) {
    return NextResponse.json({ error: "Only the worker running a task can refund its attempt" }, { status: 403 });
  }

  const asked = await overrideAsked(db, user, projectId, overrideReason);
  if ("refusal" in asked) return asked.refusal;

  const result = await changeStatus(db, projectId, taskId, status, String(user._id), {
    force: force === true,
    workerId,
    holdActor: holdActorOf(user, request),
    ...(asked.override ? { rules: { override: asked.override } } : {}),
    ...(heldAsAssignee ? { whileAssignedTo: String(user._id) } : {}),
    refundAttempt: refundAttempt === true,
    endedWithQuestion: endedWithQuestion === true,
    ...(from !== undefined ? { from } : {}),
    ...(fromRun !== undefined ? { fromRun } : {}),
  });
  if (!result.ok) {
    return NextResponse.json(refusalBody(result), { status: result.status });
  }

  // The stored execution has defaults on every field, so answering with the raw document tells the
  // board a machine is holding this task and paints the red run indicator on the card the reader
  // just moved (BP-558 review)
  return NextResponse.json({ ...(await withApiExecution(db, result.data)), ...heldBeside(result) });
}, { onTask: "move" });
