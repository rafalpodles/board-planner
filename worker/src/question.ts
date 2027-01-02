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

export interface AskedByStep extends AgentQuestion {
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

function shortened(value: unknown, limit: number): string {
  const clean = typeof value === "string" ? cleanUntrusted(value) : "";
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, "").trimEnd()}…`;
}

const onOneLine = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ") : value);

/** What a model asked, cut and cleaned once: whatever is shown, stored or sent on comes from here. */
export function questionIn(value: unknown): AgentQuestion | null {
  const raw = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const text = shortened(raw.text, MAX_TEXT_CHARS);
  if (!text) return null;
  const option = (entry: unknown) => shortened(onOneLine(entry), MAX_OPTION_CHARS);
  const options = [...new Set((Array.isArray(raw.options) ? raw.options : []).map(option).filter(Boolean))].slice(0, MAX_OPTIONS);
  const recommended = option(raw.recommended);
  return {
    text,
    reason: shortened(raw.reason, MAX_REASON_CHARS),
    options,
    recommended: options.includes(recommended) ? recommended : "",
  };
}

/** How a step that did not complete ends the run, or null for one that did. */
export function stoppedForAPerson(
  result: ExecutionResult,
  entry: Pick<SnapshotEntry, "key" | "name">,
  position: number | undefined
): { kind: "blocked"; reason: string } | { kind: "asked"; question: AskedByStep } | null {
  if (result.status === "completed") return null;
  if (result.status === "blocked") return { kind: "blocked", reason: result.blockedReason };
  const question = questionIn(result.question);
  if (!question) return { kind: "blocked", reason: result.blockedReason || "The agent asked for an answer and did not say to what." };
  return { kind: "asked", question: { ...question, step: entry.key, stepName: entry.name, stepIndex: position ?? null } };
}

/** The same words as `questionAsText` in src/lib/task-question-record.ts, which a contract test compares. */
export function questionText({ text, reason, options, recommended }: AgentQuestion): string {
  const listed = options.map((option, index) => `${index + 1}. ${option}${option === recommended ? " (recommended)" : ""}`);
  return [text, reason && `Why it matters: ${reason}`, listed.length > 0 && `Options:\n${listed.join("\n")}`].filter(Boolean).join("\n\n");
}

/** Shown in a comment as it was written, never as Markdown. */
export function literally(text: string): string {
  const lines = text.split("\n").flatMap((line) => line.match(new RegExp(`.{1,${COMMENT_WIDTH}}(?:\\s+|$)|.{${COMMENT_WIDTH}}`, "gu")) ?? [""]);
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}text\n${lines.map((line) => line.trimEnd()).join("\n")}\n${fence}`;
}

// A board from before the record has no such route (404), and one that refuses the question as written
// will refuse it again. Either way the task still has to leave the active column, as it always did. A
// proxy's 404 while the board redeploys answers the move the same way, so the question is then kept.
const KEEPS_NO_SUCH_QUESTION = new Set([400, 404, 405, 413, 415, 422]);

export async function askOrMove(api: ApiClient, { projectId, taskId, runId, review, question }: QuestionReport): Promise<void> {
  const { text, ...asked } = question;
  try {
    await api.askQuestion({ kind: "question", taskId, runId, question: text, ...asked });
  } catch (error) {
    if (!(error instanceof ApiError) || !KEEPS_NO_SUCH_QUESTION.has(error.status)) throw error;
    await api.setStatus(projectId, taskId, review, { endedWithQuestion: true });
  }
}
