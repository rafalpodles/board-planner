"use client";

import { useEffect, useRef, useState, type MouseEvent } from "react";
import { useApi } from "@/hooks/use-api";
import { Button } from "@/components/ui/Button";
import type { ApiLinkedPR, ApiPullRequestApproval } from "@/types";

const short = (commit: string) => commit.slice(0, 7);

// A date and not "5m ago": a screen reader would be told of every minute that passes
const at = (time: string) => new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const goingInto = (branch: string | null | undefined) => (branch ? `, going into ${branch}` : "");

/** All there is to say, for a screen reader and a pointer that rests on the line */
function inFull(pr: ApiLinkedPR, approval: ApiPullRequestApproval | undefined): string {
  const latest = pr.headSha ? `its latest commit is ${short(pr.headSha)}${goingInto(pr.baseBranch)}` : "its latest commit is not known";
  if (!approval) return `Not approved: ${latest}`;
  const by = approval.by?.fullName ?? "a deleted user";
  const when = `on ${at(approval.at)}`;
  if (!approval.outOfDate) return `Approved by ${by} at ${short(approval.commit)}${goingInto(approval.baseBranch)}, ${when}`;
  const was = `${by} approved ${short(approval.commit)} ${when}`;
  if (!pr.headSha) return `Approval not confirmed: ${was}, and ${latest}`;
  if (pr.headSha !== approval.commit) return `Approval out of date: ${was}, and ${latest}`;
  return `Approval out of date: ${was}${approval.baseBranch ? `, when it went into ${approval.baseBranch}` : ""}, and it goes into ${pr.baseBranch} now`;
}

function InShort({ pr, approval }: { pr: ApiLinkedPR; approval: ApiPullRequestApproval | undefined }) {
  if (!approval) {
    return (
      <>
        <span className="font-semibold">Not approved</span>
        {pr.baseBranch && <span className="text-text-muted"> · into {pr.baseBranch}</span>}
      </>
    );
  }
  if (!approval.outOfDate) {
    return (
      <>
        <span className="text-success">✓</span> <span className="font-semibold">Approved</span>
        <span className="text-text-muted">
          {" "}
          by {approval.by?.fullName ?? "a deleted user"} at <span className="font-mono">{short(approval.commit)}</span>
        </span>
      </>
    );
  }
  if (!pr.headSha) return <span className="font-semibold text-warning">Approval not confirmed</span>;
  return (
    <>
      <span className="font-semibold text-warning">Approval out of date</span>
      <span className="text-text-muted">: {pr.headSha === approval.commit ? `now goes into ${pr.baseBranch}` : "new commits since"}</span>
    </>
  );
}

/** How long the list has to have been on the screen as it is: a press sooner was aimed at what was there before */
export const SEEN_AFTER_MS = 500;

/** Whether what is shown has been there long enough. Of the whole list, since a change in one row moves the others. */
export function useSeen(shown: string): boolean {
  const [seen, setSeen] = useState(shown);
  useEffect(() => {
    if (seen === shown) return;
    const timer = setTimeout(() => setSeen(shown), SEEN_AFTER_MS);
    return () => clearTimeout(timer);
  }, [seen, shown]);
  return seen === shown;
}

/** What a press on one pull request acts on */
export const shownOf = (pr: ApiLinkedPR, approval: ApiPullRequestApproval | undefined): string =>
  [pr.url, pr.headSha, pr.baseBranch, pr.state, approval?.commit, approval?.at, approval?.outOfDate].join(" ");

type Doing = "approve" | "read" | "withdraw";

/** Under a pull request: who approved it on the board and at which commit, and the button for somebody who may. */
export function PullRequestApproval({
  projectId,
  taskId,
  pr,
  approval,
  mayApprove,
  seen,
  onSaved,
  onChanged,
}: {
  projectId: string;
  taskId: string;
  pr: ApiLinkedPR;
  approval?: ApiPullRequestApproval;
  mayApprove: boolean;
  /** `useSeen` of the list this is in */
  seen: boolean;
  /** The approvals of this pull request as the answer gives them: a reading that fails must not look like nothing was saved */
  onSaved: (approvals: ApiPullRequestApproval[]) => void;
  /** Reads the task again; the buttons stay busy until it has */
  onChanged: () => void | Promise<void>;
}) {
  const api = useApi();
  const [doing, setDoing] = useState<Doing | null>(null);
  const [usedHere, setUsedHere] = useState(false);
  // `about` is what the screen showed once the refusal had read the task again; null until then
  const [refusal, setRefusal] = useState<{ text: string; about: string | null } | null>(null);
  const standing = useRef<HTMLParagraphElement>(null);
  const hadFocus = useRef(false);
  const shown = shownOf(pr, approval);
  useEffect(() => {
    if (doing || !refusal || refusal.about === shown) return;
    setRefusal(refusal.about === null ? { ...refusal, about: shown } : null);
  }, [doing, refusal, shown]);
  useEffect(() => {
    if (doing || !hadFocus.current) return;
    hadFocus.current = false;
    // The button that was pressed may have gone with what it did
    if (document.activeElement === document.body) standing.current?.focus({ preventScroll: true });
  }, [doing]);
  if (pr.state === "closed" && !approval && !usedHere) return null;

  const offersApprove = mayApprove && pr.state !== "closed" && (!approval || approval.outOfDate);
  const offersWithdraw = mayApprove && !!approval;
  const waits = doing !== null || !seen;
  const route = `/api/projects/${projectId}/tasks/${taskId}/approval`;

  async function send({ currentTarget }: MouseEvent, what: Doing, request: () => Promise<{ approvals: ApiPullRequestApproval[] }>) {
    if (waits) return;
    hadFocus.current = document.activeElement === currentTarget;
    setUsedHere(true);
    setDoing(what);
    setRefusal(null);
    try {
      const reread = await request().then(
        ({ approvals }) => {
          onSaved(approvals);
          return true;
        },
        (err: unknown) => {
          setRefusal({ text: err instanceof Error ? err.message : "That was not saved. Try again.", about: null });
          const { status } = err as { status?: number };
          return status === 409 || status === 404;
        }
      );
      if (reread) await onChanged();
    } finally {
      setDoing(null);
    }
  }

  const { headSha } = pr;
  const approve = (event: MouseEvent) =>
    send(event, "approve", () => api.post(route, { url: pr.url, commit: headSha, baseBranch: pr.baseBranch ?? null }));
  const readCommit = (event: MouseEvent) => send(event, "read", () => api.post(route, { url: pr.url, commit: null }));
  const withdraw = (event: MouseEvent) =>
    send(event, "withdraw", () => api.del(route, { url: pr.url, commit: approval?.commit, at: approval?.at }));

  // Not `disabled`, which would drop the focus to the top of the page for as long as the button works
  const button = (what: Doing) => ({
    type: "button" as const,
    size: "sm" as const,
    "aria-disabled": waits,
    "aria-busy": doing === what,
  });
  const dimmed = "aria-disabled:cursor-not-allowed aria-disabled:opacity-50";

  return (
    <div data-testid="pr-approval" className="flex flex-col gap-1.5 px-3 pb-2 text-xs">
      <div className="flex flex-col items-start gap-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <p ref={standing} tabIndex={-1} className="min-w-0 break-words">
          <span aria-hidden title={inFull(pr, approval)}>
            <InShort pr={pr} approval={approval} />
          </span>
          <span className="sr-only" aria-live="polite">
            {inFull(pr, approval)}
          </span>
        </p>
        {(offersApprove || offersWithdraw) && (
          <div className="flex shrink-0 items-center gap-4">
            {offersWithdraw && (
              <Button
                {...button("withdraw")}
                variant="linkMuted"
                className={`min-h-11 sm:min-h-0 ${dimmed}`}
                aria-label={doing === "withdraw" ? `Withdrawing… the approval of pull request #${pr.number}` : `Withdraw Approval of pull request #${pr.number}`}
                onClick={withdraw}
              >
                {doing === "withdraw" ? "Withdrawing…" : "Withdraw Approval"}
              </Button>
            )}
            {offersApprove && headSha && (
              <Button
                {...button("approve")}
                variant="secondary"
                className={dimmed}
                aria-label={`${doing === "approve" ? "Approving…" : "Approve"} ${short(headSha)} of pull request #${pr.number}${pr.baseBranch ? ` into ${pr.baseBranch}` : ""}`}
                onClick={approve}
              >
                {doing === "approve" ? (
                  "Approving…"
                ) : (
                  <>
                    Approve&nbsp;<span className="font-mono">{short(headSha)}</span>
                  </>
                )}
              </Button>
            )}
            {offersApprove && !headSha && (
              <Button
                {...button("read")}
                variant="secondary"
                className={dimmed}
                aria-label={`${doing === "read" ? "Reading…" : "Read Latest Commit of"} pull request #${pr.number}`}
                onClick={readCommit}
              >
                {doing === "read" ? "Reading…" : "Read Latest Commit"}
              </Button>
            )}
          </div>
        )}
      </div>
      {refusal && (
        <p role="alert" className="break-words text-danger">
          {refusal.text}
        </p>
      )}
    </div>
  );
}
