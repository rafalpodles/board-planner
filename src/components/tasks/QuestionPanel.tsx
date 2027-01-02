"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useApi } from "@/hooks/use-api";
import { Button } from "@/components/ui/Button";
import { Textarea } from "@/components/ui/Textarea";
import { SectionLabel } from "@/components/tasks/detail/atoms";
import { AnsweredQuestion, OptionList, OptionText, QuestionText } from "@/components/tasks/question-view";
import { columnFor, type AnyColumn } from "@/lib/columns";
import { escalationColumnId } from "@/lib/escalation";
import { ARCHIVED_SINCE, MAX_ANSWER_CHARS, MOVED_SINCE } from "@/lib/task-question-record";
import { timeAgo } from "@/lib/time";
import { ApiTask, ApiTaskQuestion } from "@/types";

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
type Standing = "answerable" | "answered" | "running" | "archived" | "moved" | "no-right" | "closed";

const isRunning = (task: ApiTask) => !!(task.execution?.phase || task.execution?.workerId);

function standingOf(task: QuestionPanelProps["task"], askedIn: string | undefined, mayMove: boolean): Standing {
  const { question } = task;
  if (question.state === "answered") return "answered";
  if (isRunning(task)) return "running";
  if (question.state === "closed") return "closed";
  if (task.archivedAt) return "archived";
  if (question.canAnswer) return "answerable";
  if (askedIn && task.status !== askedIn) return "moved";
  return mayMove ? "closed" : "no-right";
}

const HEADLINE: Record<Standing, string> = {
  answerable: "An agent needs your answer",
  "no-right": "An agent waits for an answer",
  moved: "An agent asked, and the task was moved before anybody answered",
  archived: "An agent asked, and the task was archived before anybody answered",
  running: "An agent asked, and a new run started before anybody answered",
  closed: "An agent asked, and the question can no longer be answered here",
  answered: "Answered",
};

export function QuestionPanel({ projectId, task, columns, viewerId, mayMove, onAnswered, onReload, onMove }: QuestionPanelProps) {
  const api = useApi();
  const { question } = task;
  const [option, setOption] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<"send" | "move" | null>(null);
  const [failure, setFailure] = useState("");
  const [refused, setRefused] = useState<{ question: string; message: string } | null>(null);
  const headline = useRef<HTMLHeadingElement>(null);
  const submit = useRef<HTMLButtonElement>(null);
  const [focus, setFocus] = useState<"headline" | "submit" | null>(null);
  const group = useId();

  useEffect(() => {
    if (!focus) return;
    (focus === "submit" && submit.current ? submit.current : headline.current)?.focus();
    setFocus(null);
  }, [focus]);

  const askedIn = escalationColumnId(columns);
  const standing = standingOf(task, askedIn, mayMove);
  const labelOf = (status: string) => columnFor({ columns }, status)?.label ?? status;
  const chosen = question.options.includes(option) ? option : "";
  const given = { option: chosen, text: text.trim() };
  const written = !!(given.option || given.text);
  const isTheSavedAnswer =
    !!viewerId && question.answer?.by?._id === viewerId && question.answer.option === given.option && question.answer.text === given.text;
  const unsent = !busy && !!(option || given.text) && !isTheSavedAnswer;
  const askedAgain = refused !== null && refused.question !== question.id;

  async function send(event: FormEvent) {
    event.preventDefault();
    if (busy || !written) return;
    setBusy("send");
    setFailure("");
    setRefused(null);
    try {
      const reply = (await api.post(`/api/projects/${projectId}/tasks/${task._id}/answer`, {
        question: question.id,
        ...(given.option ? { option: given.option } : {}),
        ...(given.text ? { text: given.text } : {}),
      })) as ApiTask;
      await onAnswered(reply);
      setOption("");
      setText("");
      setFocus("headline");
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      const message = status && error instanceof Error && error.message ? error.message : "the server could not be reached";
      if (status === 409 || status === 403 || status === 404) {
        setRefused({ question: question.id, message });
        await onReload();
        setFocus("headline");
      } else {
        setFailure(sendAgain(message));
        setFocus("submit");
      }
    } finally {
      setBusy(null);
    }
  }

  async function moveBack() {
    if (!askedIn || busy) return;
    setBusy("move");
    try {
      await onMove(askedIn);
    } finally {
      setBusy(null);
      setFocus("headline");
    }
  }

  return (
    <section className="flex flex-col gap-3" data-testid="question-panel" data-standing={standing} aria-labelledby={`${group}-headline`}>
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
                    className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-control border px-3 py-2.5 hover:border-primary
                      has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-primary ${
                        chosen === each ? "border-primary bg-primary/10" : "border-border"
                      }`}
                  >
                    <input
                      type="radio"
                      name={group}
                      value={each}
                      checked={chosen === each}
                      onChange={() => setOption(each)}
                      className="mt-1 shrink-0 accent-primary outline-none"
                    />
                    <OptionText question={question} option={each} />
                  </label>
                ))}
                {chosen && (
                  <div className="pt-1">
                    <Button type="button" variant="linkMuted" size="sm" onClick={() => setOption("")}>
                      Clear the Choice
                    </Button>
                  </div>
                )}
              </fieldset>
            )}
            <Textarea
              label={question.options.length > 0 ? "Your Own Answer, or a Note to the Choice" : "Your Answer"}
              value={text}
              maxLength={MAX_ANSWER_CHARS}
              rows={3}
              readOnly={busy !== null}
              onChange={(event) => setText(event.target.value)}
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
          {failure && <p className="text-body text-danger">{failure}</p>}
          {unsent && refused && (
            <p className="text-body text-danger">{whyUnsent(standing, isRunning(task), refused.message, askedAgain)}</p>
          )}
          <WhatNow task={task} standing={standing} labelOf={labelOf} askedIn={askedIn} mayMove={mayMove} />
        </div>

        {unsent && standing !== "answerable" && (
          <div className="flex flex-col gap-1 rounded-control border border-border bg-bg-input px-3 py-2" data-testid="question-unsent">
            <p className="text-meta text-text-muted">What You Wrote, Not Sent</p>
            {option && <p className="text-body-strong text-text [overflow-wrap:anywhere]">{option}</p>}
            {text.trim() && <p className="whitespace-pre-wrap text-body text-text [overflow-wrap:anywhere]">{text.trim()}</p>}
          </div>
        )}

        {standing === "moved" && mayMove && askedIn && (
          <div>
            <Button variant="secondary" size="sm" onClick={moveBack} disabled={busy !== null}>
              {busy === "move" ? "Moving…" : `Move Back to ${labelOf(askedIn)}`}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}

const sendAgain = (message: string) =>
  `Your answer was not sent: ${message.replace(/\.$/, "")}. It is still here, so you can send it again.`;

function whyUnsent(standing: Standing, running: boolean, message: string, askedAgain: boolean): string {
  switch (standing) {
    case "answered":
      if (running) return "Your answer was not sent, because somebody else answered first and a run is already working with that answer.";
      return "Your answer was not sent, because somebody else answered first. To add yours, post it as a comment before the next run starts: the agent reads it too.";
    case "running":
      return "Your answer was not sent, and the run under way will not see it. Post it as a comment to keep it on the task.";
    case "moved":
    case "archived":
      return "Your answer was not sent. It stays here until you leave this page.";
    case "answerable":
      if (askedAgain) return "Your answer was not sent, because the agent has asked something else since. Check that what you wrote still fits.";
      return [MOVED_SINCE, ARCHIVED_SINCE].includes(message) ? "Your answer is still here, and was not sent yet." : sendAgain(message);
    default:
      return `Your answer was not sent: ${message}`;
  }
}

function WhatNow({
  task,
  standing,
  labelOf,
  askedIn,
  mayMove,
}: {
  task: QuestionPanelProps["task"];
  standing: Standing;
  labelOf: (status: string) => string;
  askedIn: string | undefined;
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
    case "moved":
      return (
        <p className={muted}>
          The task is in {column} now, and an answer is taken only in {labelOf(askedIn ?? "")}.{" "}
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
