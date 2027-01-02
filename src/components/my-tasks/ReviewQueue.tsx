"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ReviewRow } from "@/components/my-tasks/ReviewRow";
import { EmptyState } from "@/components/settings/SettingsCard";
import { Button } from "@/components/ui/Button";
import type { ApiReviewQueue } from "@/types";

const SHOWN_AT_FIRST = 10;

/** What waits for the reader on any of their boards, oldest first. Nothing at all when nothing did. */
export function ReviewQueue({ queue, viewerId }: { queue: ApiReviewQueue; viewerId?: string }) {
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [showAll, setShowAll] = useState(false);
  const [said, setSaid] = useState("");
  const [focusOn, setFocusOn] = useState<string | null>(null);
  const titles = useRef(new Map<string, HTMLAnchorElement>());
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();

  useEffect(() => {
    if (focusOn === null) return;
    setFocusOn(null);
    (titles.current.get(focusOn) ?? heading.current)?.focus();
  }, [focusOn]);

  if (queue.rows.length === 0) return null;

  const rows = queue.rows.filter(({ _id }) => !gone.has(_id));
  const shown = showAll ? rows : rows.slice(0, SHOWN_AT_FIRST);

  function finish(id: string, did: string) {
    const at = rows.findIndex((row) => row._id === id);
    setGone((before) => new Set(before).add(id));
    setSaid(did);
    setFocusOn((rows[at + 1] ?? rows[at - 1])?._id ?? "");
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
          {shown.map((row, at) => (
            <ReviewRow
              key={row._id}
              row={row}
              board={queue.boards[row.project]}
              viewerId={viewerId}
              above={shown.slice(0, at).map(({ _id }) => _id).join(" ")}
              titleRef={(title) => {
                if (title) titles.current.set(row._id, title);
                else titles.current.delete(row._id);
              }}
              onDone={(did) => finish(row._id, did)}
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
