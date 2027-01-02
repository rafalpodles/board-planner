import { NextResponse } from "next/server";
import { withProjectAccessOrWorker } from "@/lib/middleware";
import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { holdActorOf, refusalBody } from "@/lib/task-hold";
import { taskVerdict } from "@/lib/task-permission";
import { rendersBlank } from "@/lib/identifiers";
import { answerQuestion } from "@/lib/task-questions";
import { withApiExecution } from "@/lib/task-execution-view";
import { ANSWER_NEEDS_A_PERSON, answersAsAPerson, MAX_ANSWER_CHARS, toApiQuestion } from "@/lib/task-question-record";

const textOf = (value: unknown) => (typeof value === "string" && !rendersBlank(value) ? value.trim() : "");

// A worker is let through the guard only to be told no in the same words as every other machine
export const POST = withProjectAccessOrWorker(
  "task.move",
  async (request, { params, user, db, heldAsAssignee }) => {
    if (!answersAsAPerson(user)) return NextResponse.json({ error: ANSWER_NEEDS_A_PERSON }, { status: 403 });

    const { projectId, taskId } = await params;
    const edit = await taskVerdict(db, user, projectId, taskId, "edit");
    if (edit.kind === "missing") return NextResponse.json({ error: "Task not found" }, { status: 404 });
    if (edit.kind === "refused") return NextResponse.json({ error: edit.message }, { status: 403 });

    const body = await readAuthenticatedJsonBody(request);
    if (!body.ok) return body.response;
    const questionId = body.value.question;
    if (typeof questionId !== "string" || !questionId) {
      return NextResponse.json({ error: "question must be the id of the question you answer" }, { status: 400 });
    }
    const option = textOf(body.value.option);
    const text = textOf(body.value.text);
    if (!option && !text) return NextResponse.json({ error: "Choose an option or write an answer" }, { status: 400 });
    if (text.length > MAX_ANSWER_CHARS) {
      return NextResponse.json({ error: `An answer can be at most ${MAX_ANSWER_CHARS} characters` }, { status: 400 });
    }

    const result = await answerQuestion(
      db,
      { projectId, taskId, questionId, actorId: String(user._id) },
      { option, text },
      { whileAssignedTo: heldAsAssignee || edit.asAssignee ? String(user._id) : null, holdActor: holdActorOf(user, request) }
    );
    if (!result.ok) return NextResponse.json(refusalBody(result), { status: result.status });
    const by = { _id: user._id, username: user.username, fullName: user.fullName };
    const { question } = result;
    return NextResponse.json({
      ...(await withApiExecution(db, result.task)),
      question: toApiQuestion({ ...question, answer: { ...question.answer!, by: by as never } }),
    });
  },
  { onTask: "move" }
);
