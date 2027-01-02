"use client";

import { useEffect, useRef, useState, type MouseEvent } from "react";
import { useApi } from "@/hooks/use-api";
import { Button } from "@/components/ui/Button";
import { HELD_LOOK } from "@/hooks/use-seen";
import { mayBeApproved, pullRequestNumber } from "@/lib/review-row";
import type { ApiLinkedPR, ApiPullRequestApproval } from "@/types";

// A date and not "5m ago": a screen reader would be told of every minute that passes
const at = (time: string) => new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const goingInto = (branch: string | null | undefined) => (branch ? `, going into ${branch}` : "");
/** For an action that stands under Approve */
export const IN_LINE_WITH_APPROVE = "flex px-3 sm:justify-end";

/** All there is to say, for a screen reader and a pointer that rests on the line */
function inFull(pr: ApiLinkedPR, approval: ApiPullRequestApproval | undefined, settled: boolean): string {
  if (!approval) return settled ? "No approval" : `Not approved${pr.headSha ? goingInto(pr.baseBranch) : ": its latest commit is not known"}`;
  const by = approval.by?.fullName ?? "a deleted user";
  const when = `on ${at(approval.at)}`;
  if (!approval.outOfDate) return `Approved by ${by}${goingInto(approval.baseBranch)}, ${when}`;
  const was = `${by} approved it ${when}`;
  if (!pr.headSha) return `Approval not confirmed: ${was}, and its latest commit is not known`;
  if (pr.headSha !== approval.commit) return `Approval out of date: ${was}, and there are new commits since`;
  return `Approval out of date: ${was}${approval.baseBranch ? `, when it went into ${approval.baseBranch}` : ""}, and it goes into ${pr.baseBranch} now`;
}

function InShort({ pr, approval, settled, isNews }: { pr: ApiLinkedPR; approval: ApiPullRequestApproval | undefined; settled: boolean; isNews: boolean }) {
  if (!approval && settled) return <span className="font-semibold">No Approval</span>;
  if (!approval || isNews) {
    return (
      <>
        {isNews ? <span className="font-semibold text-warning">New Commits Since</span> : <span className="font-semibold">Not Approved</span>}
        {pr.baseBranch && <span className="text-text-muted"> · into {pr.baseBranch}</span>}
      </>
    );
  }
  if (!approval.outOfDate) {
    return (
      <>
        <span className="text-success">✓</span> <span className="font-semibold">Approved</span>
        <span className="text-text-muted"> by {approval.by?.fullName ?? "a deleted user"}</span>
      </>
    );
  }
  if (!pr.headSha) return <span className="font-semibold text-warning">Approval Not Confirmed</span>;
  return (
    <>
      <span className="font-semibold text-warning">Approval Out of Date</span>
      <span className="text-text-muted">: {pr.headSha === approval.commit ? `now goes into ${pr.baseBranch}` : "new commits since"}</span>
    </>
  );
}

/** What a press on one pull request acts on */
export const shownOf = (pr: ApiLinkedPR, approval: ApiPullRequestApproval | undefined): string =>
  [pr.url, pr.headSha, pr.baseBranch, pr.state, approval?.commit, approval?.at, approval?.outOfDate].join(" ");

type Doing = "approve" | "read" | "withdraw";

/** Under a pull request: who approved it on the board, and the button for somebody who may. */
export function PullRequestApproval({
  projectId,
  taskId,
  pr,
  approval,
  needed = false,
  mayApprove,
  seen,
  onSaved,
  onChanged,
}: {
  projectId: string;
  taskId: string;
  pr: ApiLinkedPR;
  approval?: ApiPullRequestApproval;
  /** `approvalNeeded` of its task */
  needed?: boolean;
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
  // What a press would approve without a word of it having changed: a button names no commit
  const [lookedAt, setLookedAt] = useState(pr.headSha);
  if (!lookedAt && pr.headSha) setLookedAt(pr.headSha);
  // A refusal has said of this one that it is new
  const [toldOf, setToldOf] = useState<string | null>(null);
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
  const settled = !mayBeApproved(pr, needed);
  if (settled && !approval && !usedHere) return null;

  const offersApprove = mayApprove && !settled && (!approval || approval.outOfDate);
  const { headSha } = pr;
  const isNews = offersApprove && !!headSha && !!lookedAt && headSha !== lookedAt && headSha !== toldOf && approval?.commit !== lookedAt;
  const offersWithdraw = mayApprove && !!approval;
  const full = `${isNews ? "New commits since. " : ""}${inFull(pr, approval, settled)}`;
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

  const number = pullRequestNumber(pr);
  const approve = (event: MouseEvent) =>
    send(event, "approve", async () => {
      try {
        const answer = await api.post(route, { url: pr.url, commit: headSha, baseBranch: pr.baseBranch ?? null });
        setLookedAt(headSha);
        return answer;
      } catch (err) {
        const { commit } = (err as { body?: { commit?: string } }).body ?? {};
        if (commit && commit !== headSha) setToldOf(commit);
        throw err;
      }
    });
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

  return (
    <div data-testid="pr-approval" className="flex flex-col gap-1.5 px-3 pb-2 text-meta">
      <div className="flex flex-col items-start gap-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <p ref={standing} tabIndex={-1} data-waits={offersApprove || undefined} className="min-w-0 break-words">
          <span aria-hidden title={full}>
            <InShort pr={pr} approval={approval} settled={settled} isNews={isNews} />
          </span>
          <span className="sr-only" aria-live="polite">
            {full}
          </span>
        </p>
        {(offersApprove || offersWithdraw) && (
          <div className="flex shrink-0 items-center gap-4">
            {offersWithdraw && (
              <Button
                {...button("withdraw")}
                variant="linkMuted"
                className={`min-h-11 sm:min-h-0 ${HELD_LOOK}`}
                aria-label={doing === "withdraw" ? `Withdrawing… the approval of pull request ${number}` : `Withdraw Approval of pull request ${number}`}
                onClick={withdraw}
              >
                {doing === "withdraw" ? "Withdrawing…" : "Withdraw Approval"}
              </Button>
            )}
            {offersApprove && headSha && (
              <Button
                {...button("approve")}
                variant="secondary"
                className={HELD_LOOK}
                aria-label={`${doing === "approve" ? "Approving…" : "Approve"} ${number}${pr.baseBranch ? ` into ${pr.baseBranch}` : ""}`}
                onClick={approve}
              >
                {doing === "approve" ? "Approving…" : `Approve ${number}`}
              </Button>
            )}
            {offersApprove && !headSha && (
              <Button
                {...button("read")}
                variant="secondary"
                className={HELD_LOOK}
                aria-label={`${doing === "read" ? "Reading…" : "Read Latest Commit of"} pull request ${number}`}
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
