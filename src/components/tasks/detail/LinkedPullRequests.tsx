"use client";

import type { CSSProperties } from "react";
import { useSeen } from "@/hooks/use-seen";
import { PullRequestState } from "@/components/tasks/PullRequestBadge";
import { formatDay } from "@/lib/connection-health";
import { repositoryOfPullRequest } from "@/lib/repo-match";
import { approvalNeeded, pullRequestNumber } from "@/lib/review-row";
import type { ApiLinkedPR, ApiPullRequestApproval, ApiTaskProof } from "@/types";
import { PullRequestApproval, shownOf } from "./PullRequestApproval";
import { PullRequestProof } from "./PullRequestProof";

// A sync stores them in whatever order the host answered in, which would move a button from under a hand
const byAddress = (one: ApiLinkedPR, other: ApiLinkedPR) =>
  repositoryOfPullRequest(one.url).localeCompare(repositoryOfPullRequest(other.url)) || one.number - other.number;

const ROW = `focus-ring flex items-center gap-3 rounded-control border border-border bg-bg-input/40
  px-3 py-2.5 text-body transition-colors hover:bg-bg-hover`;

interface LinkedPullRequestsProps {
  projectId: string;
  taskId: string;
  prs: readonly ApiLinkedPR[];
  approvals?: readonly ApiPullRequestApproval[];
  proof?: Omit<ApiTaskProof, "lastRunWithoutPullRequest">;
  /** `approvalAsked` of the task */
  approvalAsked?: readonly string[];
  mayApprove: boolean;
  /** What one pull request's approvals are now */
  onApprovals: (url: string, approvals: ApiPullRequestApproval[]) => void;
  onChanged: () => void | Promise<void>;
  /** The list it is in has changed a moment ago, so a button may have moved under the hand */
  held?: boolean;
}

/** A task's pull requests, each with what is proven about it and who approved it */
export function LinkedPullRequests({ projectId, taskId, prs, approvals, proof: taskProof, approvalAsked, mayApprove, onApprovals, onChanged, held = false }: LinkedPullRequestsProps) {
  const ordered = [...prs].sort(byAddress);
  const approvalOf = (pr: ApiLinkedPR) => approvals?.find(({ url }) => url === pr.url);
  const { pullRequests: proofs = [], expectsReports = false, omitted = 0, githubRejectedAt } = taskProof ?? {};
  const needed = approvalNeeded(approvalAsked, approvals);
  const proofOf = (pr: ApiLinkedPR) => proofs.find(({ url }) => url === pr.url);
  // The proof stands above the button, so a new report moves it as well
  const seen = useSeen(ordered.map((pr) => `${shownOf(pr, approvalOf(pr))} ${needed} ${JSON.stringify(proofOf(pr))}`).join("\n"));
  const unread = proofs.filter((proof) => proof.state === null);
  if (ordered.length === 0 && unread.length === 0) return null;
  const mayHaveMoved = unread.length > 0 || ordered.some((pr) => pr.state === "open" && pr.provider !== "gitlab");
  const stoppedAt = githubRejectedAt && mayHaveMoved ? formatDay(new Date(githubRejectedAt)) : null;

  return (
    <div className="flex flex-col gap-1.5">
      {ordered.map((pr) => {
        const proof = proofOf(pr);
        return (
          <div key={`${pr.provider ?? "github"}-${pr.url}`} className="flex flex-col gap-1.5">
            <a href={pr.url} target="_blank" rel="noopener noreferrer" className={ROW}>
              <span className="min-w-0 flex-1 truncate">
                {pullRequestNumber(pr)} {pr.title}
              </span>
              {pr.provider === "gitlab" && (
                <span
                  className="chip chip-custom shrink-0 rounded-tag px-2 py-0.5 text-caption font-medium"
                  style={{ "--chip": "#fc6d26" } as CSSProperties}
                >
                  GitLab
                </span>
              )}
              {/* The badge is a link of its own, which inside this one would be markup no browser
                  agrees on. It is the same look rendered as plain text, and the row is the link. */}
              <PullRequestState pr={pr} says="status" className="shrink-0" />
            </a>
            {proof && <PullRequestProof proof={proof} provider={pr.provider} expectsReports={expectsReports} />}
            <PullRequestApproval
              projectId={projectId}
              taskId={taskId}
              pr={pr}
              approval={approvalOf(pr)}
              seen={seen && !held}
              needed={needed}
              mayApprove={mayApprove}
              onSaved={(approvals) => onApprovals(pr.url, approvals)}
              onChanged={onChanged}
            />
          </div>
        );
      })}
      {unread.map((proof) => (
        <div key={proof.url} className="flex flex-col gap-1.5">
          <a href={proof.url} target="_blank" rel="noopener noreferrer" className={ROW}>
            <span className="min-w-0 flex-1 truncate">{proof.url.replace(/^https?:\/\/[^/]+\//, "")}</span>
          </a>
          <PullRequestProof proof={proof} expectsReports={expectsReports} />
        </div>
      ))}
      {omitted > 0 && <p className="px-3 text-meta text-text-muted">{omitted} more pull requests</p>}
      {stoppedAt && (
        <p className="break-words px-3 text-meta text-warning">
          GitHub not read since {stoppedAt}. Newer commits may be missing.
        </p>
      )}
    </div>
  );
}
