import { questionAsText } from "@/lib/task-question-record";
import type { ApiTaskQuestion } from "@/types";

const PLAIN_TEXT_BLOCK = /^(`{3,})text\n([\s\S]*?)\n\1[ \t]*$/gm;

const squashed = (text: string) => text.replace(/\s+/g, "");

/**
 * A worker's comment as the task's page shows it: the question it repeats is pointed at, not printed a
 * second time. Compared without white space, because the worker wraps the block's lines.
 */
export function withoutRepeatedQuestion(body: string, questions: ApiTaskQuestion[]): string {
  if (questions.length === 0 || !body.includes("```")) return body;
  return body.replace(PLAIN_TEXT_BLOCK, (block, _fence, text: string) => {
    const asked = questions.find((question) => squashed(questionAsText(question)) === squashed(text));
    if (!asked) return block;
    return asked.state === "open"
      ? "The question is shown above, on this task. Answer it there: a comment does not send the task back to work."
      : "The question is shown above, on this task.";
  });
}
