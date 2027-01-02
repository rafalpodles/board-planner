import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { withWorker } from "@/lib/middleware";
import { readJsonBody } from "@/lib/request-body";
import { rendersBlank } from "@/lib/identifiers";
import { refusalBody } from "@/lib/task-hold";
import { askQuestion } from "@/lib/task-questions";
import { MAX_QUESTION_OPTIONS } from "@/lib/task-question-record";

// Above what a worker sends (worker/src/question.ts), so that nothing a person is shown is cut here
const MAX_TEXT_CHARS = 2_000;
const MAX_REASON_CHARS = 1_000;
const MAX_OPTION_CHARS = 200;
const MAX_STEP_CHARS = 200;

const textOf = (value: unknown, max: number) =>
  typeof value === "string" && !rendersBlank(value) ? value.slice(0, max).trim() : "";

const refused = (error: string) => NextResponse.json({ error }, { status: 400 });

// Not on a project path, for the reason the decisions route gives: only a machine may say a run asked
export const POST = withWorker(async (request, { worker, db }) => {
  if (!worker.enabled) return NextResponse.json({ error: "this worker may not run", abort: true }, { status: 403 });
  if (!worker.identity) return NextResponse.json({ error: "this worker has no identity yet" }, { status: 403 });

  const body = await readJsonBody<Record<string, unknown> | null>(request);
  if (!body.ok) return body.response;
  const asked = body.value ?? {};

  if (typeof asked.taskId !== "string" || !isValidObjectId(asked.taskId)) return refused("taskId is required");
  if (typeof asked.runId !== "string" || !asked.runId.trim()) return refused("runId is required");
  if (asked.kind !== "question") return refused("kind must be question");
  const text = textOf(asked.question, MAX_TEXT_CHARS);
  if (!text) return refused("question is required");

  const sent = asked.options ?? [];
  if (!Array.isArray(sent) || sent.length > MAX_QUESTION_OPTIONS) {
    return refused(`options must be a list of at most ${MAX_QUESTION_OPTIONS}`);
  }
  const options = [...new Set(sent.map((option) => textOf(option, MAX_OPTION_CHARS)).filter(Boolean))];
  const recommended = textOf(asked.recommended, MAX_OPTION_CHARS);

  const result = await askQuestion(
    db,
    { taskId: asked.taskId, runId: asked.runId, workerId: String(worker._id), actorId: String(worker.identity) },
    {
      kind: "question",
      text,
      reason: textOf(asked.reason, MAX_REASON_CHARS),
      options,
      recommended: options.includes(recommended) ? recommended : "",
      step: textOf(asked.step, MAX_STEP_CHARS),
      stepName: textOf(asked.stepName, MAX_STEP_CHARS),
      stepIndex: Number.isSafeInteger(asked.stepIndex) && (asked.stepIndex as number) >= 0 ? (asked.stepIndex as number) : null,
    }
  );
  if (!result.ok) return NextResponse.json(refusalBody(result), { status: result.status });
  return NextResponse.json({ state: "open" }, { status: 201 });
});
