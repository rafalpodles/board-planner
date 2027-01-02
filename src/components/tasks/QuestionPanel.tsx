"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useApi } from "@/hooks/use-api";
import { HELD_LOOK } from "@/hooks/use-seen";
import { Button } from "@/components/ui/Button";
import { Textarea } from "@/components/ui/Textarea";
import { nameOf } from "@/components/tasks/HoldPanel";
import { SectionLabel } from "@/components/tasks/detail/atoms";
import { AnsweredQuestion, OptionList, OptionText, QuestionText, type MakeRule } from "@/components/tasks/question-view";
import { columnFor, type AnyColumn } from "@/lib/columns";
import { MAX_ANSWER_CHARS, NO_WAY_BACK } from "@/lib/task-question-record";
import { timeAgo } from "@/lib/time";
import { ApiTask, ApiTaskHold, ApiTaskQuestion } from "@/types";

interface QuestionPanelProps {
  projectId: string;
  task: ApiTask & { question: ApiTaskQuestion };
  columns: AnyColumn[];
  viewerId?: string;
  mayMove: boolean;
  /** Takes the answer's own reply, and settles once the page shows the task as it is now */
  onAnswered: (reply: ApiTask) => Promise<void>;
  onReload: () => Promise<void>;
  onMove: (status: string) => Promise<void>;
  onMakeRule?: MakeRule;
  /** Inside a row that already says it is a question */
  inRow?: boolean;
  /** The list it is in has changed a moment ago, so a button may have moved under the hand */
  held?: boolean;
}

/** What stands between the reader and an answer, judged from the task on screen. */
type Standing = "answerable" | "answered" | "new-run" | "agent-gone" | "archived" | "taken" | "moved" | "no-right" | "closed";

interface Refusal {
  question: string;
  message: string;
  holder?: ApiTaskHold;
}

const isRunning = (task: ApiTask) => !!(task.execution?.phase || task.execution?.workerId);

function standingOf(task: QuestionPanelProps["task"], waitsIn: AnyColumn | undefined, mayMove: boolean): Standing {
  const { question } = task;
  if (question.state === "answered") return "answered";
  if (question.askedBy.kind === "session") {
    if (question.state === "closed") return "agent-gone";
    return question.canAnswer ? "answerable" : "no-right";
  }
  if (isRunning(task) || question.state === "closed") return "new-run";
  if (!waitsIn) return "closed";
  if (question.canAnswer) return "answerable";
  if (task.archivedAt) return "archived";
  if (task.status !== question.askedIn) return task.hold && !task.hold.over ? "taken" : "moved";
  return mayMove ? "new-run" : "no-right";
}

function headlineFor(standing: Standing, { hold }: ApiTask): string {
  switch (standing) {
    case "answerable":
    case "no-right":
      return "An agent needs an answer";
    case "answered":
      return "Answered";
    case "taken":
      return `Not answered: the task was taken by ${nameOf(hold!.user)}`;
    case "moved":
      return "Not answered: the task was moved";
    case "archived":
      return "Not answered: the task is archived";
    case "new-run":
      return "Not answered: a new run started";
    case "agent-gone":
      return "Not answered: the agent stopped waiting";
    case "closed":
      return "Not answered: its column was removed";
  }
}

export function QuestionPanel({ projectId, task, columns, viewerId, mayMove, onAnswered, onReload, onMove, onMakeRule, inRow = false, held = false }: QuestionPanelProps) {
  const api = useApi();
  const { question } = task;
  const [choice, setChoice] = useState({ question: "", option: "" });
  const [draft, setDraft] = useState({ question: "", text: "" });
  const [busy, setBusy] = useState<"send" | "move" | null>(null);
  const [failedFor, setFailedFor] = useState("");
  const [refused, setRefused] = useState<Refusal | null>(null);
  const [savedFor, setSavedFor] = useState("");
  const card = useRef<HTMLElement>(null);
  const headline = useRef<HTMLHeadingElement>(null);
  const submit = useRef<HTMLButtonElement>(null);
  const [focus, setFocus] = useState<"headline" | "submit" | null>(null);
  const group = useId();

  useEffect(() => {
    if (!focus) return;
    setFocus(null);
    // Disabling the button that was pressed leaves the focus on the page's body
    const held = document.activeElement;
    if (held && held !== document.body && !card.current?.contains(held)) return;
    (focus === "submit" && submit.current ? submit.current : headline.current)?.focus();
  }, [focus]);

  const waitsIn = columns.find((column) => column.id === question.askedIn);
  const standing = standingOf(task, waitsIn, mayMove);
  const labelOf = (status: string) => columnFor({ columns }, status)?.label ?? status;
  const option = choice.question === question.id && question.options.includes(choice.option) ? choice.option : "";
  const text = draft.text.trim();
  const written = !!(option || text);
  const mine = !!viewerId && question.answer?.by?._id === viewerId;
  const unsent = !busy && written;

  const savedAfterAll = [question, ...(task.earlierQuestions ?? [])].find(({ id, answer }) => {
    if ((choice.option && choice.question !== id) || (text && draft.question !== id)) return false;
    const sent = { option: choice.option, text };
    return !!viewerId && answer?.by?._id === viewerId && answer.option === sent.option && answer.text === sent.text;
  });
  if (savedAfterAll) {
    setSavedFor(savedAfterAll.id);
    clearForm();
  }

  function clearForm() {
    setChoice({ question: "", option: "" });
    setDraft({ question: "", text: "" });
  }

  function notice(): { text: string; refusal: boolean } | null {
    if (busy) return null;
    if (refused && refused.question !== question.id && refused.question !== savedFor) {
      return { text: "Not sent: the agent asked something new.", refusal: true };
    }
    if (text && standing === "answerable" && draft.question !== question.id) return { text: "The agent asked something new.", refusal: false };
    if (standing === "answerable" && failedFor === question.id) return { text: NOT_SENT, refusal: true };
    const why = refused && unsent ? whyUnsent(standing, refused, mine, !!task.handover) : "";
    return why ? { text: why, refusal: true } : null;
  }
  const noted = notice();

  function choose(next: string) {
    setChoice({ question: question.id, option: next });
    if (refused?.question !== question.id) setRefused(null);
  }

  function write(next: string) {
    setDraft({ question: question.id, text: next });
    if (refused?.question !== question.id) setRefused(null);
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    if (busy || held || !written) return;
    setBusy("send");
    setFailedFor("");
    setRefused(null);
    try {
      const reply = (await api.post(`/api/projects/${projectId}/tasks/${task._id}/answer`, {
        question: question.id,
        ...(option ? { option } : {}),
        ...(text ? { text } : {}),
      })) as ApiTask;
      await onAnswered(reply);
      clearForm();
      setFocus("headline");
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      if (status === 409 || status === 403 || status === 404) {
        const holder = (error as { body?: { holdConflict?: ApiTaskHold } }).body?.holdConflict;
        setRefused({ question: question.id, message: error instanceof Error ? error.message : "", holder });
        await onReload();
        setFocus("headline");
      } else {
        setFailedFor(question.id);
        setFocus("submit");
      }
    } finally {
      setBusy(null);
    }
  }

  async function moveBack() {
    if (!waitsIn || busy || held) return;
    setBusy("move");
    try {
      await onMove(question.askedIn);
    } finally {
      setBusy(null);
      setFocus("headline");
    }
  }

  return (
    <section ref={card} className="flex flex-col gap-3" data-testid="question-panel" data-standing={standing} aria-labelledby={`${group}-headline`}>
      {!inRow && <SectionLabel>Question from an Agent</SectionLabel>}

      <div
        className={`flex flex-col gap-4 ${inRow ? "" : `rounded-lg border bg-bg-card p-4 ${standing === "answerable" ? "border-primary" : "border-border"}`}`}
      >
        <div className={inRow && standing === "answerable" ? "sr-only" : "flex flex-col gap-1"}>
          <h2
            ref={headline}
            id={`${group}-headline`}
            tabIndex={-1}
            className="focus-ring rounded-tag text-title-xs text-text"
            data-testid="question-headline"
          >
            {headlineFor(standing, task)}
          </h2>
          {!inRow && (
            <p className="text-meta text-text-muted">
              {question.askedBy.stepName ? `Asked during ${question.askedBy.stepName} · ` : "Asked "}
              {timeAgo(question.askedAt)}
            </p>
          )}
        </div>

        <QuestionText question={question} />

        {standing === "answerable" ? (
          <form onSubmit={send} className="flex flex-col gap-4">
            {question.options.length > 0 && (
              <fieldset className="flex min-w-0 flex-col gap-2" disabled={busy !== null}>
                <legend className="mb-2 text-sm font-medium text-text-muted">Choose an Option</legend>
                {question.options.map((each) => (
                  <label
                    key={each}
                    className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-control border px-3 py-2.5 ${
                        option === each ? "border-primary bg-primary/10" : "border-border hover:border-text-muted"
                      }`}
                  >
                    <input
                      type="radio"
                      name={group}
                      value={each}
                      checked={option === each}
                      onChange={() => choose(each)}
                      className="focus-ring mt-1 shrink-0 rounded-full accent-primary"
                    />
                    <OptionText question={question} option={each} />
                  </label>
                ))}
                {option && (
                  <div className="pt-1">
                    <Button type="button" variant="linkMuted" size="sm" onClick={() => choose("")}>
                      Clear the Choice
                    </Button>
                  </div>
                )}
              </fieldset>
            )}
            <Textarea
              label={question.options.length > 0 ? "Your Own Answer or a Note" : "Your Answer"}
              value={draft.text}
              maxLength={MAX_ANSWER_CHARS}
              rows={3}
              readOnly={busy !== null}
              onChange={(event) => write(event.target.value)}
            />
            <div>
              <Button ref={submit} type="submit" className={HELD_LOOK} aria-disabled={held || undefined} disabled={busy !== null || !written}>
                {busy === "send" ? "Sending…" : question.askedBy.kind === "session" ? "Answer" : "Answer and Continue"}
              </Button>
            </div>
          </form>
        ) : question.answer ? (
          <AnsweredQuestion question={question} answer={question.answer} onMakeRule={onMakeRule} />
        ) : (
          <OptionList question={question} />
        )}

        <div role="status" className="flex flex-col gap-2 empty:-mt-4" data-testid="question-status">
          {busy === "send" && <span className="sr-only">Sending your answer…</span>}
          {noted && <p className={`text-body ${noted.refusal ? "text-danger" : "text-text-muted"}`}>{noted.text}</p>}
          <WhatNow standing={standing} mayMove={mayMove} unsent={unsent} willRun={task.handover?.willRun} />
        </div>

        {unsent && standing !== "answerable" && (
          <div className="flex flex-col gap-1 rounded-control border border-border bg-bg-input px-3 py-2" data-testid="question-unsent">
            <p className="text-meta text-text-muted">Not Sent</p>
            {option && <p className="text-body-strong text-text [overflow-wrap:anywhere]">{option}</p>}
            {text && <p className="whitespace-pre-wrap text-body text-text [overflow-wrap:anywhere]">{text}</p>}
          </div>
        )}

        {standing === "moved" && mayMove && (
          <div>
            <Button variant="secondary" size="sm" className={HELD_LOOK} onClick={moveBack} aria-disabled={held || undefined} disabled={busy !== null}>
              {busy === "move" ? "Moving…" : `Move Back to ${labelOf(question.askedIn)}`}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}

const NOT_SENT = "Not sent. Try again.";

/** Empty where the headline says it. */
function whyUnsent(standing: Standing, { message, holder }: Refusal, mine: boolean, aCommentIsRead: boolean): string {
  if (standing === "answerable") {
    if (holder) return `Not sent: the task was taken by ${nameOf(holder.user)}.`;
    return message === NO_WAY_BACK ? "Not sent: the board has no approved column." : NOT_SENT;
  }
  if (standing !== "answered") return "";
  const first = mine ? "Not sent: you already answered." : "Not sent: somebody answered first.";
  return aCommentIsRead ? `${first} ${COMMENT_INSTEAD}` : first;
}

const COMMENT_INSTEAD = "Post your answer as a comment for the next run.";

function WhatNow({ standing, mayMove, unsent, willRun }: { standing: Standing; mayMove: boolean; unsent: boolean; willRun?: boolean }) {
  if (standing === "answered") {
    return willRun === false ? (
      <p className="text-body text-warning" data-testid="question-will-not-run">
        Nothing will run it yet. See the Agent field<span className="lg:hidden"> in All Details</span>.
      </p>
    ) : null;
  }
  const line = whatToDo(standing, mayMove, unsent);
  return line ? <p className="text-body text-text-muted">{line}</p> : null;
}

function whatToDo(standing: Standing, mayMove: boolean, unsent: boolean): string {
  switch (standing) {
    case "taken":
    case "moved":
    case "archived":
    case "no-right":
      if (!mayMove) return "To answer, you need the right to edit and move tasks.";
      if (standing === "taken") return "To answer, take the task back.";
      return standing === "archived" ? "Restore it to answer." : "";
    case "new-run":
      return unsent ? COMMENT_INSTEAD : "";
    case "agent-gone":
      return unsent ? "Post your answer as a comment." : "";
    case "closed":
      return COMMENT_INSTEAD;
    default:
      return "";
  }
}
