import { isValidObjectId, type Types } from "mongoose";
import type { ApiReviewQueue, ApiReviewRow, ApiTaskProof, ILinkedPR, IProject, ITask, IUser } from "@/types";
import { approvalsAcrossBoards } from "@/lib/approvals";
import { enteredColumnAt, verdictSince } from "@/lib/board-activity";
import { approvalAsked, RULE_PATHS } from "@/lib/column-rules";
import { columnIdsWithRole, getProjectColumns } from "@/lib/columns";
import type { ScopedDb } from "@/lib/db-scope";
import { accessibleProjectIds, permissionsInEach, projectIdsManagedBy } from "@/lib/grants";
import { mayOnTask } from "@/lib/permissions";
import { cutReports, isRefusal, isReviewed, reportsToShow, underReview } from "@/lib/review-row";
import { NOT_ARCHIVED } from "@/lib/task-archive";
import { mayDecide, waitsForAnAnswer, waitsForItsMachine, WAITS_FOR_AN_ANSWER } from "@/lib/task-decisions";
import { proofsAcrossBoards, PROOF_BOARD_PATHS, type ProofBoard } from "@/lib/task-proof";
import { answersAsAPerson, asksPerson, planExcerpt, toApiQuestion } from "@/lib/task-question-record";
import { offeredToSendBack } from "@/lib/task-send-back";
import { taskStanding } from "@/lib/task-standing";

export const MAX_REVIEW_ROWS = 200;
const MAX_REPORTS_IN_A_ROW = 3;

const TASK_PATHS =
  "project taskNumber title category status assignee createdBy archivedAt linkedPRs execution.runId execution.lastRunId " +
  "agent question hold.question decision.state decision.workerId decision.createdAt";

type Board = Pick<IProject, "name" | "key" | "columns" | "columnRules" | "worker"> & ProofBoard & { _id: Types.ObjectId };
type Waiting = Pick<
  ITask,
  "_id" | "taskNumber" | "title" | "category" | "status" | "assignee" | "createdBy" | "archivedAt" | "agent" | "execution" | "hold" | "question" | "decision"
> & { project: Types.ObjectId; linkedPRs?: ILinkedPR[] };

const time = (at: Date | string | null | undefined) => (at ? new Date(at).getTime() : 0);

/**
 * Everything that waits for this person, oldest first: an agent's question they may answer, a refused
 * change they may accept, and a task in a review column that is theirs, or nobody's on a board they own.
 * The same queries whatever the number of tasks and boards.
 */
export async function reviewQueue(db: ScopedDb, user: IUser): Promise<ApiReviewQueue> {
  const readable = await accessibleProjectIds(db, user);
  const boards = new Map(
    (
      await db.Project.find(readable ? { _id: { $in: readable } } : {})
        .select(`name key ${RULE_PATHS} ${PROOF_BOARD_PATHS}`)
        .lean<Board[]>()
    ).map((board) => [String(board._id), board])
  );
  const ids = [...boards.keys()];
  if (ids.length === 0) return { rows: [], omitted: 0, boards: {} };
  const reviewColumns = new Map([...boards].map(([id, board]) => [id, columnIdsWithRole(board, "review")]));
  const inReview = { status: { $in: [...new Set([...reviewColumns.values()].flat())] } };
  const [permissions, managed] = await Promise.all([permissionsInEach(db, user, ids), projectIdsManagedBy(db, String(user._id))]);
  const owned = ids.filter((id) => managed.has(id));

  // Each branch by an index of its own. A list of boards beside $or would win over them, and read every task there.
  // No branch with an empty list: it costs nothing by any index, and the plan chosen for it is kept for the next reader.
  const found = await db.Task.find({
    ...NOT_ARCHIVED,
    $or: [
      { assignee: user._id, project: { $in: ids }, ...inReview },
      ...(owned.length > 0 ? [{ assignee: null, project: { $in: owned }, ...inReview }] : []),
      { organisation: db.organisation, "question.state": "open" },
      WAITS_FOR_AN_ANSWER,
    ],
  })
    .select(TASK_PATHS)
    .lean<Waiting[]>();
  const tasks = found.filter(({ project }) => boards.has(String(project)));

  const offered = tasks.flatMap(({ decision }) => (waitsForAnAnswer(decision) && isValidObjectId(decision!.workerId) ? [decision!.workerId] : []));
  const machines = new Map(
    (offered.length > 0 ? await db.Worker.find({ _id: { $in: offered } }).select("owner").lean() : []).map((worker) => [String(worker._id), worker])
  );
  const approvals = await approvalsAcrossBoards(db, boards, tasks);
  const aPerson = answersAsAPerson(user);

  async function waitsFor(task: Waiting, may: ApiReviewRow["may"]): Promise<ApiReviewRow["waitsFor"] | null> {
    const { decision } = task;
    if (may.edit && may.move && asksPerson(user, task)) return "question";
    if (waitsForAnAnswer(decision) && aPerson && may.edit && (await mayDecide(db, decision!.workerId, user, machines.get(decision!.workerId) ?? null))) {
      return "verdict";
    }
    const project = String(task.project);
    const mine = task.assignee ? String(task.assignee) === String(user._id) : managed.has(project);
    const reviewable = mine && reviewColumns.get(project)!.includes(task.status) && !task.execution?.runId && !waitsForItsMachine(decision);
    return reviewable && !isReviewed(task.linkedPRs, approvals.get(String(task._id)), approvalAsked(boards.get(project), task)) ? "review" : null;
  }

  const waiting: { task: Waiting; may: ApiReviewRow["may"]; reason: ApiReviewRow["waitsFor"] }[] = [];
  for (const task of tasks) {
    const project = String(task.project);
    const held = permissions.get(project) ?? [];
    const standing = taskStanding(boards.get(project), task, String(user._id));
    const move = mayOnTask(held, "move", standing);
    const may = { edit: mayOnTask(held, "edit", standing), move, approve: move && aPerson };
    const reason = await waitsFor(task, may);
    if (reason) waiting.push({ task, may, reason });
  }

  const entered = await enteredColumnAt(db, waiting.filter(({ reason }) => reason === "review").map(({ task }) => task));
  const sinceWhen = ({ task, reason }: (typeof waiting)[number]): string | undefined => {
    if (reason === "question") return new Date(task.question!.askedAt).toISOString();
    return reason === "verdict" ? verdictSince(task.decision) : entered.get(String(task._id))?.toISOString();
  };
  const dated = waiting
    .map((each) => ({ ...each, since: sinceWhen(each) }))
    .sort((a, b) => ageOf(a) - ageOf(b) || String(a.task._id).localeCompare(String(b.task._id)));
  const shown = dated.slice(0, MAX_REVIEW_ROWS);
  const reviews = shown.filter(({ reason }) => reason === "review");
  const [proofs, sendable] = await Promise.all([
    proofsAcrossBoards(db, boards, reviews.map(({ task }) => task)),
    offeredToSendBack(db, boards, reviews.filter(({ may }) => aPerson && may.edit && may.move).map(({ task }) => task)),
  ]);

  const askedOf = (task: Waiting) => {
    const asked = approvalAsked(boards.get(String(task.project)), task);
    return asked ? { approvalAsked: asked } : {};
  };

  return {
    rows: shown.map(({ task, may, reason, since }) => ({
      _id: String(task._id),
      project: String(task.project),
      taskNumber: task.taskNumber,
      title: task.title,
      status: task.status,
      waitsFor: reason,
      ...(since ? { since } : {}),
      may,
      ...(reason === "question" ? { question: inARow(toApiQuestion(task.question!, true)) } : {}),
      ...(reason === "review"
        ? {
            linkedPRs: underReview(task.linkedPRs) as unknown as ApiReviewRow["linkedPRs"],
            approvals: approvals.get(String(task._id)) ?? [],
            ...askedOf(task),
            proof: shownInARow(proofs.get(String(task._id))),
            ...(sendable.has(String(task._id)) ? { sendBack: true as const } : {}),
          }
        : {}),
    })),
    omitted: dated.length - shown.length,
    boards: Object.fromEntries(
      [...new Set(shown.map(({ task }) => String(task.project)))].map((id) => {
        const board = boards.get(id)!;
        return [id, { _id: id, name: board.name, key: board.key, columns: getProjectColumns(board) }];
      })
    ),
  };
}

/** A row shows two lines of a plan; the whole of it is read when the row opens */
const inARow = <T extends { kind: string; text: string }>(question: T): T =>
  question.kind === "plan" ? { ...question, text: planExcerpt(question.text) } : question;

/** One the history does not date comes first: it was there before moves were recorded, or its row was lost */
function ageOf({ task, reason, since }: { task: Waiting; reason: ApiReviewRow["waitsFor"]; since?: string }): number {
  return time(since ?? (reason === "verdict" ? task.decision?.createdAt : null));
}

/**
 * What a row shows of it. Without the pull requests only a run has named, which the board has never read:
 * nothing there waits for a person.
 */
function shownInARow(proof: ApiTaskProof | undefined): ApiReviewRow["proof"] {
  if (!proof) return undefined;
  const { expectsReports, githubRejectedAt } = proof;
  return {
    expectsReports,
    ...(githubRejectedAt ? { githubRejectedAt } : {}),
    pullRequests: proof.pullRequests
      .filter(({ state }) => state !== null && state !== "closed")
      .map(({ omitted = 0, omittedRefused = 0, ...pullRequest }) => {
        const shown = reportsToShow(pullRequest.reports);
        const refusalsFirst = [...shown.filter(isRefusal), ...shown.filter((report) => !isRefusal(report))];
        const cut = cutReports(pullRequest.reports, refusalsFirst.slice(0, MAX_REPORTS_IN_A_ROW));
        const left = omitted + (cut.omitted ?? 0);
        const refused = omittedRefused + (cut.omittedRefused ?? 0);
        return { ...pullRequest, reports: cut.reports, ...(left > 0 ? { omitted: left } : {}), ...(refused > 0 ? { omittedRefused: refused } : {}) };
      }),
  };
}
