import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { withProjectPermission, withTaskPermission } from "@/lib/middleware";
import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { withApiExecution } from "@/lib/task-execution-view";
import { holdActorOf, refusalBody } from "@/lib/task-hold";
import { releaseHold, takeTask, type HoldResult } from "@/lib/task-hold-service";
import { taskVerdict } from "@/lib/task-permission";
import type { TaskAction } from "@/lib/permissions";
import type { ScopedDb } from "@/lib/db-scope";
import type { IUser } from "@/types";

export const HOLD_NEEDS_AN_AGENT = "Only an agent connected over MCP or with an API token takes a task this way; in the app, move the card and assign it.";
const SAY_WHICH_HOLD = "since is required: the time the hold you are taking back was taken, as the task shows it";

async function answer(db: ScopedDb, result: HoldResult) {
  if (!result.ok) return NextResponse.json(refusalBody(result), { status: result.status });
  return NextResponse.json({ ...(await withApiExecution(db, result.data)), hold: result.hold, ...(result.alreadyHeld ? { alreadyHeld: true } : {}) });
}

async function refusedTo(db: ScopedDb, user: IUser, projectId: string, taskId: string, actions: TaskAction[]) {
  for (const action of actions) {
    const verdict = await taskVerdict(db, user, projectId, taskId, action);
    if (verdict.kind === "refused") return NextResponse.json({ error: verdict.message }, { status: 403 });
  }
  return null;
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

  const refused = await refusedTo(db, user, projectId, taskId, ["move"]);
  if (refused) return refused;

  return answer(db, await takeTask(db, projectId, taskId, actor, { resume: resume === true }));
});

// The holder may always give back what it took, by a move too; releaseHold refuses any other connection
export const DELETE = withProjectPermission("project.read", async (request, { params, user, db }) => {
  const { projectId, taskId } = await params;
  if (!isValidObjectId(taskId)) return NextResponse.json({ error: "Invalid task id" }, { status: 400 });
  const actor = holdActorOf(user, request);
  const refused = actor.kind === "person" ? await refusedTo(db, user, projectId, taskId, ["edit", "move"]) : null;
  if (refused) return refused;
  if (actor.kind !== "person") return answer(db, await releaseHold(db, projectId, taskId, String(user._id), actor));

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const since = read.value?.since;
  const seen = typeof since === "string" ? new Date(since) : null;
  if (!seen || Number.isNaN(seen.getTime())) return NextResponse.json({ error: SAY_WHICH_HOLD }, { status: 400 });
  return answer(db, await releaseHold(db, projectId, taskId, String(user._id), actor, seen));
});
