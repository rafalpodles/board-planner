import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { withTaskPermission } from "@/lib/middleware";
import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { withApiExecution } from "@/lib/task-execution-view";
import { holdActorOf, refusalBody } from "@/lib/task-hold";
import { releaseHold, takeTask, type HoldResult } from "@/lib/task-hold-service";
import { taskVerdict } from "@/lib/task-permission";
import type { ScopedDb } from "@/lib/db-scope";

export const HOLD_NEEDS_AN_AGENT = "Only an agent connected over MCP or with an API token takes a task this way; in the app, move the card and assign it.";

async function answer(db: ScopedDb, result: HoldResult) {
  if (!result.ok) return NextResponse.json(refusalBody(result), { status: result.status });
  return NextResponse.json({ ...(await withApiExecution(db, result.data)), hold: result.hold, ...(result.alreadyHeld ? { alreadyHeld: true } : {}) });
}

export const POST = withTaskPermission("edit", async (request, { params, user, db }) => {
  const { projectId, taskId } = await params;
  if (!isValidObjectId(taskId)) return NextResponse.json({ error: "Invalid task id" }, { status: 400 });

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const resume = read.value?.resume;
  if (resume !== undefined && typeof resume !== "boolean") {
    return NextResponse.json({ error: "resume must be true or false" }, { status: 400 });
  }
  const actor = holdActorOf(user, request);
  if (actor.kind !== "connection") return NextResponse.json({ error: HOLD_NEEDS_AN_AGENT }, { status: 403 });

  const mayMove = await taskVerdict(db, user, projectId, taskId, "move");
  if (mayMove.kind === "refused") return NextResponse.json({ error: mayMove.message }, { status: 403 });

  return answer(db, await takeTask(db, projectId, taskId, actor, { resume: resume === true }));
});

export const DELETE = withTaskPermission("edit", async (request, { params, user, db }) => {
  const { projectId, taskId } = await params;
  if (!isValidObjectId(taskId)) return NextResponse.json({ error: "Invalid task id" }, { status: 400 });
  return answer(db, await releaseHold(db, projectId, taskId, String(user._id), holdActorOf(user, request)));
});
