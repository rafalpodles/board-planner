import { NextResponse } from "next/server";
import { withProjectAccessOrWorker } from "@/lib/middleware";
import { rendersBlank } from "@/lib/identifiers";
import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { withApiExecution } from "@/lib/task-execution-view";
import { holdActorOf, refusalBody } from "@/lib/task-hold";
import { taskVerdict } from "@/lib/task-permission";
import { answersAsAPerson, MAX_ANSWER_CHARS } from "@/lib/task-question-record";
import { MAX_PICKED } from "@/lib/send-back-words";
import { SEND_BACK_NEEDS_A_PERSON, sendBack, type Picked } from "@/lib/task-send-back";

const MAX_ID_CHARS = 200;

function pickedIn(value: unknown): Picked[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_PICKED) return null;
  const named = (field: unknown): field is string => typeof field === "string" && field !== "" && field.length <= MAX_ID_CHARS;
  const picked = value.flatMap((entry) => (named(entry?.id) && named(entry?.version) ? [{ id: entry.id, version: entry.version }] : []));
  return picked.length === value.length ? picked : null;
}

// A worker is let through the guard only to be told no in the same words as every other machine
export const POST = withProjectAccessOrWorker(
  "task.move",
  async (request, { params, user, db, heldAsAssignee }) => {
    if (!answersAsAPerson(user)) return NextResponse.json({ error: SEND_BACK_NEEDS_A_PERSON }, { status: 403 });

    const { projectId, taskId } = await params;
    const edit = await taskVerdict(db, user, projectId, taskId, "edit");
    if (edit.kind === "missing") return NextResponse.json({ error: "Task not found" }, { status: 404 });
    if (edit.kind === "refused") return NextResponse.json({ error: edit.message }, { status: 403 });

    const body = await readAuthenticatedJsonBody(request);
    if (!body.ok) return body.response;
    const { pullRequest, remarks } = body.value;
    if (typeof pullRequest !== "string" || !pullRequest) {
      return NextResponse.json({ error: "pullRequest must be the address of the pull request to correct" }, { status: 400 });
    }
    const picked = pickedIn(body.value.comments);
    if (!picked) {
      return NextResponse.json({ error: `comments must be at most ${MAX_PICKED} of { id, version }, as the list gave them` }, { status: 400 });
    }
    if (typeof remarks !== "string" || (picked.length === 0 && rendersBlank(remarks))) {
      return NextResponse.json({ error: "Write what to change" }, { status: 400 });
    }
    if (remarks.trim().length > MAX_ANSWER_CHARS) {
      return NextResponse.json({ error: `Remarks can be at most ${MAX_ANSWER_CHARS} characters` }, { status: 400 });
    }

    const result = await sendBack(
      db,
      { projectId, taskId, actorId: String(user._id) },
      { pullRequest, remarks: rendersBlank(remarks) ? "" : remarks.trim(), picked },
      { whileAssignedTo: heldAsAssignee || edit.asAssignee ? String(user._id) : null, holdActor: holdActorOf(user, request) }
    );
    if (!result.ok) {
      const { changed, read } = result;
      return NextResponse.json({ ...refusalBody(result), ...(changed ? { changed, ...read } : {}) }, { status: result.status });
    }
    return NextResponse.json(await withApiExecution(db, result.task));
  },
  { onTask: "move" }
);
