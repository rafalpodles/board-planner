"use client";

import { useId, useRef, useState, type Ref } from "react";
import Link from "next/link";
import { useApi } from "@/hooks/use-api";
import { DecisionPanel } from "@/components/tasks/DecisionPanel";
import { QuestionPanel } from "@/components/tasks/QuestionPanel";
import { LinkedPullRequests } from "@/components/tasks/detail/LinkedPullRequests";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { columnFor } from "@/lib/columns";
import { isReviewed, underReview } from "@/lib/review-row";
import { forHowLong } from "@/lib/time";
import { taskPath } from "@/lib/urls";
import type { ApiPullRequestApproval, ApiReviewBoard, ApiReviewRow, ApiTask } from "@/types";

const WAITS_FOR = { question: "Question", verdict: "Refused Change" };
const OPENS = { question: "Answer", verdict: "Review Change" };

const notRecorded = (refusal: unknown) =>
  (refusal as { status?: number }).status === 409 ? "Not recorded: it has changed or been answered." : "Not recorded. Try again.";

interface ReviewRowProps {
  row: ApiReviewRow;
  board: ApiReviewBoard;
  viewerId?: string;
  /** What stands above it in the list */
  above: string;
  titleRef: Ref<HTMLAnchorElement>;
  /** It no longer waits for the reader, and this is what they did */
  onDone: (did: string) => void;
}

export function ReviewRow({ row, board, viewerId, above, titleRef, onDone }: ReviewRowProps) {
  const api = useApi();
  const [task, setTask] = useState<ApiTask | null>(null);
  const [approvals, setApprovals] = useState(row.approvals ?? []);
  const [open, setOpen] = useState(false);
  const [reading, setReading] = useState(false);
  const [failed, setFailed] = useState("");
  const latest = useRef(approvals);
  const done = useRef(false);
  const panel = useId();

  const route = `/api/projects/${row.project}/tasks/${row._id}`;
  const key = `${board.key}-${row.taskNumber}`;
  const column = columnFor({ columns: board.columns }, task?.status ?? row.status);
  const links = underReview(task?.linkedPRs ?? row.linkedPRs);
  const proof = task?.proof ?? row.proof;

  function keep(now: ApiPullRequestApproval[]) {
    latest.current = now;
    setApprovals(now);
  }

  function finish(did: string) {
    done.current = true;
    onDone(`${key} ${did}`);
  }

  async function read() {
    if (done.current) return;
    const now = (await api.get(route)) as ApiTask;
    setTask(now);
    keep(now.approvals ?? []);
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
      data-testid="review-row"
      data-waits-for={row.waitsFor}
      className="flex flex-col gap-2 rounded-control border border-border bg-bg-card p-3"
    >
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 sm:flex-nowrap">
        <span className="shrink-0 whitespace-nowrap font-mono text-key tabular-nums text-text-muted">{key}</span>
        {row.waitsFor === "review" ? (
          <Badge color={column?.color}>{column?.label ?? row.status}</Badge>
        ) : (
          <Badge accent="var(--color-warning)">{WAITS_FOR[row.waitsFor]}</Badge>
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

      {row.waitsFor === "review" ? (
        // TODO(BP-1269): Send Back goes under the pull requests
        <LinkedPullRequests
          projectId={row.project}
          taskId={row._id}
          prs={links}
          approvals={approvals}
          proof={proof && { ...proof, pullRequests: proof.pullRequests.filter(({ state }) => state !== null), omitted: undefined }}
          mayApprove={row.may.approve}
          onApprovals={(url, now) => keep([...latest.current.filter((approval) => approval.url !== url), ...now])}
          onChanged={() => (isReviewed(links, latest.current) ? finish("approved") : readAgain())}
          above={above}
        />
      ) : (
        <>
          {row.question && !open && <p className="line-clamp-2 text-body text-text-muted [overflow-wrap:anywhere]">{row.question.text}</p>}
          {open && task && (
            <div id={panel}>
              {row.waitsFor === "question" && task.question && (
                <QuestionPanel
                  projectId={row.project}
                  task={{ ...task, question: task.question }}
                  columns={board.columns}
                  viewerId={viewerId}
                  mayMove={row.may.edit && row.may.move}
                  onAnswered={async () => finish("answered")}
                  onReload={readAgain}
                  onMove={moveBack}
                  inRow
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
                  onSettled={(refusal) => (refusal ? setFailed(notRecorded(refusal)) : finish("answered"))}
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
              aria-label={`${open ? "Close" : OPENS[row.waitsFor]} ${key}`}
              aria-disabled={reading}
              onClick={reading ? undefined : toggle}
            >
              {reading ? "Loading…" : open ? "Close" : OPENS[row.waitsFor]}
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
