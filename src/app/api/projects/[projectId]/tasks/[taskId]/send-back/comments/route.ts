import { NextResponse } from "next/server";
import { withProjectAccessOrWorker } from "@/lib/middleware";
import { taskVerdict } from "@/lib/task-permission";
import { answersAsAPerson } from "@/lib/task-question-record";
import { commentsToPick, SEND_BACK_NEEDS_A_PERSON } from "@/lib/task-send-back";

// As the route that sends: whoever could not send has no use for the list, and reading it asks GitHub
export const GET = withProjectAccessOrWorker(
  "task.move",
  async (_request, { params, user, db }) => {
    if (!answersAsAPerson(user)) return NextResponse.json({ error: SEND_BACK_NEEDS_A_PERSON }, { status: 403 });

    const { projectId, taskId } = await params;
    const edit = await taskVerdict(db, user, projectId, taskId, "edit");
    if (edit.kind === "missing") return NextResponse.json({ error: "Task not found" }, { status: 404 });
    if (edit.kind === "refused") return NextResponse.json({ error: edit.message }, { status: 403 });

    const result = await commentsToPick(db, user, projectId, taskId);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    const { comments, incomplete, partial } = result;
    return NextResponse.json({ comments, incomplete, ...(partial ? { partial } : {}) });
  },
  { onTask: "move" }
);
