import { ApiClient, ApiError } from "./api.js";
import { AskedByStep, askOrMove, cleaned, commentUnlessGone, KEEPS_NO_SUCH_QUESTION, literally, questionText, QuestionReport } from "./question.js";
import { cleanUntrusted, quoteName, quoteUntrusted } from "./quote.js";
import { ClaimedTask, ExecutionResult, SnapshotEntry } from "./types.js";

/** Under what a board keeps (src/lib/task-question-record.ts), so that nothing a person approves was cut there */
export const MAX_PLAN_CHARS = 8_000;
const MAX_REMARKS_CHARS = 4_000;

/** A plan that waits on the task: shown and kept like a question, and approved or rejected instead of answered. */
export interface PlanForApproval extends AskedByStep {
  kind: "plan";
  basis: string;
}

export function isPlan(question: AskedByStep): question is PlanForApproval {
  return question.kind === "plan";
}

/** Whether the run goes straight past this step: a person approved a plan for the task as it reads now. */
export function planIsApproved(entry: Pick<SnapshotEntry, "capability">, task: Pick<ClaimedTask, "plan">): boolean {
  return entry.capability === "plan" && !!task.plan?.approved;
}

export const CUT_HERE = `Cut at ${MAX_PLAN_CHARS.toLocaleString("en-US")} characters.`;

/** The fence that closes a block of code the cut left open, so that what follows is not taken for code */
function closingFence(text: string): string {
  let open: { indent: string; fence: string } | null = null;
  for (const line of text.split("\n")) {
    const [, indent, fence, rest] = /^([ \t]*)(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (!fence) continue;
    const isInlineCode = fence.startsWith("`") && rest.includes("`");
    if (isInlineCode) continue;
    if (!open) open = { indent, fence };
    else if (fence.startsWith(open.fence) && !rest.trim()) open = null;
  }
  return open ? `\n${open.indent}${open.fence}` : "";
}

/** Cut inside its own text, so that the person who approves it and the run that reads it see the same end. */
function withinTheLimit(plan: string): string {
  if (plan.length <= MAX_PLAN_CHARS) return plan;
  for (let end = MAX_PLAN_CHARS - CUT_HERE.length - 3; end > 0; end--) {
    const kept = `${plan.slice(0, end).trimEnd()}…`;
    const cut = `${kept}${closingFence(kept)}\n\n${CUT_HERE}`;
    if (cut.length <= MAX_PLAN_CHARS && cleaned(cut) === cut) return cut;
  }
  return CUT_HERE;
}

/** A finished Plan step ends the run, whatever its place in the sequence: what follows needs a person's approval. */
export function planToApprove(
  result: ExecutionResult,
  entry: Pick<SnapshotEntry, "key" | "name">,
  position: number | undefined,
  task: Pick<ClaimedTask, "plan">
): { kind: "asked"; question: PlanForApproval } | { kind: "error"; message: string } {
  const text = withinTheLimit(cleaned(result.plan));
  if (!text) return { kind: "error", message: "the step ended without a plan" };
  return {
    kind: "asked",
    question: {
      kind: "plan",
      basis: task.plan?.basis ?? "",
      text,
      reason: "",
      options: [],
      recommended: "",
      optionsLeftOut: 0,
      step: entry.key,
      stepName: entry.name,
      stepIndex: position ?? null,
    },
  };
}

export const PLAN_BRIEF = [
  "This step writes a plan and changes nothing: no file can be written while it runs, and nothing you leave behind is kept.",
  `Read what the task touches, then return status 'completed' with the plan in 'plan', as Markdown of at most 6000 characters. What goes past ${MAX_PLAN_CHARS} is cut, and nobody sees it.`,
  "A person reads it first, and may know the task and not the code: begin with what will be different once it is done.",
  "Then a later run carries it out with no memory of this one: name the files and what changes in each, the order, and how it will be tested.",
  "Where you had to choose, say what you chose and what the other way would have been: the person can correct it in their remarks, so ask a question only when no plan can be written without the answer.",
  "That run reads the plan and not what led to it: write into the plan what people have answered or decided about this task, and what the reason for rejecting an earlier plan means for this one.",
  "Write no secret into it.",
].join(" ");

const WHY: Record<NonNullable<NonNullable<ClaimedTask["plan"]>["previous"]>["why"], (by: string) => string> = {
  rejected: (by) => `An earlier plan for this task was rejected by ${by}.`,
  outdated: (by) => `An earlier plan for this task was approved by ${by}, and the task was edited since, so it no longer counts.`,
  finished: (by) => `An earlier plan for this task was approved by ${by}. The task was finished after that and opened again, so the approval no longer counts.`,
  unanswered: () => "An earlier plan for this task was neither approved nor rejected.",
};

function quotedPlan(text: string): string {
  return quoteUntrusted(text, { limit: MAX_PLAN_CHARS, keep: "start", alreadyCut: text.trimEnd().endsWith(CUT_HERE) });
}

function quotedRemarks(remarks: string): string {
  return quoteUntrusted(remarks, { limit: MAX_REMARKS_CHARS, keep: "start" });
}

/** For a model step's prompt only: the reviewer gets a person's remarks as a comment of theirs (answersForReview), and never hears of the plan. */
export function planNote({ plan }: Pick<ClaimedTask, "plan">, capability: SnapshotEntry["capability"], repairing = false): string {
  const note = capability === "plan" ? previousNote(plan) : approvedNote(plan, capability === "edit" && !repairing);
  return note ? `\n\n${note}` : "";
}

function approvedNote(plan: ClaimedTask["plan"], isToBeCarriedOut: boolean): string {
  if (!plan?.approved) return "";
  const { text, remarks, by, at } = plan.approved;
  const person = quoteName(by, "somebody");
  return [
    `An agent wrote this plan for the task in an earlier run, and ${person} read and approved it${at ? ` at ${at}` : ""}. The words are the agent's, not that person's:`,
    quotedPlan(text),
    ...(cleanUntrusted(remarks) ? [`With the approval ${person} wrote these remarks. Where they differ from the plan, the remarks count:`, quotedRemarks(remarks)] : []),
    isToBeCarriedOut
      ? "Carry it out. Where the code makes a part of it impossible or wrong, do what the task asks for and say in your summary what you did differently and why."
      : "This is what the change is meant to follow.",
  ].join("\n\n");
}

function previousNote(plan: ClaimedTask["plan"]): string {
  if (!plan?.previous) return "";
  const { text, why, remarks, by } = plan.previous;
  const person = quoteName(by, "somebody");
  return [
    `${WHY[why](person)} The words are an agent's:`,
    quotedPlan(text),
    ...(cleanUntrusted(remarks) ? [`${person} wrote about it:`, quotedRemarks(remarks)] : []),
    "Write a new plan for the task as it reads now, and take this into account.",
  ].join("\n\n");
}

export const STOPPED_WITH_A_PLAN = "The agent wrote a plan and waits for a person to approve it.";
export const STOPPED_WITH_A_QUESTION = "The agent asked a question and waits for an answer.";
export const PLAN_NOT_KEPT =
  "An agent's plan could not be kept on the task, because the task had already left that run. The next run writes a new one.";
const ON_A_BOARD_WITHOUT_PLANS = "The agent wrote this plan and stopped before changing anything. This board cannot keep a plan to approve, so read it here:";

/** What the run's record says it ended with; the board keeps the plan itself on the task */
export function endedWith(question: AskedByStep): string {
  return isPlan(question) ? STOPPED_WITH_A_PLAN : questionText(question);
}

/** The same for the local socket, which another agent on this machine can read. */
export function endedWithoutText(question: AskedByStep): string {
  return isPlan(question) ? STOPPED_WITH_A_PLAN : STOPPED_WITH_A_QUESTION;
}

/** What a run stopped with, left on the task for a person; the outbox repeats it until the board has it. */
export function leaveOnTheTask(api: ApiClient, report: QuestionReport): Promise<void> {
  const { question } = report;
  return isPlan(question) ? leavePlan(api, { ...report, question }) : askOrMove(api, report);
}

/** Leaves the plan on the task, which ends the run. A board that cannot keep one gets it as a comment, and the move. */
async function leavePlan(api: ApiClient, { projectId, taskId, runId, review, question }: QuestionReport & { question: PlanForApproval }): Promise<void> {
  const { text, basis, step, stepName, stepIndex } = question;
  try {
    await api.askQuestion({ kind: "plan", taskId, runId, question: text, basis, step, stepName, stepIndex });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.status === 412) return commentUnlessGone(api, projectId, taskId, PLAN_NOT_KEPT);
    if (!KEEPS_NO_SUCH_QUESTION.has(error.status)) throw error;
    await commentUnlessGone(api, projectId, taskId, `${ON_A_BOARD_WITHOUT_PLANS}\n\n${literally(text)}`);
    await api.setStatus(projectId, taskId, review, { endedWithQuestion: true });
  }
}
