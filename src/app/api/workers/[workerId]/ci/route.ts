import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { withWorker } from "@/lib/middleware";
import { readJsonBody } from "@/lib/request-body";
import { ciOf } from "@/lib/ci-round";

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_URL_CHARS = 500;
const MAX_NAMED = 300;

const refused = (error: string, status = 400) => NextResponse.json({ error }, { status });

/** What CI says of a pull request this machine delivered, and with `start` the round that corrects it (BP-1274). */
export const POST = withWorker(async (request, { worker, db }) => {
  if (!worker.enabled) return NextResponse.json({ error: "this worker may not run", abort: true }, { status: 403 });
  if (!worker.identity || !worker.owner) return refused("this worker has no identity or no owner", 403);

  const body = await readJsonBody<Record<string, unknown> | null>(request);
  if (!body.ok) return body.response;
  const { taskId, runId, pullRequest, head, start } = body.value ?? {};
  if (typeof taskId !== "string" || !isValidObjectId(taskId)) return refused("taskId is required");
  if (typeof runId !== "string" || !runId.trim()) return refused("runId is required");
  if (typeof pullRequest !== "string" || !pullRequest || pullRequest.length > MAX_URL_CHARS) return refused("pullRequest must be an address");
  if (typeof head !== "string" || !COMMIT.test(head)) return refused("head must be a commit");
  if (start !== undefined && (!Array.isArray(start) || start.length === 0 || start.length > MAX_NAMED || start.some((id) => typeof id !== "string"))) {
    return refused("start must name the checks to correct");
  }

  const answer = await ciOf(
    db,
    worker,
    { taskId, runId, pullRequest, head },
    start as string[] | undefined
  );
  return NextResponse.json(answer);
});
