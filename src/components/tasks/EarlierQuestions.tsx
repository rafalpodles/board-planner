"use client";

import { ApiTaskQuestion } from "@/types";
import { AnsweredQuestion, QuestionText } from "@/components/tasks/question-view";

/** Newest first, closed until somebody opens it: what was asked before is for reading, not for acting on. */
export function EarlierQuestions({ questions }: { questions: ApiTaskQuestion[] }) {
  if (questions.length === 0) return null;
  return (
    <details data-testid="earlier-questions" className="text-body">
      <summary className="focus-ring cursor-pointer select-none rounded-tag text-text-muted hover:text-text">
        Earlier Questions from Agents ({questions.length})
      </summary>
      <ul className="mt-3 flex flex-col gap-3">
        {questions.map((question) => (
          <li key={question.id} className="flex flex-col gap-3 rounded-lg border border-border bg-bg-card p-4">
            <QuestionText question={question} />
            {question.answer ? (
              <AnsweredQuestion question={question} answer={question.answer} />
            ) : (
              <p className="text-meta text-text-muted">
                Asked {new Date(question.askedAt).toLocaleString()}. Nobody answered it here before the task went on.
              </p>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
