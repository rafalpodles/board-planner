import { pullRequestKey } from "@/lib/approval";
import { approvalsFor } from "@/lib/approvals";
import { asUnread, judgeRules, rulesOf, type RuleBoard, type RuledTask } from "@/lib/column-rules";
import { getProjectColumns } from "@/lib/columns";
import type { ScopedDb } from "@/lib/db-scope";
import { unreadWithoutAsking } from "@/lib/rule-evidence";
import { NOT_ARCHIVED } from "@/lib/task-archive";
import { taskKeyOf } from "@/lib/task-key";
import type { ColumnRulesPreview, ILinkedPR, RuleShortfallReason } from "@/types";

const NAMED = 3;

type Reviewed = RuledTask & { taskNumber: number; linkedPRs?: ILinkedPR[] | null };

/**
 * What a board's rules would make of the tasks now in review, were somebody to finish them: on what the
 * board last read, since asking about each would be hundreds of requests. Nothing is written. A task
 * already done is not judged, here or later.
 */
export async function previewRules(db: ScopedDb, projectId: string, board: Parameters<typeof unreadWithoutAsking>[0] & { key?: string }): Promise<ColumnRulesPreview> {
  const columns = getProjectColumns(board);
  const review = columns.filter(({ role }) => role === "review").map(({ id }) => id);
  const tasks = await db.Task.find({ project: projectId, status: { $in: review }, ...NOT_ARCHIVED }, "taskNumber category checklist.done linkedPRs")
    .sort({ taskNumber: -1 })
    .lean<Reviewed[]>();
  const given = await approvalsFor(db, projectId, board, tasks.flatMap(({ linkedPRs }) => linkedPRs ?? []));
  // By the two things an approval is found by: each task against all of them would be their product
  const [byPullRequest, byCommit] = [Map.groupBy(given, (one) => one.pullRequest), Map.groupBy(given, (one) => one.commit)];
  const judged = tasks.map((task) => ({
    ...task,
    approvals: (task.linkedPRs ?? []).flatMap(({ url, headSha }) => [...(byPullRequest.get(pullRequestKey(url)) ?? []), ...(byCommit.get(headSha ?? "") ?? [])]),
  }));

  return {
    inReview: tasks.length,
    columns: columns
      .filter(({ id }) => rulesOf(board, id).length > 0)
      .map(({ id }) => {
        const stoppedBy = new Map<RuleShortfallReason, string[]>();
        let stopped = 0;
        for (const task of judged) {
          const { missing } = asUnread(judgeRules(board, id, task, { byPerson: true }).missing, unreadWithoutAsking(board, task.linkedPRs ?? []));
          if (missing.length > 0) stopped += 1;
          for (const reason of new Set(missing.map((shortfall) => shortfall.reason))) {
            stoppedBy.set(reason, [...(stoppedBy.get(reason) ?? []), taskKeyOf(board.key, task.taskNumber)]);
          }
        }
        const reasons = [...stoppedBy].map(([reason, keys]) => ({ reason, count: keys.length, tasks: keys.slice(0, NAMED) }));
        return { column: id, stopped, reasons: reasons.sort((one, other) => other.count - one.count) };
      }),
  };
}
