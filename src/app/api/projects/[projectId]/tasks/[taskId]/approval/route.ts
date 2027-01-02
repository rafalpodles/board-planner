import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { giveApproval, withdrawApproval, type ApprovalResult } from "@/lib/approval-service";
import { connectDB } from "@/lib/db";
import { withProjectAccessOrWorker } from "@/lib/middleware";
import { readJsonBody } from "@/lib/request-body";

const NEEDS_A_PERSON = "Only a person signed in to the app may approve a pull request or withdraw an approval";

const LONGEST_COMMIT = 64;

type Handler = Parameters<typeof withProjectAccessOrWorker>[1];

// A worker is let in by the guard only to be told the same as any other machine
const byAPerson =
  (handler: Handler): Handler =>
  async (request, context) => {
    if (context.workerId || context.user.viaMachineCredential) return NextResponse.json({ error: NEEDS_A_PERSON }, { status: 403 });
    if (!isValidObjectId((await context.params).taskId)) return NextResponse.json({ error: "Invalid task id" }, { status: 400 });
    await connectDB();
    return handler(request, context);
  };

function answer(result: ApprovalResult) {
  if (result.ok) {
    const { ok: _ok, ...given } = result;
    return NextResponse.json(given);
  }
  const { status, error, commit } = result;
  return NextResponse.json({ error, ...(commit ? { commit } : {}) }, { status });
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isCommit = (value: unknown): value is string => isText(value) && value.length <= LONGEST_COMMIT;

export const POST = withProjectAccessOrWorker(
  "task.move",
  byAPerson(async (request, { params, user, db }) => {
    const { projectId, taskId } = await params;
    const body = await readJsonBody<{ url?: unknown; commit?: unknown; baseBranch?: unknown }>(request);
    if (!body.ok) return body.response;
    const { url, commit, baseBranch = null } = body.value ?? {};
    if (!isText(url)) return NextResponse.json({ error: "url must name the pull request" }, { status: 400 });
    if (commit !== null && !isCommit(commit)) {
      return NextResponse.json({ error: "commit must name the commit you looked at, or be null when none was shown" }, { status: 400 });
    }
    if (baseBranch !== null && !isText(baseBranch)) {
      return NextResponse.json({ error: "baseBranch must name the branch it goes into, or be null when none was shown" }, { status: 400 });
    }
    return answer(await giveApproval(db, { projectId, taskId, userId: String(user._id), url, commit, baseBranch }));
  }),
  { onTask: "move" }
);

export const DELETE = withProjectAccessOrWorker(
  "task.move",
  byAPerson(async (request, { params, user, db }) => {
    const { projectId, taskId } = await params;
    const body = await readJsonBody<{ url?: unknown; commit?: unknown; at?: unknown }>(request);
    if (!body.ok) return body.response;
    const { url, commit, at } = body.value ?? {};
    if (!isText(url)) return NextResponse.json({ error: "url must name the pull request" }, { status: 400 });
    if (!isCommit(commit) || !isText(at)) return NextResponse.json({ error: "commit and at must be those of the approval you saw" }, { status: 400 });
    return answer(await withdrawApproval(db, { projectId, taskId, userId: String(user._id), url, commit, at }));
  }),
  { onTask: "move" }
);
