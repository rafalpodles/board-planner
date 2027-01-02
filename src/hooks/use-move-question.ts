"use client";

import { useState } from "react";
import { useToast } from "@/components/ui/Toast";
import { ruleConflictIn, runConflictIn } from "@/lib/move-refusal";
import type { RuleConflict, RunConflict } from "@/types";

/** What a person has agreed to so far. Each comes from its own question: one click never agrees to both */
export interface MoveAnswers {
  force?: true;
  overrideReason?: string;
}

export interface MoveQuestion {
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

const notMoved = (err: unknown) => ((err as { status?: number } | null)?.status === 403 ? "Your role does not allow this." : "Not moved. Try again.");

/** A refused move is a question to a person: take it from the worker, or past the column's rules */
export function useMoveQuestion({ failed, onMoved, onSettled, onRefusedByRules }: Options): MoveQuestions {
  const { toast } = useToast();
  // A move may wait seconds for GitHub, so a second one can be refused before the first was answered
  const [waiting, setWaiting] = useState<MoveQuestion[]>([]);
  const question = waiting[0] ?? null;
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  const next = () => {
    setError("");
    setWaiting(([, ...rest]) => rest);
  };

  function questionIn(err: unknown, { taskKey, write }: Pick<MoveQuestion, "taskKey" | "write">, answers: MoveAnswers = {}): MoveQuestion | null {
    const run = runConflictIn(err);
    const rules = run ? undefined : ruleConflictIn(err);
    if (rules) onRefusedByRules?.();
    return run || rules ? { taskKey, write, answers, run, rules } : null;
  }

  function ask(err: unknown, move: Pick<MoveQuestion, "taskKey" | "write">): boolean {
    const asked = questionIn(err, move);
    if (asked) setWaiting((before) => [...before, asked]);
    return !!asked;
  }

  async function answer(more: MoveAnswers) {
    if (!question || sending) return;
    const answers = { ...question.answers, ...more };
    setSending(true);
    setError("");
    try {
      await question.write(answers);
      toast(answers.force ? `${question.taskKey} taken from the worker` : `${question.taskKey} moved to ${question.rules?.column.label}`, "success");
      onMoved?.();
      next();
    } catch (err) {
      const further = questionIn(err, question, answers);
      if (further) {
        setWaiting(([, ...rest]) => [further, ...rest]);
        return;
      }
      if (question.rules) {
        setError(notMoved(err));
        return;
      }
      toast(failed, "error");
      next();
    } finally {
      setSending(false);
    }
    onSettled();
  }

  return { question, sending, error, ask, answer, close: next };
}
