"use client";

import { useEffect, useRef, useState } from "react";
import { useToast } from "@/components/ui/Toast";
import { notMoved, overrideFailed, ruleConflictIn, runConflictIn } from "@/lib/move-refusal";
import type { RuleConflict, RunConflict } from "@/types";

/** What a person has agreed to so far. Each comes from its own question: one click never agrees to both */
export interface MoveAnswers {
  force?: true;
  overrideReason?: string;
}

export interface MoveQuestion {
  /** One refusal: the same task refused again is another question */
  id: number;
  taskKey: string;
  /** The same move again, with what has been agreed to */
  write: (answers: MoveAnswers) => Promise<unknown>;
  answers: MoveAnswers;
  run?: RunConflict;
  rules?: RuleConflict;
}

interface Options {
  failed: string;
  onMoved?: () => void;
  /** After a move that went through or failed for good, and not between two questions */
  onSettled: () => void;
  onRefusedByRules?: () => void;
}

export interface MoveQuestions {
  question: MoveQuestion | null;
  sending: boolean;
  error: string;
  /** Whether a refusal was a question, so the caller has nothing of its own to say */
  ask: (err: unknown, move: Pick<MoveQuestion, "taskKey" | "write">) => boolean;
  answer: (more: MoveAnswers) => Promise<void>;
  close: () => void;
}

/** A refused move is a question to a person: take it from the worker, or past the column's rules */
export function useMoveQuestion({ failed, onMoved, onSettled, onRefusedByRules }: Options): MoveQuestions {
  const { toast } = useToast();
  // A move may wait seconds for GitHub, so a second one can be refused before the first was answered
  const refusals = useRef(0);
  const [waiting, setWaiting] = useState<MoveQuestion[]>([]);
  const question = waiting[0] ?? null;
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<{ id: number; said: string } | null>(null);
  const error = failure && failure.id === question?.id ? failure.said : "";
  // Nobody sees a question once its task or board is closed
  const onScreen = useRef(true);
  useEffect(() => {
    onScreen.current = true;
    return () => {
      onScreen.current = false;
    };
  }, []);

  const next = () => setWaiting(([, ...rest]) => rest);

  function questionIn(err: unknown, { taskKey, write }: Pick<MoveQuestion, "taskKey" | "write">, answers: MoveAnswers = {}): MoveQuestion | null {
    const run = runConflictIn(err);
    const rules = run ? undefined : ruleConflictIn(err);
    if (rules) onRefusedByRules?.();
    return run || rules ? { id: ++refusals.current, taskKey, write, answers, run, rules } : null;
  }

  function ask(err: unknown, move: Pick<MoveQuestion, "taskKey" | "write">): boolean {
    const asked = questionIn(err, move);
    if (asked && !onScreen.current) {
      toast(notMoved(asked), "error");
    } else if (asked) {
      // Of two refusals of one task only the later is true
      setWaiting((before) =>
        before.some(({ taskKey }) => taskKey === asked.taskKey) ? before.map((one) => (one.taskKey === asked.taskKey ? asked : one)) : [...before, asked]
      );
    }
    return !!asked;
  }

  async function answer(more: MoveAnswers) {
    if (!question || sending) return;
    const answers = { ...question.answers, ...more };
    setSending(true);
    setFailure(null);
    try {
      await question.write(answers);
      toast(answers.force ? `${question.taskKey} taken from the worker` : `${question.taskKey} moved to ${question.rules?.column.label}`, "success");
      onMoved?.();
      next();
    } catch (err) {
      const further = questionIn(err, question, answers);
      if (further) {
        if (!onScreen.current) toast(notMoved(further), "error");
        setWaiting(([, ...rest]) => [further, ...rest]);
        return;
      }
      if (question.rules && onScreen.current) {
        setFailure({ id: question.id, said: overrideFailed(err, "moved") });
        onSettled();
        return;
      }
      toast(failed, "error");
      // A reason already given is worth another try, asked as a new question so the focus returns to it
      if (answers.overrideReason) setWaiting(([, ...rest]) => [{ ...question, id: ++refusals.current }, ...rest]);
      else next();
    } finally {
      setSending(false);
    }
    onSettled();
  }

  return { question, sending, error, ask, answer, close: next };
}
