"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useApi } from "@/hooks/use-api";
import { Button } from "@/components/ui/Button";
import { Textarea } from "@/components/ui/Textarea";
import { nameOf } from "@/components/tasks/HoldPanel";
import { SectionLabel } from "@/components/tasks/detail/atoms";
import { AnsweredQuestion, OptionList, OptionText, QuestionText } from "@/components/tasks/question-view";
import { columnFor, type AnyColumn } from "@/lib/columns";
import { formatMoment } from "@/lib/connection-health";
import { ARCHIVED_SINCE, MAX_ANSWER_CHARS, MOVED_SINCE } from "@/lib/task-question-record";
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
}

/** What stands between the reader and an answer, judged from the task on screen. */
type Standing = "answerable" | "answered" | "running" | "archived" | "taken" | "moved" | "no-right" | "closed";

interface Refusal {
  question: string;
  message: string;
  holder?: ApiTaskHold;
}

const isRunning = (task: ApiTask) => !!(task.execution?.phase || task.execution?.workerId);

function standingOf(task: QuestionPanelProps["task"], waitsIn: AnyColumn | undefined, mayMove: boolean): Standing {
  const { question } = task;
  if (question.state === "answered") return "answered";
  if (isRunning(task)) return "running";
  if (question.state === "closed") return "closed";
  if (!waitsIn) return "closed";
  if (question.canAnswer) return "answerable";
  if (task.archivedAt) return "archived";
  if (task.status !== question.askedIn) return task.hold && !task.hold.over ? "taken" : "moved";
  return mayMove ? "closed" : "no-right";
}

const HEADLINE: Record<Standing, string> = {
  answerable: "An agent needs your answer",
  "no-right": "An agent waits for an answer",
  taken: "An agent asked, and an agent session took the task before anybody answered",
  moved: "An agent asked, and the task was moved before anybody answered",
  archived: "An agent asked, and the task was archived before anybody answered",
  running: "An agent asked, and a new run started before anybody answered",
  closed: "An agent asked, and the question can no longer be answered here",
  answered: "Answered",
};

export function QuestionPanel({ projectId, task, columns, viewerId, mayMove, onAnswered, onReload, onMove }: QuestionPanelProps) {
  const api = useApi();
  const { question } = task;
  const [choice, setChoice] = useState({ question: "", option: "" });
  const [draft, setDraft] = useState({ question: "", text: "" });
  const [busy, setBusy] = useState<"send" | "move" | null>(null);
  const [failure, setFailure] = useState<{ question: string; message: string } | null>(null);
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
    const stillFits = text && standing === "answerable" ? " Check that what you wrote still fits." : "";
    if (refused && refused.question !== question.id && refused.question !== savedFor) {
      return { text: `Your answer was not sent, because the agent has asked something else since.${stillFits}`, refusal: true };
    }
    if (stillFits && draft.question !== question.id) return { text: `The agent has asked something else since.${stillFits}`, refusal: false };
    if (refused && mine && !unsent) return { text: "You already answered this question, and that answer is saved.", refusal: false };
    return refused && unsent ? { text: whyUnsent(standing, refused, mine, !!task.handover), refusal: true } : null;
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
    if (busy || !written) return;
    setBusy("send");
    setFailure(null);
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
      const message = status && error instanceof Error && error.message ? error.message : "The server could not be reached";
      if (status === 409 || status === 403 || status === 404) {
        const holder = (error as { body?: { holdConflict?: ApiTaskHold } }).body?.holdConflict;
        setRefused({ question: question.id, message, holder });
        await onReload();
        setFocus("headline");
      } else {
        setFailure({ question: question.id, message: sendAgain(message) });
        setFocus("submit");
      }
    } finally {
      setBusy(null);
    }
  }

  async function moveBack() {
    if (!waitsIn || busy) return;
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
      <SectionLabel>Question from an Agent</SectionLabel>

      <div
        className={`flex flex-col gap-4 rounded-lg border bg-bg-card p-4 ${standing === "answerable" ? "border-primary" : "border-border"}`}
      >
        <div className="flex flex-col gap-1">
          <h2
            ref={headline}
            id={`${group}-headline`}
            tabIndex={-1}
            className="focus-ring rounded-tag text-title-xs text-text"
            data-testid="question-headline"
          >
            {HEADLINE[standing]}
          </h2>
          <p className="text-meta text-text-muted">
            {question.askedBy.stepName ? `Asked during ${question.askedBy.stepName} · ` : "Asked "}
            {timeAgo(question.askedAt)}
          </p>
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
              label={question.options.length > 0 ? "Your Own Answer, or a Note to the Choice" : "Your Answer"}
              value={draft.text}
              maxLength={MAX_ANSWER_CHARS}
              rows={3}
              readOnly={busy !== null}
              onChange={(event) => write(event.target.value)}
            />
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <Button ref={submit} type="submit" disabled={busy !== null || !written}>
                {busy === "send" ? "Sending…" : "Answer and Continue"}
              </Button>
              <span className="text-meta text-text-muted">Saves the answer and sends the task back to work.</span>
            </div>
          </form>
        ) : question.answer ? (
          <AnsweredQuestion question={question} answer={question.answer} />
        ) : (
          <OptionList question={question} />
        )}

        <div role="status" className="flex flex-col gap-2 empty:-mt-4" data-testid="question-status">
          {busy === "send" && <span className="sr-only">Sending your answer…</span>}
          {standing === "answerable" && failure?.question === question.id && <p className="text-body text-danger">{failure.message}</p>}
          {noted && <p className={`text-body ${noted.refusal ? "text-danger" : "text-text-muted"}`}>{noted.text}</p>}
          <WhatNow task={task} standing={standing} labelOf={labelOf} mayMove={mayMove} />
        </div>

        {unsent && standing !== "answerable" && (
          <div className="flex flex-col gap-1 rounded-control border border-border bg-bg-input px-3 py-2" data-testid="question-unsent">
            <p className="text-meta text-text-muted">What You Wrote, Not Sent</p>
            {option && <p className="text-body-strong text-text [overflow-wrap:anywhere]">{option}</p>}
            {text && <p className="whitespace-pre-wrap text-body text-text [overflow-wrap:anywhere]">{text}</p>}
          </div>
        )}

        {standing === "moved" && mayMove && (
          <div>
            <Button variant="secondary" size="sm" onClick={moveBack} disabled={busy !== null}>
              {busy === "move" ? "Moving…" : `Move Back to ${labelOf(question.askedIn)}`}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}

const holderOf = ({ user, client }: ApiTaskHold) => `${nameOf(user)} through ${client}`;

const asSentence = (message: string) => `${message.charAt(0).toUpperCase()}${message.slice(1).replace(/\.$/, "")}.`;
const sendAgain = (message: string) =>
  `Your answer was not sent. ${asSentence(message)} Your answer is still here, so you can send it again.`;

function whyUnsent(standing: Standing, { message, holder }: Refusal, mine: boolean, aCommentIsRead: boolean): string {
  switch (standing) {
    case "answered": {
      const first = mine ? "You already answered this question, so this was not sent." : "Your answer was not sent, because somebody else answered first.";
      return aCommentIsRead ? `${first} To add it, post it as a comment before the next run starts: the agent reads it too.` : first;
    }
    case "running":
      return "Your answer was not sent, and the run under way will not see it. Post it as a comment to keep it on the task.";
    case "taken":
    case "moved":
    case "archived":
      return "Your answer was not sent. It stays here until you leave this page.";
    case "answerable":
      if (holder) return `Your answer is still here. It was not sent, because the task was taken by ${holderOf(holder)}.`;
      return [MOVED_SINCE, ARCHIVED_SINCE].includes(message) ? "Your answer is still here, and was not sent yet." : sendAgain(message);
    default:
      return `Your answer was not sent. ${asSentence(message)}`;
  }
}

function WhatNow({
  task,
  standing,
  labelOf,
  mayMove,
}: {
  task: QuestionPanelProps["task"];
  standing: Standing;
  labelOf: (status: string) => string;
  mayMove: boolean;
}) {
  const muted = "text-body text-text-muted";
  const column = labelOf(task.status);
  switch (standing) {
    case "answered":
      if (!task.handover) return null;
      return task.handover.willRun ? (
        <p className={muted}>The task is in {column} and waits for its assignee&apos;s machine. The next run reads this answer.</p>
      ) : (
        <p className="text-body text-warning" data-testid="question-will-not-run">
          The answer is saved and the task is in {column}, but {task.handover.why}.
        </p>
      );
    case "taken":
      return (
        <p className={muted}>
          Taken by {holderOf(task.hold!)} since {formatMoment(new Date(task.hold!.since))}. An answer is taken only in {labelOf(task.question.askedIn)}.{" "}
          {mayMove ? "To answer, take the task back under Agent Session." : "Somebody who may move the task can take it back."}
        </p>
      );
    case "moved":
      return (
        <p className={muted}>
          The task is in {column} now, and an answer is taken only in {labelOf(task.question.askedIn)}.{" "}
          {mayMove ? "Move it back to answer. A run that starts before that works without an answer." : "Somebody who may move it can send it back."}
        </p>
      );
    case "archived":
      return <p className={muted}>Restore the task to answer.</p>;
    case "running":
      return <p className={muted}>The agent works without an answer now. It can ask again.</p>;
    case "no-right":
      return <p className={muted}>Your role on this board does not let you answer. Somebody who may edit and move this task can.</p>;
    case "closed":
      return <p className={muted}>You can write what the agent should know in a comment.</p>;
    default:
      return null;
  }
}
