import { cleanUntrusted, quoteName, quoteUntrusted } from "./quote.js";
import { ClaimedTask, LastQuestion } from "./types.js";

export const MAX_QUESTION_CHARS = 4_000;
export const MAX_ANSWERS_CHARS = 12_000;

/** What the earlier run was stopped by and what people answered, for the coding step's prompt only. */
export function lastQuestionNote(task: Pick<ClaimedTask, "lastQuestion" | "previousRejectionReason">): string {
  const question = task.lastQuestion;
  const stopped = question && !question.refused ? questionNote(question.text) : rejectionNote(task.previousRejectionReason);
  return [stopped, question ? answersNote(question) : ""].filter(Boolean).map((note) => `\n\n${note}`).join("");
}

function rejectionNote(reason: string): string {
  if (!cleanUntrusted(reason)) return "";
  return `A previous attempt at this task was rejected at review, for this reason:\n\n${quoteUntrusted(reason, { limit: MAX_QUESTION_CHARS, keep: "start" })}\n\nTake it into account.`;
}

function questionNote(text: string): string {
  if (!cleanUntrusted(text)) return "An earlier run of this task stopped for a person and gave no reason.";
  return `An earlier run of this task stopped and left this for a person to answer:\n\n${quoteUntrusted(text, { limit: MAX_QUESTION_CHARS, keep: "start" })}`;
}

function answersNote({ refused, answers, olderLeftOut }: LastQuestion): string {
  let room = MAX_ANSWERS_CHARS;
  let leftOut = olderLeftOut;
  const quoted: string[] = [];
  for (const answer of [...answers].reverse()) {
    const length = cleanUntrusted(answer.body).length;
    if (length === 0) continue;
    if (room === 0) {
      leftOut = true;
      break;
    }
    quoted.unshift(
      `${quoteName(answer.author, "somebody")} (username ${quoteName(answer.username)}) wrote${answer.writtenAt ? ` at ${answer.writtenAt}` : ""}:\n\n` +
        quoteUntrusted(answer.body, { limit: room, keep: "end" })
    );
    room = Math.max(0, room - length);
  }
  if (quoted.length === 0) {
    return refused ? "" : "Nobody has answered it in a comment; the task above may have been changed since.";
  }
  return [
    "Since then, people who may edit this task commented on it, oldest first:",
    ...(leftOut ? ["(Older comments are left out: only the newest are quoted.)"] : []),
    ...quoted,
    refused ? "Take their comments into account; where two disagree, the later one counts." : "Act on their answer; where two disagree, the later one counts. If it is still not settled, ask again.",
  ].join("\n\n");
}
