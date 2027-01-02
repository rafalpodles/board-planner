import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { withWorker } from "@/lib/middleware";
import { readJsonBody } from "@/lib/request-body";
import { recordJournal } from "@/lib/run-journal";

const refused = (error: string) => NextResponse.json({ error }, { status: 400 });

export const POST = withWorker(async (request, { worker, db }) => {
  if (!worker.enabled) return NextResponse.json({ error: "this worker may not run", abort: true }, { status: 403 });

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const { taskId, runId, entries } = body.value;
  if (typeof taskId !== "string" || !isValidObjectId(taskId)) return refused("taskId is required");
  if (typeof runId !== "string" || !runId.trim()) return refused("runId is required");
  if (!Array.isArray(entries)) return refused("entries must be a list");

  const result = await recordJournal(db, { taskId, runId, workerId: String(worker._id) }, entries);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ full: result.full });
});
