import { ApiClient, ApiError } from "./api.js";
import { KEPT_DAYS } from "./kept-work.js";
import { cleanUntrusted } from "./quote.js";
import { AgentQuestion, ExecutionResult, SnapshotEntry } from "./types.js";

// Together under MAX_REASON_CHARS and a run record's detail, so that neither the comment, the record
// nor what the next run is told is cut again
export const MAX_TEXT_CHARS = 1_000;
export const MAX_REASON_CHARS = 400;
export const MAX_OPTIONS = 4;
export const MAX_OPTION_CHARS = 100;

// What a comment shows without scrolling beside an open sidebar, on a board from before such blocks wrapped
const COMMENT_WIDTH = 70;

// Looked at, so a runaway list does not hold the worker up. A field's length is not cut before the
// cleaning: a key block that lost its end would no longer be found
const MAX_RAW_OPTIONS = 50;

interface AskedByModel extends AgentQuestion {
  /** Options the model listed past what a question holds: the comment says so, the record does not */
  optionsLeftOut: number;
}

export interface AskedByStep extends AskedByModel {
  /** A plan to approve (plan.ts); absent, a question to answer */
  kind?: "plan";
  step: string;
  stepName: string;
  /** Where the step stands in the agent's sequence, or null where the run did not say */
  stepIndex: number | null;
  /** The run's work is committed and recorded, so the next run can go on from it */
  workKept?: boolean;
}

export interface QuestionReport {
  projectId: string;
  taskId: string;
  runId: string;
  /** The column a board that keeps no questions is asked to move the task to */
  review: string;
  question: AskedByStep;
  /** Whether the comment with the question is on the task already */
  commented: boolean;
}

// Scrubbing twice can change a text (`KEY="a",` loses its comma the second time), and the record of the
// run and the next prompt scrub again, so it is done here until nothing changes
export function cleaned(value: unknown, { oneLine = false } = {}): string {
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

export function shortened(clean: string, limit: number): string {
  if (clean.length <= limit) return clean;
  for (let end = limit - 1; end > 0; end--) {
    const cut = `${clean.slice(0, end).trimEnd()}…`;
    if (cleaned(cut) === cut) return cut;
  }
  return "…";
}

// The question keeps its room first, and why the step stopped takes what is left, never less than a reason's
function withWhyItStopped(text: string, why: string): string {
  if (!why) return shortened(text, MAX_TEXT_CHARS);
  const asked = shortened(text, MAX_TEXT_CHARS - Math.min(why.length, MAX_REASON_CHARS) - 2);
  return `${asked}\n\n${shortened(why, MAX_TEXT_CHARS - asked.length - 2)}`;
}

/** What a model asked, cut and cleaned once: whatever is shown, stored or sent on comes from here. */
export function questionIn(value: unknown, whyItStopped = ""): AskedByModel | null {
  const raw = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const text = cleaned(raw.text);
  if (!text) return null;
  const option = (entry: unknown) => cleaned(entry, { oneLine: true });
  const short = (entry: string) => shortened(entry, MAX_OPTION_CHARS);
  const given: unknown[] = Array.isArray(raw.options) ? raw.options : [];
  const listed = [...new Set(given.slice(0, MAX_RAW_OPTIONS).map(option).filter(Boolean))];
  const named = option(raw.recommended);
  const recommended = listed.includes(named) ? named : "";
  const kept = listed.slice(0, MAX_OPTIONS);
  if (recommended && !kept.includes(recommended)) kept.splice(-1, 1, recommended);
  const options = [...new Set(kept.map(short))];
  return {
    text: withWhyItStopped(text, cleaned(whyItStopped)),
    reason: shortened(cleaned(raw.reason), MAX_REASON_CHARS),
    options,
    recommended: recommended ? short(recommended) : "",
    optionsLeftOut: listed.length - kept.length + Math.max(0, given.length - MAX_RAW_OPTIONS),
  };
}

/** How a step that did not complete ends the run, or null for one that did. */
export function stoppedForAPerson(
  result: ExecutionResult,
  entry: Pick<SnapshotEntry, "key" | "name">,
  position: number | undefined
): { kind: "blocked"; reason: string } | { kind: "asked"; question: AskedByStep } | null {
  if (result.status === "completed") return null;
  const question = questionIn(result.question, result.status === "blocked" ? result.blockedReason : "");
  if (question) return { kind: "asked", question: { ...question, step: entry.key, stepName: entry.name, stepIndex: position ?? null } };
  const unsaid = result.status === "needs_answer" ? "The agent asked for an answer and did not say to what." : "";
  return { kind: "blocked", reason: result.blockedReason || unsaid };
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
  if (!keptAt) return "No files of this run are kept: the next run writes them anew.";
  const what = unpushed ? `${unpushed} It is` : "What the agent wrote after the last push is";
  return `${what} only on the worker host, in ${keptAt}. The next run replaces it, so copy what you need first.`;
}

/** In place of `filesAfterAQuestion` where the next run can go on from what this one did. */
export function goesOnAfterAnAnswer(committed: boolean): string {
  return `The run goes on from this step once the question is answered${committed ? ", with the files written so far" : ""}, if the same machine takes it within ${KEPT_DAYS} days.`;
}

// 412: the run lost the task before its question arrived, so there is nowhere to keep it but a comment
const NOT_KEPT = "could not be kept on the task, because the task had already left that run. If it still matters, answer in a comment.";
export const ABOVE_NOT_KEPT = `The question above ${NOT_KEPT}`;
export const NOT_KEPT_ON_THE_TASK = `An earlier run's question ${NOT_KEPT}`;

function commentTooLate(api: ApiClient, { projectId, taskId, question, commented }: QuestionReport): Promise<void> {
  return commentUnlessGone(api, projectId, taskId, commented ? ABOVE_NOT_KEPT : `${NOT_KEPT_ON_THE_TASK}\n\n${literally(questionText(question))}`);
}

/** For a comment after the board has just answered, so a 404 is its own: the task is gone */
export async function commentUnlessGone(api: ApiClient, projectId: string, taskId: string, body: string): Promise<void> {
  try {
    await api.comment(projectId, taskId, body);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
  }
}

// A board from before the record has no such route (404), and one that refuses the question as written
// will refuse it again. Either way the task still has to leave the active column, as it always did. A
// proxy's 404 while the board redeploys answers the move the same way, so the question is then kept.
export const KEEPS_NO_SUCH_QUESTION = new Set([400, 404, 405, 413, 415, 422]);

export async function askOrMove(api: ApiClient, report: QuestionReport): Promise<void> {
  const { projectId, taskId, runId, review, question } = report;
  const { text, reason, options, recommended, step, stepName, stepIndex, workKept = false } = question;
  try {
    await api.askQuestion({ kind: "question", taskId, runId, question: text, reason, options, recommended, step, stepName, stepIndex, workKept });
  } catch (error) {
    if (error instanceof ApiError && error.status === 412) return commentTooLate(api, report);
    if (!(error instanceof ApiError) || !KEEPS_NO_SUCH_QUESTION.has(error.status)) throw error;
    await api.setStatus(projectId, taskId, review, { endedWithQuestion: true });
  }
}
