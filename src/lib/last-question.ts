import type { ScopedDb } from "@/lib/db-scope";
import { editorCommentsSince, type EditorComment, type EditorComments } from "@/lib/editor-comments";
import { answerAsText, questionAsText } from "@/lib/task-question-record";
import type { ITaskQuestion } from "@/types";

export interface LastQuestion extends EditorComments {
  outcome: "blocked" | "refused";
  text: string;
  askedAt: Date;
}

const QUESTIONS = ["blocked", "refused"] as const;
const SETTLED = ["delivered", "merged"] as const;

/**
 * What last stopped this task for a person and what they answered, on the question itself or in comments,
 * looking past runs that ended any other way. Null once the work was delivered. Only a worker's own
 * records count.
 */
export async function lastQuestionOf(db: ScopedDb, projectId: string, taskId: string): Promise<LastQuestion | null> {
  const [run, task] = await Promise.all([
    db.AgentRun.findOne(
      { task: taskId, worker: { $ne: null }, outcome: { $in: [...QUESTIONS, ...SETTLED] } },
      "outcome detail finishedAt runId createdAt"
    )
      .sort({ finishedAt: -1 })
      .lean(),
    db.Task.findOne({ _id: taskId, project: projectId }).select("question decision.state decision.decidedAt").lean(),
  ]);

  const question = task?.question;
  // The run's own record may never have arrived. Both moments are this server's clock, unlike finishedAt
  const isTheLastStop =
    !run || run.runId === question?.askedBy.runId || (!!run.createdAt && !!question && run.createdAt < question.askedAt);
  if (question?.answer && isTheLastStop) return answeredQuestion(db, projectId, taskId, question, question.answer);

  const outcome = QUESTIONS.find((question) => question === run?.outcome);
  if (!run || !outcome) return null;
  // A refused change a person accepted is delivered by the machine without a run of its own
  const { state, decidedAt } = task?.decision ?? {};
  if (outcome === "refused" && state === "delivered" && decidedAt && decidedAt > run.finishedAt) return null;
  return {
    outcome,
    text: run.detail,
    askedAt: run.finishedAt,
    ...(await editorCommentsSince(db, { projectId, taskId, since: run.finishedAt })),
  };
}

async function answeredQuestion(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  question: ITaskQuestion,
  answer: NonNullable<ITaskQuestion["answer"]>
): Promise<LastQuestion> {
  const [written, person] = await Promise.all([
    editorCommentsSince(db, { projectId, taskId, since: question.askedAt }),
    db.User.findById(answer.by).select("username fullName").lean(),
  ]);
  const username = person?.username ?? "deleted-account";
  const given: EditorComment = {
    author: person?.fullName?.trim() || username,
    username,
    body: answerAsText(answer),
    createdAt: answer.at,
  };
  return {
    outcome: "blocked",
    text: questionAsText(question),
    askedAt: question.askedAt,
    comments: [...written.comments, given].sort((a, b) => Number(a.createdAt) - Number(b.createdAt)),
    olderLeftOut: written.olderLeftOut,
  };
}
