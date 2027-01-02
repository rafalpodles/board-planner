"use client";

import { isErasedLabel } from "@/lib/erased-label";
import { readApprovedAs } from "@/lib/approval";
import { useEffect, useMemo, useRef, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { Button } from "@/components/ui/Button";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { ApiActivityLog, DELETED_AGENT, LinkDirection, STATUS_LABELS, TaskStatus } from "@/types";
import { timeAgo } from "@/lib/time";
import { describeLinkChange } from "@/lib/link-phrasing";
import { PM_USERNAME, withAiMark } from "@/lib/pm/username";
import { nameOf, peopleByUsername, type MentionablePerson } from "@/lib/mention-names";
import { ActivitySourceTag } from "@/components/ui/SourceTag";

interface ActivityTimelineProps {
  projectId: string;
  taskId: string;
  hideHeading?: boolean;
  onCountChange?: (count: number | null) => void;
  // Bumped by the parent when something outside this component wrote an activity entry
  refreshKey?: number;
  visible?: boolean;
  // The board's people, so an assignee change names them; without it the usernames stand
  people?: readonly MentionablePerson[];
}

function actionIcon(action: string) {
  switch (action) {
    case "created":
      return "+";
    case "status_changed":
      return "↔";
    case "updated":
      return "✎";
    case "comment_added":
      return "#";
    case "comment_edited":
      return "✎";
    case "comment_deleted":
      return "×";
    // From the set the rest of this table already proves renders at 12px: the branch and
    // erase-left glyphs both came out as tofu next to it.
    case "pr_linked":
      return "↗";
    case "pr_unlinked":
      return "×";
    // The same glyph as pr_linked, and for the same reason: a link appeared. `⚯` rendered, but its
    // bridge disappears into the antialiasing at 12px and it reads as two loose rings.
    case "link_added":
      return "↗";
    case "link_removed":
      return "×";
    case "archived":
      return "▣";
    case "unarchived":
      return "↺";
    case "handover_accepted":
    case "question_answered":
    case "plan_approved":
      return "✓";
    case "plan_rejected":
      return "×";
    case "hold_taken":
    case "hold_taken_over":
    case "hold_resumed":
      return "▶";
    case "hold_released":
    case "hold_taken_back":
    case "sent_back":
      return "↺";
    case "rule_refused":
      return "⊘";
    case "rule_overridden":
      return "!";
    case "approval_given":
      return "✓";
    case "approval_withdrawn":
    case "stop_asked":
      return "×";
    case "criterion_added":
      return "+";
    case "criterion_removed":
      return "×";
    case "criterion_edited":
      return "✎";
    case "criterion_checked":
      return "✓";
    case "criterion_unchecked":
      return "○";
    default:
      return "•";
  }
}

function actionColor(action: string) {
  switch (action) {
    case "created":
      return "text-success";
    case "status_changed":
      return "text-primary";
    case "comment_deleted":
    case "pr_unlinked":
    case "link_removed":
    case "criterion_removed":
    case "rule_refused":
      return "text-danger";
    case "criterion_checked":
    case "approval_given":
      return "text-success";
    default:
      return "text-text-muted";
  }
}

function formatFieldLabel(field: string): string {
  switch (field) {
    case "checklist":
      return "checklist";
    default:
      return field;
  }
}

function formatValue(field: string, value: string): string {
  if (field === "status" && value in STATUS_LABELS) {
    return STATUS_LABELS[value as TaskStatus];
  }
  if (!value) return "(empty)";
  if (value.length > 60) return value.slice(0, 60) + "…";
  return value;
}

function agentLabel(name: string): string {
  if (!name) return "no agent";
  return name === DELETED_AGENT ? name : `“${formatValue("agent", name)}”`;
}

const PULL_REQUEST_ADDRESS = /^https?:\/\/[^/]+\/(.+?)(?:\/pull|(?:\/-)?\/(merge_requests))\/(\d+)\/?$/;

// A long one is shortened from the front. `formatValue` cuts the tail, which on a pull request
// url is the repository and the number — the only part worth reading.
function linkLabel(url: string): string {
  if (!url) return "a pull request";
  const [, repository, onGitlab, number] = PULL_REQUEST_ADDRESS.exec(url) ?? [];
  const label = number ? `${repository}${onGitlab ? "!" : "#"}${number}` : url.replace(/^https?:\/\//, "");
  return label.length > 60 ? `…${label.slice(-59)}` : label;
}

function approvedLabel(value: string): string {
  const { baseBranch } = readApprovedAs(value);
  return baseBranch ? `, going into ${formatValue("baseBranch", baseBranch)}` : "";
}

/** What `linkLabel` left out, for the row's title */
function linkedAddress({ action, oldValue, newValue }: ApiActivityLog): string | undefined {
  if (action === "pr_unlinked") return oldValue;
  return ["pr_linked", "approval_given", "approval_withdrawn"].includes(action) ? newValue : undefined;
}

// The only two actions ever written without an actor, which is what lets an absent one be read as
// the scheduled sync rather than as a deleted account (BP-628)
const SYNC_ACTIONS = new Set(["pr_linked", "pr_unlinked"]);

function actorName(log: ApiActivityLog): string {
  if (log.user && typeof log.user === "object") return withAiMark(log.user.fullName, log.user.username);
  if (!log.user && SYNC_ACTIONS.has(log.action)) return "The repository sync";
  // A deleted user also arrives as null, and null is an object to `typeof` — which is why the
  // check above leads with the value itself. For every other action that is what an absence means.
  return "Deleted user";
}

// What a deleted account was rewritten to in history, which is an identifier and not a name
function assigneeLabel(value: string, people: ReadonlyMap<string, MentionablePerson>): string {
  if (!value) return "unassigned";
  if (isErasedLabel(value)) return "a deleted user";
  const person = people.get(value.toLowerCase());
  return person ? nameOf(person) : value;
}

function describeAction(log: ApiActivityLog, people: ReadonlyMap<string, MentionablePerson>): string {
  const userName = actorName(log);

  switch (log.action) {
    case "created":
      return `${userName} created this task`;
    case "status_changed":
      return `${userName} changed status from ${formatValue("status", log.oldValue)} to ${formatValue("status", log.newValue)}`;
    case "updated":
      if (log.field === "assignee") {
        const from = assigneeLabel(log.oldValue, people);
        const to = assigneeLabel(log.newValue, people);
        return `${userName} changed assignee from ${from} to ${to}`;
      }
      if (log.field === "agent" && !log.customField) {
        return `${userName} changed agent from ${agentLabel(log.oldValue)} to ${agentLabel(log.newValue)}`;
      }
      if (log.field === "checklist" && !log.customField && log.newValue) {
        return `${userName} made ${log.newValue} changes to the acceptance criteria at once`;
      }
      // createNextRecurrence writes a sentence into newValue rather than a before/after pair,
      // so reading it as one would claim the recurrence config had been edited
      if (log.field === "recurrence" && !log.oldValue && log.newValue) {
        return `${userName}: ${log.newValue}`;
      }
      if (log.field === "description" && !log.customField) {
        if (!log.oldValue) return `${userName} added a description`;
        return log.cleared ? `${userName} removed the description` : `${userName} edited the description`;
      }
      // A field entry that carries values says what changed; one that does not still reads.
      // Project fields are the reason this matters — "updated Difficulty" alone tells you nothing.
      if (log.oldValue || log.newValue) {
        return `${userName} changed ${formatFieldLabel(log.field)} from ${formatValue(log.field, log.oldValue)} to ${formatValue(log.field, log.newValue)}`;
      }
      return `${userName} updated ${formatFieldLabel(log.field)}`;
    case "comment_added":
      return `${userName} added a comment`;
    case "comment_edited":
      return `${userName} edited a comment`;
    case "comment_deleted":
      return `${userName} deleted a comment`;
    // With its repository, not the number alone: a task can hold links to two repositories, and after a repoint
    // the numbers collide (BP-631)
    case "pr_linked":
      return `${userName} linked ${linkLabel(log.newValue)}`;
    case "pr_unlinked":
      return `${userName} unlinked ${linkLabel(log.oldValue)}`;
    case "approval_given":
      return `${userName} approved ${linkLabel(log.newValue)}${approvedLabel(log.oldValue)}`;
    case "approval_withdrawn":
      return `${userName} withdrew the approval of ${linkLabel(log.newValue)}${approvedLabel(log.oldValue)}`;
    // Written at both ends of one link, so `field` is the relation as THIS task experiences it —
    // the parent's row and the child's row describe the same write from opposite sides (BP-658).
    case "link_added":
      return describeLinkChange({
        actor: userName,
        action: "added",
        direction: log.field as LinkDirection,
        self: "this task",
        other: log.newValue,
      });
    case "link_removed":
      return describeLinkChange({
        actor: userName,
        action: "removed",
        direction: log.field as LinkDirection,
        self: "this task",
        other: log.oldValue,
      });
    case "archived":
      return `${userName} archived this task`;
    case "unarchived":
      return `${userName} restored this task from the archive`;
    case "handover_accepted":
      if (log.oldValue === PM_USERNAME) return `${userName} accepted the hand-over the PM made`;
      return log.oldValue
        ? `${userName} accepted the hand-over from ${assigneeLabel(log.oldValue, people)}`
        : `${userName} accepted the hand-over`;
    case "hold_taken":
      return `${userName} took this task in an agent session`;
    case "hold_taken_over":
      return log.oldValue
        ? `${userName} took this task over in an agent session, after the one of ${assigneeLabel(log.oldValue, people)} went quiet`
        : `${userName} took this task over in an agent session, after the last one went quiet`;
    case "hold_resumed":
      return `${userName} carried on with this task in a new agent session`;
    case "hold_released":
      return `${userName} gave this task back from an agent session`;
    case "hold_taken_back":
      return log.oldValue
        ? `${userName} took this task back from the agent session of ${assigneeLabel(log.oldValue, people)}`
        : `${userName} took this task back from an agent session`;
    // The column's rules in full, since what was missing is the whole of the entry
    case "rule_refused":
      return `${userName} could not move this task to ${formatValue("status", log.oldValue)}: ${log.newValue}`;
    case "rule_overridden":
      return `${userName} moved this task past the column’s rules, though ${log.newValue}. Reason: ${log.oldValue}`;
    case "question_answered":
      return `${userName} answered the agent's question`;
    case "stop_asked":
      return `${userName} asked the machine to stop this run`;
    case "sent_back":
      if (log.field === "ci") return `${userName} sent the work back, correction ${log.oldValue}: CI failed on ${log.newValue}`;
      return `${userName} sent the work back with remarks: “${log.newValue}”`;
    case "plan_approved":
      return `${userName} approved the agent's plan`;
    case "plan_rejected":
      return `${userName} rejected the agent's plan`;
    // Whole, not clipped: an edit past the sixtieth character would read as a change to nothing
    case "criterion_added":
      return `${userName} added criterion “${log.newValue}”`;
    case "criterion_removed":
      return `${userName} removed criterion “${log.oldValue}”`;
    case "criterion_edited":
      return `${userName} changed criterion “${log.oldValue}” to “${log.newValue}”`;
    case "criterion_checked":
      return `${userName} checked criterion “${log.newValue}”`;
    case "criterion_unchecked":
      return `${userName} unchecked criterion “${log.newValue}”`;
    default:
      return `${userName} performed an action`;
  }
}

const NOBODY: readonly MentionablePerson[] = [];

export function ActivityTimeline({
  projectId,
  taskId,
  hideHeading,
  onCountChange,
  refreshKey = 0,
  visible = true,
  people: boardPeople = NOBODY,
}: ActivityTimelineProps) {
  const [logs, setLogs] = useState<ApiActivityLog[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState(false);
  // "No history yet" is a claim about this task, and a read still in flight supports none — the
  // same reason Comments next door has one (BP-577)
  const [reading, setReading] = useState(true);
  const api = useApi();
  const people = useMemo(() => peopleByUsername(boardPeople), [boardPeople]);
  const loadSeq = useRef(0);
  const loadedKey = useRef(refreshKey);

  function load() {
    // A task switch reconciles this panel in place, so the previous task's read is still in
    // flight and would otherwise land as this task's history (BP-586, the shape BP-577 gave
    // Comments next door)
    const seq = ++loadSeq.current;
    api
      .get(`/api/projects/${projectId}/tasks/${taskId}/activity`)
      .then((data: ApiActivityLog[]) => {
        if (seq !== loadSeq.current) return;
        setLogs(data);
        setFailed(false);
        onCountChange?.(data.length);
      })
      .catch(() => {
        if (seq !== loadSeq.current) return;
        setFailed(true);
        // Same as Comments next door: the tab's number is a claim about the read that just failed
        onCountChange?.(null);
      })
      .finally(() => {
        if (seq === loadSeq.current) setReading(false);
      });
  }

  useEffect(() => {
    // A different task is a different history: what is on screen belongs to the one just left,
    // and so does the count this panel last reported
    setLogs([]);
    setFailed(false);
    setReading(true);
    setExpanded(false);
    onCountChange?.(null);
    loadedKey.current = refreshKey;
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId]);

  useEffect(() => {
    // A refresh keeps what is on screen: the rows are this task's either way
    if (loadedKey.current === refreshKey) return;
    // The count on the tab would be stale until the history is read again
    if (!visible) return void onCountChange?.(null);
    loadedKey.current = refreshKey;
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey, visible]);

  const displayLogs = expanded ? logs : logs.slice(0, 5);

  return (
    <div>
      {!hideHeading && (
        <h3 className="font-semibold mb-3">History ({logs.length})</h3>
      )}

      {failed && (
        // The same control the comments panel offers: a withdrawn count and a bare sentence left
        // the reader nothing to do but change task or post something (BP-582 review)
        <LoadFailed
          testId="history-error"
          variant={logs.length ? "row" : "block"}
          className={logs.length ? "mb-2" : "py-4"}
          message="Could not load this task's history."
          onRetry={() => {
            setReading(true);
            load();
          }}
        />
      )}

      {!failed && !reading && logs.length === 0 && (
        <p className="text-sm text-text-muted">
          No history yet. Changes to this task will be recorded here.
        </p>
      )}

      <div className="space-y-2">
        {displayLogs.map((log) => (
          <div
            key={log._id}
            className="flex items-start gap-2 text-sm"
          >
            <span
              aria-hidden="true"
              className={`flex-shrink-0 w-5 h-5 flex items-center justify-center text-xs rounded-full bg-bg-input ${actionColor(log.action)}`}
            >
              {actionIcon(log.action)}
            </span>
            <div title={linkedAddress(log)} className="flex-1 min-w-0 break-words text-text-muted">
              {describeAction(log, people)}
              {log.action === "updated" && log.field === "description" && !log.customField && log.oldValue && (
                <details className="mt-1">
                  <summary className="cursor-pointer text-xs text-primary">What It Said Before</summary>
                  <p className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-bg-input p-2 text-xs text-text">
                    {log.oldValue}
                  </p>
                </details>
              )}
            </div>
            <ActivitySourceTag source={log.source} detail={log.sourceDetail} />
            <time
              dateTime={log.createdAt}
              title={new Date(log.createdAt).toLocaleString()}
              className="flex-shrink-0 text-xs text-text-muted"
            >
              {timeAgo(log.createdAt)}
            </time>
          </div>
        ))}
      </div>

      {logs.length > 5 && (
        <Button variant="link" size="sm" onClick={() => setExpanded(!expanded)} className="mt-2">
          {expanded ? "Show Less" : `Show All ${logs.length} Entries`}
        </Button>
      )}
    </div>
  );
}
