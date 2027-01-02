import { questionAsText } from "@/lib/task-question-record";
import type { ApiComment, ApiTaskQuestion } from "@/types";

const QUESTION_BLOCK = /^(`{3,})question\n([\s\S]*?)\n\1[ \t]*$/m;

const squashed = (text: string) => text.replace(/\s+/g, "");

/**
 * A worker's comment as the task's page shows it: the question it repeats is pointed at, not printed a
 * second time. Compared without white space, because the worker wraps the block's lines.
 */
export function withoutRepeatedQuestion({ body, source }: Pick<ApiComment, "body" | "source">, questions: ApiTaskQuestion[]): string {
  if (source !== "worker") return body;
  return body.replace(QUESTION_BLOCK, (block, _fence, text: string) => {
    const asked = questions.find((question) => squashed(questionAsText(question)) === squashed(text));
    if (!asked) return block;
    return asked.canAnswer
      ? "The question is shown above, on this task. Answer it there: a comment does not send the task back to work."
      : "The question is shown above, on this task.";
  });
}
