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

interface LastStop extends Pick<LastQuestion, "outcome" | "text" | "askedAt"> {
  /** The answer given on the question itself, where the stop was one */
  answer?: NonNullable<ITaskQuestion["answer"]>;
}

/** What last stopped this task for a person, unless a later run delivered. Only a worker's own records count: a worker quotes this as what an earlier run stopped with. */
export async function lastStopOf(db: ScopedDb, projectId: string, taskId: string): Promise<LastStop | null> {
  const [run, task] = await Promise.all([
    db.AgentRun.findOne(
      { task: taskId, worker: { $ne: null }, outcome: { $in: [...QUESTIONS, ...SETTLED] } },
      "outcome detail finishedAt runId createdAt"
    )
      .sort({ finishedAt: -1 })
      .lean(),
    db.Task.findOne({ _id: taskId, project: projectId }).select("question earlierQuestions decision.state decision.decidedAt").lean(),
  ]);

  const question = [...(task?.earlierQuestions ?? []), task?.question].findLast((each) => each?.askedBy.kind === "worker");
  // The run's own record may never have arrived. Both moments are this server's clock, unlike finishedAt
  const isTheLastStop =
    !run || run.runId === question?.askedBy.runId || (!!run.createdAt && !!question && run.createdAt < question.askedAt);
  if (question?.answer && isTheLastStop) {
    return { outcome: "blocked", text: questionAsText(question), askedAt: question.askedAt, answer: question.answer };
  }

  const outcome = QUESTIONS.find((question) => question === run?.outcome);
  if (!run || !outcome) return null;
  // A refused change a person accepted is delivered by the machine without a run of its own
  const { state, decidedAt } = task?.decision ?? {};
  if (outcome === "refused" && state === "delivered" && decidedAt && decidedAt > run.finishedAt) return null;
  return { outcome, text: run.detail, askedAt: run.finishedAt };
}

/**
 * What last stopped this task for a person and what they answered, on the question itself or in comments,
 * looking past runs that ended any other way. Null once the work was delivered.
 */
export async function lastQuestionOf(db: ScopedDb, projectId: string, taskId: string): Promise<LastQuestion | null> {
  const stop = await lastStopOf(db, projectId, taskId);
  if (!stop) return null;
  const { answer, ...asked } = stop;
  const [written, given] = await Promise.all([
    editorCommentsSince(db, { projectId, taskId, since: asked.askedAt }),
    answer ? answerAsComment(db, answer) : null,
  ]);
  if (!given) return { ...asked, ...written };
  return {
    ...asked,
    comments: [...written.comments, given].sort((a, b) => Number(a.createdAt) - Number(b.createdAt)),
    olderLeftOut: written.olderLeftOut,
  };
}

async function answerAsComment(db: ScopedDb, answer: NonNullable<ITaskQuestion["answer"]>): Promise<EditorComment> {
  const person = await db.User.findById(answer.by).select("username fullName").lean();
  const username = person?.username ?? "deleted-account";
  return {
    author: person?.fullName?.trim() || username,
    username,
    body: answerAsText(answer),
    createdAt: answer.at,
  };
}
