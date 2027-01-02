import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { check } from "@/lib/grants";
import { withProjectPermission } from "@/lib/middleware";
import { askToStop, STOP_NEEDS_A_PERSON } from "@/lib/run-stop";
import { readAuthenticatedJsonBody } from "@/lib/request-body";

export const POST = withProjectPermission("project.read", async (request, { params, user, db }) => {
  const { projectId, taskId } = await params;
  if (!isValidObjectId(taskId)) {
    return NextResponse.json({ error: "Invalid task id" }, { status: 400 });
  }
  if (user.viaMachineCredential) {
    return NextResponse.json({ error: STOP_NEEDS_A_PERSON }, { status: 403 });
  }

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const { startedAt } = read.value;
  if (typeof startedAt !== "string" || Number.isNaN(Date.parse(startedAt))) {
    return NextResponse.json({ error: "startedAt must be the time the run started" }, { status: 400 });
  }

  const result = await askToStop(db, projectId, taskId, startedAt, {
    userId: String(user._id),
    managesWorkers: await check(db, user, projectId, "worker.manage"),
  });
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ stopping: true });
});
