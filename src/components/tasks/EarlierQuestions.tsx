"use client";

import { ApiTaskQuestion } from "@/types";
import { isPlan, PlanText, PlanVerdictLine, type TaskPlanQuestion } from "@/components/tasks/plan-view";
import { OUT_OF_DATE, USED_UP } from "@/components/tasks/plan-words";
import { AnsweredQuestion, QuestionText, type MakeRule } from "@/components/tasks/question-view";
import type { ReferenceScope } from "@/lib/task-references";

/** Newest first, closed until somebody opens it: what was asked before is for reading, not for acting on. */
export function EarlierQuestions({ questions, scope, onMakeRule }: { questions: ApiTaskQuestion[]; scope?: ReferenceScope | null; onMakeRule?: MakeRule }) {
  if (questions.length === 0) return null;
  return (
    <details data-testid="earlier-questions" className="text-body">
      <summary className="focus-ring cursor-pointer select-none rounded-tag py-3 text-text-muted hover:text-text sm:py-0">
        {questions.some(isPlan) ? "Earlier Questions and Plans" : "Earlier Questions from Agents"} ({questions.length})
      </summary>
      <ul className="flex flex-col gap-3 sm:mt-3">
        {questions.map((question) => (
          <li key={question.id} className="flex flex-col gap-3 rounded-container border border-border bg-bg-card p-4">
            {isPlan(question) ? <EarlierPlan plan={question} scope={scope} onMakeRule={onMakeRule} /> : <EarlierQuestion question={question} onMakeRule={onMakeRule} />}
          </li>
        ))}
      </ul>
    </details>
  );
}

function EarlierQuestion({ question, onMakeRule }: { question: ApiTaskQuestion; onMakeRule?: MakeRule }) {
  return (
    <>
      <QuestionText question={question} />
      {question.answer ? (
        <AnsweredQuestion question={question} answer={question.answer} onMakeRule={onMakeRule} />
      ) : (
        <p className="text-meta text-text-muted">
          Asked {new Date(question.askedAt).toLocaleString()} · Not answered
        </p>
      )}
    </>
  );
}

function EarlierPlan({ plan, scope, onMakeRule }: { plan: TaskPlanQuestion; scope?: ReferenceScope | null; onMakeRule?: MakeRule }) {
  const { finished, edited } = (plan.answer?.verdict === "approved" && plan.plan) || {};
  return (
    <>
      <p className="text-meta text-text-muted">Plan · {new Date(plan.askedAt).toLocaleString()}</p>
      <PlanText text={plan.text} scope={scope} />
      {plan.answer ? (
        <PlanVerdictLine plan={plan} onMakeRule={onMakeRule} />
      ) : (
        <p className="text-meta text-text-muted">Not decided</p>
      )}
      {(finished || edited) && <p className="text-meta text-text-muted">{finished ? USED_UP : OUT_OF_DATE}</p>}
    </>
  );
}
