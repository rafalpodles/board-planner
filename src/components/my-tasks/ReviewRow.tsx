"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type Ref } from "react";
import Link from "next/link";
import { useApi } from "@/hooks/use-api";
import { HELD_LOOK } from "@/hooks/use-seen";
import { DecisionPanel } from "@/components/tasks/DecisionPanel";
import { QuestionPanel } from "@/components/tasks/QuestionPanel";
import { LinkedPullRequests } from "@/components/tasks/detail/LinkedPullRequests";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { columnFor } from "@/lib/columns";
import { approvalsNow, underReview, type KnownApprovals } from "@/lib/review-row";
import { forHowLong } from "@/lib/time";
import { taskPath } from "@/lib/urls";
import type { ApiLinkedPR, ApiPullRequestApproval, ApiReviewBoard, ApiReviewRow, ApiTask, PlanVerdict } from "@/types";

const WAITS_FOR = { question: "Question", plan: "Plan", verdict: "Refused Change" };
const OPENS = { question: "Answer", plan: "Review Plan", verdict: "Review Change" };

const notRecorded = (refusal: unknown) =>
  (refusal as { status?: number }).status === 409 ? "Not recorded: it has changed or been answered." : "Not recorded. Try again.";

interface ReviewRowProps {
  row: ApiReviewRow;
  board: ApiReviewBoard;
  viewerId?: string;
  known: KnownApprovals;
  /** Something in the list has changed a moment ago, and with it what is under the hand */
  held: boolean;
  titleRef: Ref<HTMLAnchorElement>;
  /** What the row holds now: when that changes, the rows below move */
  onShown: (id: string, what: string) => void;
  onApprovals: (link: ApiLinkedPR, approvals: ApiPullRequestApproval[]) => void;
  onRead: (links: ApiLinkedPR[], approvals: ApiPullRequestApproval[]) => void;
  /** Answers whether nothing is left to approve, and the row has gone */
  onApproved: () => boolean;
  onAnswered: (verdict?: PlanVerdict) => void;
}

export function ReviewRow({ row, board, viewerId, known, held, titleRef, onShown, onApprovals, onRead, onApproved, onAnswered }: ReviewRowProps) {
  const api = useApi();
  const [task, setTask] = useState<ApiTask | null>(null);
  const [open, setOpen] = useState(false);
  const [reading, setReading] = useState(false);
  const [failed, setFailed] = useState("");
  const [approvedOne, setApprovedOne] = useState(false);
  const done = useRef(false);
  const item = useRef<HTMLLIElement>(null);
  const panel = useId();

  const route = `/api/projects/${row.project}/tasks/${row._id}`;
  const key = `${board.key}-${row.taskNumber}`;
  const column = columnFor({ columns: board.columns }, task?.status ?? row.status);
  const links = underReview(task?.linkedPRs ?? row.linkedPRs);
  const approvals = approvalsNow(known, row.project, links, row.approvals);
  const proof = task?.proof ?? row.proof;
  const asks = row.waitsFor === "question" && row.question?.kind === "plan" ? "plan" : row.waitsFor;
  const { question, decision } = task ?? {};
  const what = JSON.stringify([
    open, failed, links, approvals, proof, task?.status, task?.execution?.phase,
    question?.id, question?.state, decision?.commit, decision?.createdAt, decision?.state, decision?.error,
  ]);
  useLayoutEffect(() => onShown(row._id, what), [onShown, row._id, what]);

  useEffect(() => {
    if (!approvedOne) return;
    setApprovedOne(false);
    // The button went with the approval. Where the focus is anywhere else, the reader has put it there.
    if (document.activeElement === document.body) item.current?.querySelector<HTMLElement>("[data-waits]")?.focus({ preventScroll: true });
  }, [approvedOne]);

  function answered(verdict?: PlanVerdict) {
    done.current = true;
    onAnswered(verdict);
  }

  async function read() {
    if (done.current) return;
    const now = (await api.get(route)) as ApiTask;
    setTask(now);
    onRead(now.linkedPRs ?? [], now.approvals ?? []);
  }

  // The row says already what was refused: a reading that fails adds nothing to it
  const readAgain = () => read().catch(() => {});

  async function toggle() {
    setFailed("");
    if (open) return setOpen(false);
    setReading(true);
    try {
      await read();
      setOpen(true);
    } catch {
      setFailed("Not loaded. Try again.");
    } finally {
      setReading(false);
    }
  }

  async function moveBack(status: string) {
    setFailed("");
    try {
      await api.put(route, { status });
      await read();
    } catch {
      setFailed("Not moved. Open the task to move it.");
    }
  }

  return (
    <li
      ref={item}
      data-testid="review-row"
      data-waits-for={row.waitsFor}
      className="flex flex-col gap-2 rounded-control border border-border bg-bg-card p-3"
    >
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 sm:flex-nowrap">
        <span className="shrink-0 whitespace-nowrap font-mono text-key tabular-nums text-text-muted">{key}</span>
        {asks === "review" ? (
          <Badge color={column?.color}>{column?.label ?? row.status}</Badge>
        ) : (
          <Badge accent="var(--color-warning)">{WAITS_FOR[asks]}</Badge>
        )}
        <Link
          ref={titleRef}
          href={taskPath(board.key, row.taskNumber)}
          className="focus-ring order-last min-w-0 basis-full rounded-tag text-body-strong text-text [overflow-wrap:anywhere] hover:underline sm:order-none sm:flex-1 sm:basis-auto"
        >
          {row.title}
        </Link>
        {row.since && (
          <time dateTime={row.since} title={new Date(row.since).toLocaleString()} className="ml-auto shrink-0 text-meta text-text-muted">
            <span className="sr-only">Waiting for </span>
            {forHowLong(row.since)}
          </time>
        )}
      </div>

      {asks === "review" ? (
        // TODO(BP-1269): Send Back goes under the pull requests
        <LinkedPullRequests
          projectId={row.project}
          taskId={row._id}
          prs={links}
          approvals={approvals}
          proof={proof && { ...proof, pullRequests: proof.pullRequests.filter(({ state }) => state !== null), omitted: undefined }}
          approvalAsked={row.approvalAsked}
          mayApprove={row.may.approve}
          onApprovals={(url, now) => {
            links.filter((link) => link.url === url).forEach((link) => onApprovals(link, now));
            setApprovedOne(now.some((approval) => approval.url === url && !approval.outOfDate));
          }}
          onChanged={() => (onApproved() ? undefined : readAgain())}
          held={held}
        />
      ) : (
        <>
          {row.question && !open && (
            <p className="line-clamp-2 text-body text-text-muted [overflow-wrap:anywhere]">
              {row.question.text}
            </p>
          )}
          {open && task && (
            <div id={panel}>
              {row.waitsFor === "question" && task.question && (
                <QuestionPanel
                  projectId={row.project}
                  task={{ ...task, question: task.question }}
                  columns={board.columns}
                  viewerId={viewerId}
                  mayMove={row.may.edit && row.may.move}
                  onAnswered={async (reply) => answered(reply.question?.answer?.verdict)}
                  onReload={readAgain}
                  onMove={moveBack}
                  inRow
                  held={held}
                />
              )}
              {row.waitsFor === "verdict" && (
                <DecisionPanel
                  projectId={row.project}
                  taskId={row._id}
                  decision={task.decision}
                  canAnswer={row.may.edit}
                  onAnswered={readAgain}
                  inRow
                  held={held}
                  onSettled={(refusal) => (refusal ? setFailed(notRecorded(refusal)) : answered())}
                />
              )}
            </div>
          )}
          <div>
            <Button
              type="button"
              variant={open ? "linkMuted" : "secondary"}
              size="sm"
              aria-expanded={open}
              aria-controls={open ? panel : undefined}
              aria-label={`${open ? "Close" : OPENS[asks]} ${key}`}
              className={HELD_LOOK}
              aria-disabled={reading || held}
              onClick={reading || held ? undefined : toggle}
            >
              {reading ? "Loading…" : open ? "Close" : OPENS[asks]}
            </Button>
          </div>
        </>
      )}

      {failed && (
        <p role="alert" className="text-body text-danger">
          {failed}
        </p>
      )}
    </li>
  );
}
