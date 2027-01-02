"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ReviewRow } from "@/components/my-tasks/ReviewRow";
import { EmptyState } from "@/components/settings/SettingsCard";
import { Button } from "@/components/ui/Button";
import { useSeen } from "@/hooks/use-seen";
import { approvalsNow, asItStands, isReviewed, underReview, type KnownApprovals } from "@/lib/review-row";
import type { ApiLinkedPR, ApiPullRequestApproval, ApiReviewQueue, ApiReviewRow } from "@/types";

const SHOWN_AT_FIRST = 10;

/** What waits for the reader on any of their boards, oldest first. Nothing at all when nothing did. */
export function ReviewQueue({ queue, viewerId }: { queue: ApiReviewQueue; viewerId?: string }) {
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [known, setKnown] = useState<KnownApprovals>(new Map());
  const [contents, setContents] = useState<Record<string, string>>({});
  const [showAll, setShowAll] = useState(false);
  const [said, setSaid] = useState("");
  const [focusOn, setFocusOn] = useState<string | null>(null);
  // Beside the state, for an answer that arrives after another has changed it
  const latest = useRef({ gone, known, links: new Map<string, ApiLinkedPR[]>(), writing: new Set<string>() });
  const titles = useRef(new Map<string, HTMLAnchorElement>());
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();

  const rows = queue.rows.filter(({ _id }) => !gone.has(_id));
  const shown = showAll ? rows : rows.slice(0, SHOWN_AT_FIRST);
  // One for every button in the list, whatever it does: a row that comes, leaves or opens moves the others.
  // Rows say what they hold once they are there, so the list waits as it appears too.
  const held = !useSeen(shown.map(({ _id }) => `${_id} ${contents[_id]}`).join("\n"));
  const onShown = useCallback((id: string, what: string) => setContents((before) => ({ ...before, [id]: what })), []);

  useEffect(() => {
    if (focusOn === null) return;
    setFocusOn(null);
    // What was pressed went with its row and left the focus nowhere. Anywhere else, the reader has put it there.
    if (document.activeElement && document.activeElement !== document.body) return;
    (titles.current.get(focusOn) ?? heading.current)?.focus();
  }, [focusOn]);

  if (queue.rows.length === 0) return null;

  const keyOf = (row: ApiReviewRow) => `${queue.boards[row.project].key}-${row.taskNumber}`;

  /** `pressed` is where the reader was: as long as it stays, so do they */
  function finish(pressed: ApiReviewRow, done: ApiReviewRow[], nowSaid: string) {
    const now = new Set([...latest.current.gone, ...done.map(({ _id }) => _id)]);
    latest.current.gone = now;
    setGone(now);
    setSaid(nowSaid);
    if (!done.includes(pressed)) return;
    const at = queue.rows.indexOf(pressed);
    const next = [...queue.rows.slice(at + 1), ...queue.rows.slice(0, at).reverse()].find(({ _id }) => !now.has(_id));
    setFocusOn(next?._id ?? "");
  }

  function learn(project: string, links: ApiLinkedPR[], approvals: ApiPullRequestApproval[]) {
    const now = new Map(latest.current.known);
    for (const link of links) now.set(asItStands(project, link), approvals.filter(({ url }) => url === link.url));
    latest.current.known = now;
    setKnown(now);
  }

  function approvalsOf(row: ApiReviewRow) {
    const links = latest.current.links.get(row._id) ?? row.linkedPRs ?? [];
    return { links, approvals: approvalsNow(latest.current.known, row.project, underReview(links), row.approvals) };
  }

  function approvedBy(row: ApiReviewRow): string {
    const people = new Map(approvalsOf(row).approvals.filter(({ outOfDate }) => !outOfDate).map(({ by }) => [by?._id, by?.fullName ?? "a deleted user"]));
    if (viewerId && people.has(viewerId)) people.set(viewerId, "you");
    return people.size === 1 && viewerId && people.has(viewerId) ? "approved" : `approved by ${[...people.values()].join(" and ")}`;
  }

  function approvedAll(done: ApiReviewRow[]): string {
    const ways = [...new Set(done.map(approvedBy))];
    return ways.map((way) => `${done.filter((row) => approvedBy(row) === way).map(keyOf).join(", ")} ${way}`).join("; ");
  }

  /** Whether the row went: with it go the others that had only the same pull request to wait for */
  function leaveWhenReviewed(row: ApiReviewRow, say = approvedAll): boolean {
    const reviewed = [row, ...queue.rows.filter((other) => other !== row)].filter((each) => {
      if (each.waitsFor !== "review" || latest.current.gone.has(each._id) || latest.current.writing.has(each._id)) return false;
      const { links, approvals } = approvalsOf(each);
      return isReviewed(links, approvals, each.approvalAsked);
    });
    if (reviewed.length > 0) finish(row, reviewed, say(reviewed));
    return reviewed[0] === row;
  }

  const leaveWhenNothingIsLeft = (row: ApiReviewRow) => leaveWhenReviewed(row, (done) => `Nothing left to approve: ${done.map(keyOf).join(", ")}.`);

  function write(row: ApiReviewRow, writing: boolean) {
    if (writing) return void latest.current.writing.add(row._id);
    if (latest.current.writing.delete(row._id)) leaveWhenNothingIsLeft(row);
  }

  return (
    <section aria-labelledby={headingId} data-testid="review-queue">
      <h2 id={headingId} ref={heading} tabIndex={-1} className="focus-ring mb-2 w-fit rounded-tag text-title-xs text-text">
        Waiting for Me <span className="font-normal text-text-muted">{rows.length + queue.omitted}</span>
      </h2>
      <p role="status" className="sr-only">
        {said}
      </p>
      {rows.length === 0 ? (
        <EmptyState>Nothing waits for you.</EmptyState>
      ) : (
        <ol className="flex flex-col gap-2">
          {shown.map((row) => (
            <ReviewRow
              key={row._id}
              row={row}
              board={queue.boards[row.project]}
              viewerId={viewerId}
              known={known}
              held={held}
              titleRef={(title) => {
                if (title) titles.current.set(row._id, title);
                else titles.current.delete(row._id);
              }}
              onShown={onShown}
              onApprovals={(link, approvals) => learn(row.project, [link], approvals)}
              onRead={(links, approvals) => {
                latest.current.links.set(row._id, links);
                learn(row.project, links, approvals);
                leaveWhenNothingIsLeft(row);
              }}
              onApproved={() => leaveWhenReviewed(row)}
              onAnswered={(verdict) => finish(row, [row], `${keyOf(row)} ${verdict ? `plan ${verdict}` : "answered"}`)}
              onSentBack={() => finish(row, [row], `${keyOf(row)} sent back`)}
              onWriting={(writing) => write(row, writing)}
            />
          ))}
        </ol>
      )}
      {rows.length > shown.length && (
        <Button type="button" variant="linkMuted" className="mt-3" onClick={() => setShowAll(true)}>
          Show All {rows.length}
        </Button>
      )}
      {queue.omitted > 0 && rows.length === shown.length && <p className="mt-3 text-meta text-text-muted">{queue.omitted} newer not shown</p>}
    </section>
  );
}
