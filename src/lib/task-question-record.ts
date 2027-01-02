import { PM_USERNAME } from "@/lib/pm/username";
import type { ApiTaskQuestion, ITask, ITaskQuestion, IUser, TaskQuestionState } from "@/types";

export const MAX_QUESTION_OPTIONS = 4;
// Above what a worker sends (worker/src/question.ts), so that nothing a person is shown is cut
export const MAX_QUESTION_CHARS = 2_000;
export const MAX_REASON_CHARS = 1_000;
export const MAX_OPTION_CHARS = 200;
export const MAX_ANSWER_CHARS = 4_000;
export const ANSWER_NEEDS_A_PERSON = "answering an agent's question needs an interactive session";

export const NO_SUCH_QUESTION = "The task no longer waits on that question.";
export const ALREADY_ANSWERED = "Somebody has already answered that question.";
export const RUN_SINCE = "A run has taken the task up again since the question was asked.";
export const MOVED_SINCE = "The task has been moved since the question was asked. Move it back to answer it, or answer in a comment.";
export const NO_WAY_BACK = "The board has no approved column to send the task back to.";
export const ARCHIVED_SINCE = "The task is archived. Restore it to answer its question.";

export const SESSION_GONE = "The agent stopped waiting for an answer. Answer in a comment instead.";

export const QUESTION_FIELDS_A_READER_NEEDS = "+question +earlierQuestions";

type Asked = Pick<ITask, "question" | "status" | "archivedAt" | "hold"> & { execution?: Partial<ITask["execution"]> | null };

export function answersAsAPerson(user: Pick<IUser, "viaMachineCredential" | "username" | "kind">): boolean {
  return user.viaMachineCredential !== true && user.kind !== "machine" && user.username !== PM_USERNAME;
}

/** Why no answer can be given to this question now, or "" when one can. */
export function whyUnanswerable(task: Asked, questionId: string): string {
  const question = task.question;
  if (!question || String(question._id) !== questionId) return NO_SUCH_QUESTION;
  if (question.state === "answered") return ALREADY_ANSWERED;
  if (question.askedBy.kind === "session") return String(task.hold?.question) === questionId ? "" : SESSION_GONE;
  // A claim made by a deploy from before the record existed left it open, and only lastRunId tells
  const askedByTheLastRun = question.askedBy.kind !== "worker" || task.execution?.lastRunId === question.askedBy.runId;
  if (question.state === "closed" || task.execution?.runId || !askedByTheLastRun) return RUN_SINCE;
  if (task.archivedAt) return ARCHIVED_SINCE;
  return task.status === question.askedIn ? "" : MOVED_SINCE;
}

/** Whether the question waits for somebody like this. They need the right to edit and move the task besides. */
export function asksPerson(user: Parameters<typeof answersAsAPerson>[0], task: Asked): boolean {
  return !!task.question && answersAsAPerson(user) && !whyUnanswerable(task, String(task.question._id));
}

/** How the task's question stands: an agent session's is open only as long as the hold that asked it */
export function standingState(task: Asked, question: ITaskQuestion): TaskQuestionState {
  return question.state === "open" && whyUnanswerable(task, String(question._id)) === SESSION_GONE ? "closed" : question.state;
}

/** What is quoted to the next run: the option in its own words, so that it says what was agreed. */
export function answerAsText({ option, text }: { option: string; text: string }): string {
  return [option, text].filter(Boolean).join("\n\n");
}

export function questionAsText({ text, reason, options, recommended }: Pick<ITaskQuestion, "text" | "reason" | "options" | "recommended">): string {
  const listed = options.map((option, index) => `${index + 1}. ${option}${option === recommended ? " (recommended)" : ""}`);
  return [text, reason && `Why it matters: ${reason}`, listed.length > 0 && `Options:\n${listed.join("\n")}`].filter(Boolean).join("\n\n");
}

function personOf(ref: unknown) {
  if (!ref || typeof ref !== "object" || !("username" in ref)) return null;
  const user = ref as IUser;
  return { _id: String(user._id), username: user.username, fullName: user.fullName };
}

export function toApiQuestion(question: ITaskQuestion, canAnswer = false): ApiTaskQuestion {
  return {
    id: String(question._id),
    kind: question.kind,
    askedBy: { kind: question.askedBy.kind, stepName: question.askedBy.stepName },
    text: question.text,
    reason: question.reason,
    options: [...question.options],
    recommended: question.recommended,
    state: question.state,
    askedIn: question.askedIn,
    canAnswer,
    askedAt: new Date(question.askedAt).toISOString(),
    answer: question.answer
      ? {
          option: question.answer.option,
          text: question.answer.text,
          by: personOf(question.answer.by),
          at: new Date(question.answer.at).toISOString(),
        }
      : null,
  };
}

/** A question another one takes the place of: whatever was open can no longer be answered */
export const shelved = (question: ITaskQuestion): ITaskQuestion => ({ ...question, state: question.answer ? "answered" : "closed" });
