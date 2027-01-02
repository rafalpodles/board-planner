import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { connectDB } from "@/lib/db";
import { withProjectPermission, withTaskPermission } from "@/lib/middleware";
import { readJsonBody } from "@/lib/request-body";
import { logInstanceAudit } from "@/lib/instanceAudit";
import {
  mayDecide,
  recordVerdict,
  toApiDecision,
  prUrlNamesProjectRepo,
  Verdict,
  DECISION_FIELDS_FOR_THE_POLL,
} from "@/lib/task-decisions";
import { InstanceAuditAction } from "@/types";

const VERDICTS: Verdict[] = ["accept", "decline", "abandon"];

const AUDIT: Record<Verdict, InstanceAuditAction> = {
  accept: "worker_decision_accepted",
  decline: "worker_decision_declined",
  abandon: "worker_decision_abandoned",
};

/**
 * What is waiting, without the change itself.
 *
 * The panel polls this while a verdict is with the machine, and the task-detail route it would
 * otherwise re-read selects `+decision.patch` — up to 220 KB every ten seconds, per open tab, for
 * exactly as long as the machine never settles. Nothing the poll is watching for lives in the
 * patch: `state`, `prUrl` and `error` are the whole of what changes.
 */
export const GET = withProjectPermission("project.read", async (_request, { params, user, db }) => {
  const { projectId, taskId } = await params;
  if (!isValidObjectId(taskId)) {
    return NextResponse.json({ error: "Invalid task id" }, { status: 400 });
  }

  await connectDB();
  // Its own projection, and NOT `DECISION_FIELDS_A_READER_NEEDS`: withholding the patch is the
  // whole reason this route exists, and that constant re-includes it. Both are named beside
  // `toApiDecision`, and one derived test says what each of them must contain.
  const task = await db.Task.findOne({ _id: taskId, project: projectId })
    .select(DECISION_FIELDS_FOR_THE_POLL)
    .populate("decision.decidedBy", "username fullName");
  if (!task?.decision?.gate) {
    return NextResponse.json({ decision: null });
  }

  // `owner` alongside the two the panel renders, so `mayDecide` does not read the same document a
  // second time on a poll that runs every ten seconds.
  const worker = await db.Worker.findById(task.decision.workerId)
    .select("name lastSeenAt owner")
    .lean<{ name?: string; lastSeenAt?: Date | null; owner?: unknown } | null>();

  return NextResponse.json({
    decision: toApiDecision(
      task.decision,
      worker,
      await mayDecide(db, task.decision.workerId, user, worker),
      await prUrlNamesProjectRepo(db, task.decision.prUrl, projectId)
    ),
  });
});

export const POST = withTaskPermission("edit", async (request, { params, user, db }) => {
  const { projectId, taskId } = await params;
  if (!isValidObjectId(taskId)) {
    return NextResponse.json({ error: "Invalid task id" }, { status: 400 });
  }

  // Same rule as `force`, and heavier: this runs an agent's change under the machine owner's
  // pinned GitHub identity. An unattended agent must not do that on a person's behalf, and the PM
  // agent is deliberately given no way to name this route at all.
  if (user.viaMachineCredential) {
    return NextResponse.json(
      { error: "answering a refused change needs an interactive session" },
      { status: 403 }
    );
  }

  const body = await readJsonBody<{ verdict?: unknown; commit?: unknown }>(request);
  if (!body.ok) return body.response;

  const verdict = body.value.verdict;
  if (typeof verdict !== "string" || !VERDICTS.includes(verdict as Verdict)) {
    return NextResponse.json(
      { error: `verdict must be one of ${VERDICTS.join(", ")}` },
      { status: 400 }
    );
  }

  const { commit } = body.value;
  if (commit !== undefined && typeof commit !== "string") {
    return NextResponse.json({ error: "commit must be the commit of the change that was read" }, { status: 400 });
  }

  await connectDB();
  // Field by field, not `decision`. A parent inclusion is still an inclusion: mongoose sends
  // `{decision: 1}` and the `select: false` on the subfields is overridden, so this would read up
  // to 220 KB of patch on every verdict — and quietly contradict the schema's own comment that the
  // two readers which need it say so.
  const task = await db.Task.findOne({ _id: taskId, project: projectId }).select(
    "taskNumber decision.gate decision.workerId decision.commit decision.taskKey " +
      "decision.files decision.fileCount decision.acceptable decision.unacceptableReason decision.state"
  );
  if (!task) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }
  const decision = task.decision;
  if (!decision?.gate) {
    return NextResponse.json({ error: "nothing is waiting on a decision here" }, { status: 404 });
  }

  if (!(await mayDecide(db, decision.workerId, user))) {
    return NextResponse.json(
      {
        error:
          "only the owner of the machine holding this work, or an admin, can answer a refused change",
      },
      { status: 403 }
    );
  }

  // What was on the reader's screen. A page from before this was sent leaves it out.
  if (commit !== undefined && commit !== decision.commit) {
    return NextResponse.json({ error: "another change is waiting here now: read it, then answer" }, { status: 409 });
  }

  // Read off the record rather than the request: a record the gate marked unacceptable carries a
  // workflow file or a patch that was cut, and neither becomes acceptable because somebody posted
  // the word "accept".
  if (verdict === "accept" && !decision.acceptable) {
    return NextResponse.json(
      { error: decision.unacceptableReason || "this change cannot be accepted" },
      { status: 409 }
    );
  }

  // Pinned to the record this request read and judged — see DecisionPin.
  const result = await recordVerdict(db, taskId, verdict as Verdict, String(user._id), {
    workerId: decision.workerId,
    commit: decision.commit,
  });
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  const worker = await db.Worker.findById(decision.workerId)
    .select("name lastSeenAt")
    .lean<{ name?: string; lastSeenAt?: Date | null } | null>();

  void logInstanceAudit(db, {
    action: AUDIT[verdict as Verdict],
    // The machine, because that is what the entry is about: what was spent is its owner's pinned
    // GitHub identity. The task and the commit are in the detail.
    target: worker?.name || decision.workerId,
    user: String(user._id),
    actorUsername: user.username,
    // The true count, not the length of the list the route bounded for rendering: this row is the
    // durable record of what somebody consented to, and a 700-file change audited as "500 file(s)"
    // is the wrong number in the one place it cannot be corrected later.
    detail: `${decision.taskKey || `task ${task.taskNumber}`} at ${decision.commit.slice(0, 12)}: ${
      decision.gate
    } gate, ${decision.fileCount || decision.files.length} file(s)`,
  });

  return NextResponse.json({
    decision: toApiDecision(
      result.decision,
      worker,
      true,
      await prUrlNamesProjectRepo(db, result.decision?.prUrl, projectId)
    ),
  });
});
