import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { withProjectPermission } from "@/lib/middleware";
import { acceptHandover } from "@/lib/task-service";
import { withApiExecution } from "@/lib/task-execution-view";

export const ACCEPT_NEEDS_A_PERSON = "accepting a hand-over needs an interactive session";

export const POST = withProjectPermission("run.manage", async (_request, { params, user, db }) => {
  const { projectId, taskId } = await params;
  if (!isValidObjectId(taskId)) {
    return NextResponse.json({ error: "Invalid task id" }, { status: 400 });
  }

  // A person's door, not a wall: a machine credential acts with its owner's rights, so it may unassign
  // the task and assign it back through the task PUT, which counts as their own assignment (BP-1149)
  if (user.viaMachineCredential) {
    return NextResponse.json({ error: ACCEPT_NEEDS_A_PERSON }, { status: 403 });
  }

  const result = await acceptHandover(db, projectId, taskId, String(user._id));
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  return NextResponse.json(await withApiExecution(db, result.data));
});
