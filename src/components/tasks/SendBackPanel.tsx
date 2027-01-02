"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useApi } from "@/hooks/use-api";
import { HELD_LOOK } from "@/hooks/use-seen";
import { Button } from "@/components/ui/Button";
import { Textarea } from "@/components/ui/Textarea";
import { nameOf } from "@/components/tasks/HoldPanel";
import { nameOfComment, PickFrom, SentComments } from "@/components/tasks/PullRequestComments";
import { SectionLabel } from "@/components/tasks/detail/atoms";
import { IN_LINE_WITH_APPROVE } from "@/components/tasks/detail/PullRequestApproval";
import { WillNotRun } from "@/components/tasks/question-view";
import { underReview } from "@/lib/review-row";
import { COMMENTS_CHANGED, COMMENTS_UNREAD, wasSettled } from "@/lib/send-back-words";
import { MAX_ANSWER_CHARS, NO_WAY_BACK } from "@/lib/task-question-record";
import { ApiPullRequestComment, ApiPullRequestComments, ApiSendBack, ApiTask, ApiTaskHold, PickedComment } from "@/types";

interface SendBackPanelProps {
  projectId: string;
  task: ApiTask;
  /** Takes the server's own reply, and settles once the page shows the task as it is now */
  onSent: (reply: ApiTask) => Promise<void>;
  onReload: () => Promise<void>;
  /** The task's key, in its row of My Tasks: open from the start, and without what the row says already */
  inRow?: string;
  /** The list around it has changed a moment ago, so a button may have moved under the hand */
  held?: boolean;
  /** Whether the form is open, and what it holds: when that changes, what is below moves */
  onShown?: (writing: boolean, what: string) => void;
}

const NOT_SENT = "Not sent. Try again.";
const TASK_CHANGED = "Not sent: the task has changed.";

const unread = (error: unknown): string => Object.values(COMMENTS_UNREAD).find((why) => error instanceof Error && error.message === why) ?? "";

const isTokenGone = (error: unknown) => unread(error) === COMMENTS_UNREAD.none;

// Not "disabled", which takes the keyboard's focus off the button it was just pressed with
const WAITS = "aria-disabled:cursor-default aria-disabled:opacity-50";
const NONE: ReadonlySet<string> = new Set();
const NAMED_AT_MOST = 3;

function whatChanged(comments: ApiPullRequestComment[]): string {
  const named = comments.slice(0, NAMED_AT_MOST).map(nameOfComment);
  const more = comments.length - named.length;
  return `Changed or gone on GitHub: ${named.join("; ")}${more > 0 ? `; and ${more} more` : ""}.`;
}

/** One's own arrived, though the answer to it did not */
function saysTheSame({ remarks, comments = [] }: NonNullable<ApiSendBack["sent"]>, draft: string, drafted: PickedComment[]): boolean {
  const same = (one: PickedComment) => (other: PickedComment) => (["author", "place", "text", "at"] as const).every((field) => one[field] === other[field]);
  return remarks === draft && drafted.every((each) => comments.some(same(each)));
}

function whyNotSent(error: unknown): string {
  const { status, body } = (error ?? {}) as { status?: number; body?: { holdConflict?: ApiTaskHold } };
  const message = error instanceof Error ? error.message : "";
  if (unread(error)) return `Not sent. ${unread(error)}`;
  if (status !== 409 && status !== 403 && status !== 404) return NOT_SENT;
  if (body?.holdConflict) return `Not sent: the task was taken by ${nameOf(body.holdConflict.user)}.`;
  if (message === wasSettled("merged")) return "Not sent: the pull request was merged.";
  if (message === wasSettled("closed")) return "Not sent: the pull request was closed.";
  if (message === NO_WAY_BACK) return "Not sent: the board has no approved column.";
  return status === 403 ? "Not sent: you may not move this task." : TASK_CHANGED;
}

/** Delivered work goes back to its agent with what to change, and the same pull request is corrected. */
export function SendBackPanel({ projectId, task, onSent, onReload, inRow, held = false, onShown }: SendBackPanelProps) {
  const api = useApi();
  const { sendBack } = task;
  const [writing, setWriting] = useState(!!inRow);
  const [remarks, setRemarks] = useState("");
  const [read, setRead] = useState<ApiPullRequestComments | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [changed, setChanged] = useState<ReadonlySet<string>>(new Set());
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState("");
  /** Said beside the form only: it does not explain why the form is gone */
  const [notice, setNotice] = useState("");
  const [focus, setFocus] = useState<"headline" | "opener" | null>(null);
  const headline = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const id = useId();

  useEffect(() => {
    if (!focus) return;
    setFocus(null);
    (focus === "opener" && opener.current ? opener.current : headline.current)?.focus();
  }, [focus]);

  useEffect(() => {
    if (!inRow || !writing) return;
    // It opens once the task is read, and the reader may have gone on to another row by then
    const at = document.activeElement;
    if (!at || at === document.body || box.current?.closest("li")?.contains(at)) box.current?.focus();
  }, [inRow, writing]);

  const sent = sendBack?.sent;
  const offered = !!sendBack?.canSend && !!sendBack.pullRequest;
  // A board whose token was taken away has no list, and no ticks on it either
  const list = sendBack?.canPick || !offered ? read : null;
  const picked = list ? ticked : NONE;
  const written = remarks.trim();
  const nothingToSend = !written && picked.size === 0;
  const chosen = (list?.comments ?? []).filter(({ id }) => picked.has(id));
  const draft = writing ? written : "";
  const drafted = writing ? chosen : [];
  const hasDraft = draft !== "" || drafted.length > 0;
  const arrived = (written !== "" || chosen.length > 0) && !busy && !!sent && saysTheSame(sent, written, chosen);
  const unsent = hasDraft && !busy && !offered && !arrived;
  const inTheRow = underReview(task.linkedPRs);
  const namesPullRequest = !inRow || inTheRow.length === 0 || inTheRow.some(({ url }) => url !== sendBack?.pullRequest?.url);
  const whyUnsent = sent ? "Not sent: the work was sent back already." : refused || TASK_CHANGED;

  useEffect(() => {
    if ((unsent || arrived) && document.activeElement === document.body) headline.current?.focus();
    if (!arrived) return;
    forget();
    if (inRow) void onSent(task);
  }, [unsent, arrived]);

  const nothingToShow = !offered && !hasDraft && !refused && (!!inRow || !sent);
  useEffect(() => {
    if (inRow && writing && nothingToShow && !busy) forget();
  }, [writing, nothingToShow, busy]);

  const what = [list?.comments.length, changed.size, refused, notice, unsent].join(" ");
  useEffect(() => onShown?.(writing, what), [writing, what]);

  if (nothingToShow) return null;

  function forget() {
    setRemarks("");
    setRead(null);
    setTicked(NONE);
    setChanged(NONE);
    setWriting(false);
    setRefused("");
    setNotice("");
  }

  /** Shows the comments as they are now. A tick stays only on what still says what was ticked. */
  function show(now: ApiPullRequestComments): string {
    const versions = new Map(now.comments.map(({ id, version }) => [id, version]));
    if (now.partial && [...picked].some((id) => !versions.has(id))) return COMMENTS_UNREAD.answer;
    const were = (list?.comments ?? []).filter(({ id }) => picked.has(id));
    const other = were.filter(({ id, version }) => versions.get(id) !== version);
    const gone = new Set(other.map(({ id }) => id));
    setRead(now);
    setTicked(new Set([...picked].filter((id) => !gone.has(id))));
    setChanged(gone);
    return other.length > 0 ? whatChanged(other) : "";
  }

  function pick(id: string, on: boolean) {
    setTicked(new Set(on ? [...picked, id] : [...picked].filter((each) => each !== id)));
    setChanged(new Set([...changed].filter((each) => each !== id)));
  }

  async function readComments() {
    if (reading || busy) return;
    setReading(true);
    setRefused("");
    setNotice("");
    try {
      setNotice(show((await api.get(`/api/projects/${projectId}/tasks/${task._id}/send-back/comments`)) as ApiPullRequestComments));
    } catch (error) {
      const { status } = (error ?? {}) as { status?: number };
      const moved = !unread(error) && (status === 403 || status === 404 || status === 409);
      if (moved) setRefused("The task has changed.");
      else setNotice(unread(error) || "Comments could not be read. Try again.");
      if (moved || isTokenGone(error)) await onReload();
    } finally {
      setReading(false);
    }
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const pullRequest = sendBack?.pullRequest?.url;
    if (busy || reading || held || nothingToSend || !pullRequest) return;
    setBusy(true);
    setRefused("");
    setNotice("");
    const comments = (list?.comments ?? []).filter(({ id }) => picked.has(id)).map(({ id, version }) => ({ id, version }));
    try {
      const reply = (await api.post(`/api/projects/${projectId}/tasks/${task._id}/send-back`, {
        pullRequest,
        remarks: remarks.trim(),
        ...(comments.length > 0 ? { comments } : {}),
      })) as ApiTask;
      await onSent(reply);
      forget();
      setFocus("headline");
    } catch (error) {
      const { body } = (error ?? {}) as { body?: Partial<ApiPullRequestComments> };
      if (error instanceof Error && error.message === COMMENTS_CHANGED && body?.comments) {
        setNotice(`Not sent. ${show({ comments: body.comments, incomplete: body.incomplete === true, partial: body.partial })}`);
        return;
      }
      const why = whyNotSent(error);
      if (why === NOT_SENT || unread(error)) {
        setNotice(why);
        if (isTokenGone(error)) await onReload();
        return;
      }
      setRefused(why);
      await onReload();
      if (!inRow) setFocus("headline");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flex flex-col gap-3" data-testid="send-back-panel" aria-labelledby={`${id}-headline`}>
      {!inRow && <SectionLabel>Delivered Work</SectionLabel>}
      <div className={`flex flex-col gap-4 ${inRow ? "" : "rounded-container border border-border bg-bg-card p-4"}`}>
        <div className={inRow && offered && !namesPullRequest ? "sr-only" : "flex flex-col gap-1"}>
          <h2 ref={headline} id={`${id}-headline`} tabIndex={-1} className="focus-ring rounded-tag text-title-xs text-text" data-testid="send-back-headline">
            {sent?.round ? `Correction ${sent.round.number} of ${sent.round.of}: CI failed` : sent ? "Sent back to be corrected" : offered ? "The pull request is open" : whyUnsent.replace(/\.$/, "")}
          </h2>
          {sent && (
            <p className="text-meta text-text-muted">
              {!sent.round && <>By {sent.by ? nameOf(sent.by) : "a deleted user"} · </>}
              {new Date(sent.at).toLocaleString()}
            </p>
          )}
          {sendBack?.pullRequest && namesPullRequest && <PullRequestName pullRequest={sendBack.pullRequest} />}
        </div>

        {sent ? (
          <>
            {sent.round && <FailedChecks failed={sent.round.failed} />}
            {sent.remarks && (
              <p className="whitespace-pre-wrap border-l-2 border-border pl-3 text-body text-text [overflow-wrap:anywhere]" data-testid="sent-back-remarks">
                {sent.remarks}
              </p>
            )}
            {sent.comments && <SentComments comments={sent.comments} />}
            {sent.machineNeedsUpdate ? (
              <p className="text-body text-warning" data-testid="send-back-needs-update">Update the worker on your machine to run it.</p>
            ) : (
              sent.handover?.willRun === false && <WillNotRun />
            )}
          </>
        ) : offered && writing ? (
          <form onSubmit={send} className="flex flex-col gap-4">
            <Textarea
              ref={box}
              label="What to Change"
              value={remarks}
              maxLength={MAX_ANSWER_CHARS}
              rows={4}
              autoFocus={!inRow}
              readOnly={busy}
              onChange={(event) => setRemarks(event.target.value)}
            />
            {sendBack?.canPick && (
              <>
                {list && <PickFrom list={list} picked={picked} changed={changed} disabled={busy || reading} onPick={pick} />}
                <div>
                  <Button type="button" variant="secondary" aria-disabled={busy || reading} className={WAITS} onClick={readComments}>
                    {reading ? "Reading…" : list ? "Refresh Comments" : "Pick Comments"}
                  </Button>
                </div>
              </>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" aria-disabled={busy || reading || held || nothingToSend} className={WAITS}>
                {busy ? "Sending…" : "Send Back"}
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  setWriting(false);
                  setRefused("");
                  setNotice("");
                  setFocus("opener");
                }}
              >
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          offered && (
            <div className={inRow && IN_LINE_WITH_APPROVE}>
              <Button
                ref={opener}
                type="button"
                variant="secondary"
                size={inRow ? "sm" : "md"}
                aria-label={inRow && `Send Back ${inRow}`}
                aria-disabled={held || undefined}
                className={HELD_LOOK}
                onClick={() => !held && setWriting(true)}
              >
                {inRow ? "Send Back" : "Send Back with Remarks"}
              </Button>
            </div>
          )
        )}

        <div role="status" className="empty:-mt-4" data-testid="send-back-status">
          {(offered ? refused || notice : sent && unsent) && <p className="text-body text-danger">{offered ? refused || notice : whyUnsent}</p>}
        </div>
        {unsent && (
          <div className="flex flex-col gap-1 rounded-control border border-border bg-bg-input px-3 py-2" data-testid="send-back-unsent">
            {draft && (
              <>
                <p className="text-meta text-text-muted">Your Remarks</p>
                <p className="whitespace-pre-wrap text-body text-text [overflow-wrap:anywhere]">{draft}</p>
              </>
            )}
            {drafted.length > 0 && (
              <>
                <p className="text-meta text-text-muted">Picked Comments</p>
                <p className="text-body text-text [overflow-wrap:anywhere]">{drafted.map(nameOfComment).join("; ")}</p>
              </>
            )}
          </div>
        )}
        {inRow && !offered && (
          <div>
            <Button type="button" variant="linkMuted" size="sm" aria-disabled={held || undefined} className={HELD_LOOK} onClick={() => !held && forget()}>
              Close
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}

function FailedChecks({ failed }: Pick<NonNullable<NonNullable<ApiSendBack["sent"]>["round"]>, "failed">) {
  return (
    <ul className="flex flex-col gap-1 border-l-2 border-border pl-3 text-body [overflow-wrap:anywhere]" data-testid="sent-back-checks">
      {failed.map(({ name, url }, index) => (
        <li key={index}>
          {url ? (
            <a href={url} target="_blank" rel="noopener noreferrer" className="focus-ring rounded-tag text-primary hover:underline">
              {name}
            </a>
          ) : (
            name
          )}
        </li>
      ))}
    </ul>
  );
}

function PullRequestName({ pullRequest: { url, number, title, branch } }: { pullRequest: NonNullable<ApiSendBack["pullRequest"]> }) {
  return (
    <div className="flex flex-col items-start gap-1">
      <a href={url} target="_blank" rel="noopener noreferrer" className="focus-ring rounded-tag text-body text-primary hover:underline [overflow-wrap:anywhere]">
        #{number}
        {title && ` ${title}`}
      </a>
      {branch && (
        <code className="text-meta text-text-muted [overflow-wrap:anywhere]" data-testid="send-back-branch">
          {branch}
        </code>
      )}
    </div>
  );
}
