"use client";

import { nameOf } from "@/components/tasks/HoldPanel";
import type { Refusal, Standing } from "@/components/tasks/QuestionPanel";
import { WillNotRun } from "@/components/tasks/question-view";
import { AGENT_DOES_NOT_PLAN, EDITED_SINCE_SHOWN, NO_AGENT_TO_CARRY_IT_OUT, NO_WAY_BACK } from "@/lib/task-question-record";
import type { ApiTask, ApiTaskQuestion, PlanVerdict } from "@/types";

type Task = ApiTask & { question: ApiTaskQuestion };

export const USED_UP = "Approved, task finished";
export const OUT_OF_DATE = "Out of date: the task was edited";
export const NOT_SAVED = "Not saved. Try again.";
const COMMENT_INSTEAD = "Post your remarks as a comment for the next run.";
const RIGHT_TO_DECIDE = "You need the right to edit and move tasks.";

export function planHeadline(standing: Standing, { question: { answer, plan }, hold }: Task): string {
  switch (standing) {
    case "answerable":
    case "no-right":
      return "Plan waits for approval";
    case "answered":
      if (answer?.verdict === "rejected") return "Rejected";
      if (plan?.finished) return USED_UP;
      return plan?.edited ? OUT_OF_DATE : "Approved";
    case "taken":
      return `Not decided: the task was taken by ${nameOf(hold!.user)}`;
    case "moved":
      return "Not decided: the task was moved";
    case "archived":
      return "Not decided: the task is archived";
    case "new-run":
      return "Not decided: a new run started";
    case "closed":
      return "Not decided: its column was removed";
    case "agent-gone":
      return "Not decided";
  }
}

/** Empty where the headline says it. */
export function whyUndecided(
  standing: Standing,
  { message, holder, verdict }: Refusal,
  { mine, unsent, aCommentIsRead }: { mine: PlanVerdict | null; unsent: boolean; aCommentIsRead: boolean }
): string {
  if (standing === "answerable") {
    if (holder) return `Not saved: the task was taken by ${nameOf(holder.user)}.`;
    if (message === NO_WAY_BACK) return "Not saved: the board has no approved column.";
    if (message === AGENT_DOES_NOT_PLAN) return "Not saved: the agent has no Plan step.";
    if (message === NO_AGENT_TO_CARRY_IT_OUT) return "Not saved: the task has no agent.";
    return message === EDITED_SINCE_SHOWN ? "Not saved: the task was edited." : NOT_SAVED;
  }
  if (standing !== "answered" || (mine === verdict && !unsent)) return "";
  const first = mine ? `Not saved: you already ${mine} it.` : "Not saved: somebody decided first.";
  return unsent && aCommentIsRead ? `${first} ${COMMENT_INSTEAD}` : first;
}

export function whatToDecide({ standing, mayMove, unsent }: { standing: Standing; mayMove: boolean; unsent: boolean }): string {
  switch (standing) {
    case "taken":
    case "moved":
    case "archived":
    case "no-right":
      if (!mayMove) return RIGHT_TO_DECIDE;
      if (standing === "taken") return "To decide, take the task back.";
      return standing === "archived" ? "Restore it to decide." : "";
    case "new-run":
    case "closed":
      return unsent ? COMMENT_INSTEAD : "";
    default:
      return "";
  }
}

const warning = "text-body text-warning";

/** What to know before reading the plan, so it stands above a text that may be long. */
export function PlanWarning({ task: { question, handover }, standing }: { task: Task; standing: Standing }) {
  if (standing === "answered") return handover?.willRun === false ? <WillNotRun /> : null;
  if (standing !== "answerable") return null;
  if (question.plan && !question.plan.agentPlans) {
    return <p className={warning} data-testid="plan-not-read">Choose an agent with a Plan step to approve it.</p>;
  }
  return question.plan?.edited ? <p className={warning} data-testid="plan-edited">Task edited since. Does the plan still fit?</p> : null;
}
