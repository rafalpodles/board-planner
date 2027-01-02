"use client";

import { ApiTaskQuestion } from "@/types";
import { SHOWN_ON_HOVER } from "@/components/tasks/shown-on-hover";
import { Button } from "@/components/ui/Button";
import { Tag } from "@/components/ui/Tag";
import { ruleDraftFromAnswer } from "@/lib/board-rule-text";

/** Given what the rule begins as; absent for a reader who may not make one */
export type MakeRule = (draft: string) => void;

const PLAIN_TEXT = "whitespace-pre-wrap [overflow-wrap:anywhere]";

export function QuestionText({ question }: { question: ApiTaskQuestion }) {
  return (
    <div className="flex flex-col gap-2">
      <p className={`text-body-strong text-text ${PLAIN_TEXT}`} data-testid="question-text">
        {question.text}
      </p>
      {question.reason && (
        <p className={`text-body text-text-muted ${PLAIN_TEXT}`} data-testid="question-reason">
          Why it matters: {question.reason}
        </p>
      )}
    </div>
  );
}

export function OptionText({ question, option }: { question: ApiTaskQuestion; option: string }) {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-body text-text">
      <span className="min-w-0 [overflow-wrap:anywhere]">{option}</span>
      {option === question.recommended && <Tag>Recommended</Tag>}
    </span>
  );
}

export function OptionList({ question }: { question: ApiTaskQuestion }) {
  if (question.options.length === 0) return null;
  return (
    <ul aria-label="Options" className="flex list-disc flex-col gap-1.5 pl-5" data-testid="question-options">
      {question.options.map((option) => (
        <li key={option} className="text-body">
          <OptionText question={question} option={option} />
        </li>
      ))}
    </ul>
  );
}

/** The options stay in sight of an answer in words, which may speak of one of them */
export function AnsweredQuestion({
  question,
  answer,
  onMakeRule,
}: {
  question: ApiTaskQuestion;
  answer: NonNullable<ApiTaskQuestion["answer"]>;
  onMakeRule?: MakeRule;
}) {
  return (
    <>
      {!answer.option && <OptionList question={question} />}
      <GivenAnswer answer={answer} onMakeRule={onMakeRule} />
    </>
  );
}

/** Shown while the `group` around it is pointed at */
export function MakeRuleButton({ answer, onMakeRule }: { answer: NonNullable<ApiTaskQuestion["answer"]>; onMakeRule: MakeRule }) {
  return (
    <Button type="button" variant="linkMuted" size="sm" className={`ml-auto ${SHOWN_ON_HOVER}`} onClick={() => onMakeRule(ruleDraftFromAnswer(answer))}>
      Make It a Rule
    </Button>
  );
}

function GivenAnswer({ answer, onMakeRule }: { answer: NonNullable<ApiTaskQuestion["answer"]>; onMakeRule?: MakeRule }) {
  return (
    <div className="group flex flex-col gap-1 border-l-2 border-success pl-3" data-testid="question-answer">
      {answer.option && <p className={`text-body-strong text-text ${PLAIN_TEXT}`}>{answer.option}</p>}
      {answer.text && <p className={`text-body text-text ${PLAIN_TEXT}`}>{answer.text}</p>}
      <div className="flex flex-wrap items-center gap-x-4">
        <p className="text-meta text-text-muted">
          Answered by {answer.by ? answer.by.fullName || answer.by.username : "Deleted user"} ·{" "}
          {new Date(answer.at).toLocaleString()}
        </p>
        {onMakeRule && <MakeRuleButton answer={answer} onMakeRule={onMakeRule} />}
      </div>
    </div>
  );
}

export function WillNotRun() {
  return (
    <p className="text-body text-warning" data-testid="question-will-not-run">
      Nothing will run it yet. See the Agent field<span className="lg:hidden"> in All Details</span>.
    </p>
  );
}
