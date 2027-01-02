import { ApiClient, ApiError } from "./api.js";
import { cleanUntrusted } from "./quote.js";
import { AgentQuestion, ExecutionResult, SnapshotEntry } from "./types.js";

// Together under MAX_REASON_CHARS and a run record's detail, so that the comment, the record and what
// the next run is told carry the same text
export const MAX_TEXT_CHARS = 1_000;
export const MAX_REASON_CHARS = 400;
export const MAX_OPTIONS = 4;
export const MAX_OPTION_CHARS = 100;

// What a comment shows without scrolling beside an open sidebar, on a board from before such blocks wrapped
const COMMENT_WIDTH = 70;

interface AskedByModel extends AgentQuestion {
  /** Options the model listed past what a question holds: the comment says so, the record does not */
  optionsLeftOut: number;
}

export interface AskedByStep extends AskedByModel {
  step: string;
  stepName: string;
  /** Where the step stands in the agent's sequence, or null where the run did not say */
  stepIndex: number | null;
}

export interface QuestionReport {
  projectId: string;
  taskId: string;
  runId: string;
  /** The column a board that keeps no questions is asked to move the task to */
  review: string;
  question: AskedByStep;
}

// Scrubbing twice can change a text (`KEY="a",` loses its comma the second time), and the record of the
// run and the next prompt scrub again, so it is done here until nothing changes
function cleaned(value: unknown, { oneLine = false } = {}): string {
  let text = typeof value === "string" ? value : "";
  for (let round = 0; round < 10; round++) {
    const clean = cleanUntrusted(text);
    // Joined after the cleaning, which finds some secrets only where a line starts with their name
    const next = oneLine ? clean.replace(/\s+/g, " ") : clean;
    if (next === text) break;
    text = next;
  }
  return text;
}

function shortened(clean: string, limit: number): string {
  if (clean.length <= limit) return clean;
  for (let end = limit - 1; end > 0; end--) {
    const cut = `${clean.slice(0, end).trimEnd()}…`;
    if (cleaned(cut) === cut) return cut;
  }
  return "…";
}

/** What a model asked, cut and cleaned once: whatever is shown, stored or sent on comes from here. */
export function questionIn(value: unknown): AskedByModel | null {
  const raw = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const text = shortened(cleaned(raw.text), MAX_TEXT_CHARS);
  if (!text) return null;
  const option = (entry: unknown) => cleaned(entry, { oneLine: true });
  const short = (entry: string) => shortened(entry, MAX_OPTION_CHARS);
  const listed = [...new Set((Array.isArray(raw.options) ? raw.options : []).map(option).filter(Boolean))];
  const recommended = listed.find((entry) => entry === option(raw.recommended));
  const kept = listed.slice(0, MAX_OPTIONS);
  if (recommended && !kept.includes(recommended)) kept.splice(-1, 1, recommended);
  const options = [...new Set(kept.map(short))];
  return {
    text,
    reason: shortened(cleaned(raw.reason), MAX_REASON_CHARS),
    options,
    recommended: recommended ? short(recommended) : "",
    optionsLeftOut: listed.length - options.length,
  };
}

/** How a step that did not complete ends the run, or null for one that did. */
export function stoppedForAPerson(
  result: ExecutionResult,
  entry: Pick<SnapshotEntry, "key" | "name">,
  position: number | undefined
): { kind: "blocked"; reason: string } | { kind: "asked"; question: AskedByStep } | null {
  if (result.status === "completed") return null;
  const question = questionIn(result.question);
  const saysWhy = result.status === "blocked" && result.blockedReason.trim() !== "";
  if (saysWhy || (!question && result.status === "blocked")) return { kind: "blocked", reason: result.blockedReason };
  if (!question) return { kind: "blocked", reason: result.blockedReason || "The agent asked for an answer and did not say to what." };
  return { kind: "asked", question: { ...question, step: entry.key, stepName: entry.name, stepIndex: position ?? null } };
}

/** The same words as `questionAsText` in src/lib/task-question-record.ts, which a contract test compares. */
export function questionText({ text, reason, options, recommended }: AgentQuestion): string {
  const listed = options.map((option, index) => `${index + 1}. ${option}${option === recommended ? " (recommended)" : ""}`);
  return [text, reason && `Why it matters: ${reason}`, listed.length > 0 && `Options:\n${listed.join("\n")}`].filter(Boolean).join("\n\n");
}

/** Shown in a comment as it was written, never as Markdown. `question` is the tag globals.css wraps. */
export function literally(text: string): string {
  const lines = text.split("\n").flatMap((line) => line.match(new RegExp(`.{1,${COMMENT_WIDTH}}(?:\\s+|$)|.{${COMMENT_WIDTH}}`, "gu")) ?? [""]);
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}question\n${lines.map((line) => line.trimEnd()).join("\n")}\n${fence}`;
}

/** The worker's own words under a question: what is not among the options, and what becomes of the files. */
export function besideTheQuestion({ optionsLeftOut }: AskedByStep, files: string): string {
  const leftOut = `The agent listed more options than a question holds, so ${optionsLeftOut} ${optionsLeftOut === 1 ? "is" : "are"} left out.`;
  return [optionsLeftOut > 0 && leftOut, files].filter(Boolean).join("\n\n");
}

/** `keptAt` is where the worktrees stay, or empty; `unpushed` says which commits are in them alone. */
export function filesAfterAQuestion({ keptAt, unpushed }: { keptAt: string; unpushed: string }): string {
  if (!keptAt) return "No files of this run are kept: the next run, which an answer starts, writes them anew.";
  const what = unpushed ? `${unpushed} It is` : "What the agent wrote after the last push is";
  return `${what} only on the worker host, in ${keptAt}. The next run, which an answer starts, replaces it, so copy what you need before you answer.`;
}

// 412: the run lost the task before its question arrived, so there is nowhere to keep it but a comment
export const NOT_KEPT_ON_THE_TASK =
  "An earlier run's question could not be kept on the task, because the task had already left that run. It cannot be answered there. If it still matters, answer in a comment.";

// A board from before the record has no such route (404), and one that refuses the question as written
// will refuse it again. Either way the task still has to leave the active column, as it always did. A
// proxy's 404 while the board redeploys answers the move the same way, so the question is then kept.
const KEEPS_NO_SUCH_QUESTION = new Set([400, 404, 405, 413, 415, 422]);

export async function askOrMove(api: ApiClient, { projectId, taskId, runId, review, question }: QuestionReport): Promise<void> {
  const { text, reason, options, recommended, step, stepName, stepIndex } = question;
  try {
    await api.askQuestion({ kind: "question", taskId, runId, question: text, reason, options, recommended, step, stepName, stepIndex });
  } catch (error) {
    if (error instanceof ApiError && error.status === 412) {
      return api.comment(projectId, taskId, `${NOT_KEPT_ON_THE_TASK}\n\n${literally(questionText(question))}`);
    }
    if (!(error instanceof ApiError) || !KEEPS_NO_SUCH_QUESTION.has(error.status)) throw error;
    await api.setStatus(projectId, taskId, review, { endedWithQuestion: true });
  }
}
