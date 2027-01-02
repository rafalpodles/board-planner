import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { withProjectAccessOrWorker } from "@/lib/middleware";
import { releaseTask, settleStoppedRun } from "@/lib/task-service";
import { withApiExecution } from "@/lib/task-execution-view";

export const POST = withProjectAccessOrWorker("run.manage", async (request, { params, user, workerId, db }) => {
  const { projectId, taskId } = await params;
  await connectDB();

  const body = await request.json().catch(() => ({}));
  const { refund: asked, stoppedRun } = (body ?? {}) as { refund?: unknown; stoppedRun?: unknown };
  const refund = asked !== false;

  // A machine releases what it holds and nothing else — and "machine" is decided by the credential,
  // not by which header arrived. Reading x-worker-id here meant a cp_ or cpat_ token, which takes
  // the person branch and never carries that header, fell through to the broad release of whatever
  // run held the task (BP-336). The verified id comes from the middleware; a machine without one
  // gets no release at all. A person's broad release is unchanged — it is how a stuck card is
  // cleared from the board.
  if (user.viaMachineCredential && !workerId) {
    return NextResponse.json(
      { error: "a machine credential may only release the run it holds" },
      { status: 403 }
    );
  }

  // A machine reporting a run somebody stopped names it, since the report may arrive once the task is
  // running again, here or anywhere else. 412: asking again could only end a run nobody stopped
  if (stoppedRun !== undefined) {
    if (!workerId || typeof stoppedRun !== "string") {
      return NextResponse.json({ error: "stoppedRun must be the id of a run this worker holds" }, { status: 400 });
    }
    const stopped = await settleStoppedRun(db, projectId, taskId, { workerId, runId: stoppedRun });
    if (!stopped) return NextResponse.json({ error: "That run no longer holds the task" }, { status: 412 });
    return NextResponse.json(await withApiExecution(db, stopped));
  }

  const task = await releaseTask(db, projectId, taskId, {
    refund,
    actorId: String(user._id),
    ...(workerId ? { workerId } : {}),
  });
  if (!task) {
    return NextResponse.json({ error: "Task not found or not releasable" }, { status: 404 });
  }

  return NextResponse.json(await withApiExecution(db, task));
});
