"use client";

import { useState, type CSSProperties } from "react";
import { useApi } from "@/hooks/use-api";
import { useToast } from "@/components/ui/Toast";
import { Button } from "@/components/ui/Button";
import { ApiLinkedPR, ApiProjectCategory, ApiPullRequestApproval, ApiTask, ApiUserSummary } from "@/types";
import { TaskLinks } from "@/components/tasks/TaskLinks";
import { PullRequestState } from "@/components/tasks/PullRequestBadge";
import { SectionLabel } from "./atoms";
import { PullRequestApproval, shownOf, useSeen } from "./PullRequestApproval";
import { repositoryOfPullRequest } from "@/lib/repo-match";
import { PullRequestProof } from "./PullRequestProof";
import { formatDay } from "@/lib/connection-health";

// A sync stores them in whatever order the host answered in, which would move a button from under a hand
const byAddress = (one: ApiLinkedPR, other: ApiLinkedPR) =>
  repositoryOfPullRequest(one.url).localeCompare(repositoryOfPullRequest(other.url)) || one.number - other.number;

interface LinkedWorkProps {
  projectId: string;
  projectKey: string;
  task: ApiTask;
  columns: { id: string; label: string; color: string }[];
  categories: ApiProjectCategory[];
  onChanged: () => void | Promise<void>;
  /** What one pull request's approvals are now */
  onApprovals: (url: string, approvals: ApiPullRequestApproval[]) => void;
  onAddChild: () => void;
  readOnly?: boolean;
  canCreate?: boolean;
  canSync?: boolean;
  mayApprove?: boolean;
  mayEditTask?: (other: { createdBy?: unknown; assignee?: unknown; status: string }) => boolean;
  mayMoveTask?: (other: { createdBy?: unknown; assignee?: unknown; status: string }) => boolean;
  users?: ApiUserSummary[];
  mayOverride?: boolean;
}

const ROW = `focus-ring flex items-center gap-3 rounded-lg border border-border bg-bg-input/40
  px-3 py-2.5 text-sm transition-colors hover:bg-bg-hover`;

export function LinkedWork({
  projectId,
  projectKey,
  task,
  columns,
  categories,
  onChanged,
  onApprovals,
  onAddChild,
  readOnly = false,
  canCreate = true,
  canSync = true,
  mayApprove = false,
  mayEditTask,
  mayMoveTask,
  users,
  mayOverride,
}: LinkedWorkProps) {
  const api = useApi();
  const { toast } = useToast();
  const [refreshing, setRefreshing] = useState(false);
  const prs = [...(task.linkedPRs || [])].sort(byAddress);
  const approvalOf = (pr: ApiLinkedPR) => task.approvals?.find(({ url }) => url === pr.url);
  const { pullRequests: proofs = [], expectsReports = false, omitted = 0, githubRejectedAt } = task.proof ?? {};
  const proofOf = (pr: ApiLinkedPR) => proofs.find(({ url }) => url === pr.url);
  // The proof stands above the button, so a new report moves it as well
  const seen = useSeen(prs.map((pr) => `${shownOf(pr, approvalOf(pr))} ${JSON.stringify(proofOf(pr))}`).join("\n"));
  const unread = proofs.filter((proof) => proof.state === null);
  const mayHaveMoved = unread.length > 0 || prs.some((pr) => pr.state === "open" && pr.provider !== "gitlab");
  const stoppedAt = githubRejectedAt && mayHaveMoved ? formatDay(new Date(githubRejectedAt)) : null;
  // GitLab has its own sync, in project settings. Without this the button appears on a GitLab-only
  // task and the GitHub endpoint answers "…is not a GitHub repository" every time — a correct
  // sentence under a wrong label.
  const refreshable = prs.some((pr) => (pr.provider ?? "github") === "github");

  /**
   * Asks GitHub again. One request answers for every open branch, so the links this brings back
   * are the project's — but `taskNumber` keeps the merged-to-ready_to_test move to this task, the
   * one the person is looking at. A button called "Refresh PR status" must not move somebody
   * else's task, least of all under the clicking user's name.
   */
  async function refresh() {
    setRefreshing(true);
    try {
      const result: { tasksWritten?: number; autoTransitioned?: number } = await api.post(
        `/api/projects/${projectId}/github/sync`,
        { taskNumber: task.taskNumber },
        { relayed: true }
      );
      onChanged();
      // Said rather than left to be inferred, and saying which of the three it was: a refresh that
      // found nothing otherwise looks exactly like a button that did nothing. `tasksWritten` is the
      // sync's own count of what it actually rewrote, so zero really does mean nothing has changed
      // anywhere since the last look — not merely nothing on this task.
      toast(
        result?.autoTransitioned
          ? "Pull requests refreshed; this task moved to Ready to Test"
          : result?.tasksWritten
            ? "Pull requests refreshed"
            : "Pull requests refreshed; nothing has changed since the last check",
        "success"
      );
    } catch (err) {
      // The message the route gave, which says which of the several refusals it was — an
      // unconfigured token and an unreachable GitHub send somebody to different places
      toast(err instanceof Error ? err.message : "Could not refresh the pull requests", "error");
    } finally {
      setRefreshing(false);
    }
  }

  const linked =
    (task.blockedBy?.length ?? 0) +
    (task.blocking?.length ?? 0) +
    (task.relations?.length ?? 0) +
    (task.relatedFrom?.length ?? 0);
  if (readOnly && prs.length === 0 && unread.length === 0 && linked === 0) return null;

  return (
    <section className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-3 max-sm:mb-1.5">
        <SectionLabel>Linked Work</SectionLabel>
        {refreshable && canSync && (
          <Button
            type="button"
            variant="linkMuted"
            size="sm"
            onClick={refresh}
            disabled={refreshing}
            aria-busy={refreshing}
          >
            {refreshing ? "Refreshing…" : "Refresh PR Status"}
          </Button>
        )}
      </div>

      {(prs.length > 0 || unread.length > 0) && (
        <div className="flex flex-col gap-1.5">
          {prs.map((pr) => {
            const proof = proofOf(pr);
            return (
              <div key={`${pr.provider ?? "github"}-${pr.url}`} className="flex flex-col gap-1.5">
                <a href={pr.url} target="_blank" rel="noopener noreferrer" className={ROW}>
                  <span className="min-w-0 flex-1 truncate">
                    #{pr.number} {pr.title}
                  </span>
                  {pr.provider === "gitlab" && (
                    <span
                      className="chip chip-custom shrink-0 rounded px-2 py-0.5 text-caption font-medium"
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
                  taskId={task._id}
                  pr={pr}
                  approval={approvalOf(pr)}
                  seen={seen}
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
          {omitted > 0 && <p className="px-3 text-xs text-text-muted">{omitted} more pull requests</p>}
          {stoppedAt && (
            <p className="break-words px-3 text-xs text-warning">
              GitHub not read since {stoppedAt}. Newer commits may be missing.
            </p>
          )}
        </div>
      )}

      <TaskLinks
        projectId={projectId}
        projectKey={projectKey}
        task={task}
        columns={columns}
        categories={categories}
        onChanged={onChanged}
        readOnly={readOnly}
        mayEditTask={mayEditTask}
        mayMoveTask={mayMoveTask}
        users={users}
        mayOverride={mayOverride}
        actions={
          canCreate && (
          <Button type="button" variant="linkMuted" onClick={onAddChild} className="min-h-11 sm:min-h-0">
            + Add Subtask
          </Button>
          )
        }
      />
    </section>
  );
}
