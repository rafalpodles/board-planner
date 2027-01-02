"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ApiTaskQuestion } from "@/types";
import { MakeRuleButton, type MakeRule } from "@/components/tasks/question-view";
import { MarkdownContent } from "@/components/ui/MarkdownContent";
import { formattingHidesText } from "@/lib/plan-markdown";
import type { ReferenceScope } from "@/lib/task-references";

export type TaskPlanQuestion = ApiTaskQuestion & { kind: "plan" };

export const isPlan = (question: ApiTaskQuestion): question is TaskPlanQuestion => question.kind === "plan";

// The plan's headings stay below the card's, and nothing wide runs out of sight
const LOOKS = "[&_:is(td,th)]:min-w-20 [&_:is(td,th)]:[overflow-wrap:anywhere] [&_pre]:whitespace-pre-wrap [&_pre_code]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere] [&_:is(h1,h2,h3,h4,h5,h6)]:mt-4 [&_:is(h1,h2,h3,h4,h5,h6)]:mb-1 [&_:is(h1,h2,h3,h4,h5,h6)]:text-body-strong [&>:first-child]:mt-0";

export function PlanText({ text, scope }: { text: string; scope?: ReferenceScope | null }) {
  const asWritten = useMemo(() => formattingHidesText(text), [text]);
  const box = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);

  useEffect(() => {
    const shown = box.current;
    if (!shown) return;
    const measure = () => setWide(shown.scrollWidth > shown.clientWidth);
    measure();
    const resized = new ResizeObserver(measure);
    resized.observe(shown);
    return () => resized.disconnect();
  }, [text, asWritten]);

  if (asWritten) {
    return (
      <div className="flex min-w-0 flex-col gap-1" data-testid="plan-text">
        <p className="text-meta text-text-muted">Shown as written</p>
        <p className="whitespace-pre-wrap text-body text-text [overflow-wrap:anywhere]">{text}</p>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {wide && <p className="text-meta text-text-muted">Scroll for the whole table</p>}
      <div
        ref={box}
        className={`focus-ring prose prose-sm max-w-none min-w-0 overflow-x-auto text-body break-words ${LOOKS}`}
        data-testid="plan-text"
        {...(wide ? { tabIndex: 0, role: "region", "aria-label": "Plan" } : {})}
      >
        <MarkdownContent scope={scope} spellOutLinks headingsFrom={3}>
          {text}
        </MarkdownContent>
      </div>
    </div>
  );
}

export function PlanVerdictLine({ plan, onMakeRule }: { plan: TaskPlanQuestion; onMakeRule?: MakeRule }) {
  const { answer } = plan;
  if (!answer) return null;
  const rejected = answer.verdict === "rejected";
  return (
    <div className={`group flex flex-col gap-1 border-l-2 pl-3 ${rejected ? "border-danger" : "border-success"}`} data-testid="plan-verdict">
      {answer.text && (
        <>
          <p className="text-meta text-text-muted">{rejected ? "Why" : "Remarks"}</p>
          <p className="whitespace-pre-wrap text-body text-text [overflow-wrap:anywhere]">{answer.text}</p>
        </>
      )}
      <div className="flex flex-wrap items-center gap-x-4">
        <p className="text-meta text-text-muted">
          {rejected ? "Rejected" : "Approved"} by {answer.by ? answer.by.fullName || answer.by.username : "Deleted user"} ·{" "}
          {new Date(answer.at).toLocaleString()}
        </p>
        {answer.text && onMakeRule && <MakeRuleButton answer={answer} onMakeRule={onMakeRule} />}
      </div>
    </div>
  );
}
