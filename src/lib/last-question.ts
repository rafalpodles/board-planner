import type { ScopedDb } from "@/lib/db-scope";
import { editorCommentsSince, type EditorComments } from "@/lib/editor-comments";

export interface LastQuestion extends EditorComments {
  outcome: "blocked" | "refused";
  text: string;
  askedAt: Date;
}

const QUESTIONS = ["blocked", "refused"] as const;
const SETTLED = ["delivered", "merged"] as const;

/**
 * What last stopped this task for a person and what they answered in comments, looking past runs that
 * ended any other way. Null once a later run delivered. Only a worker's own records count.
 */
export async function lastQuestionOf(db: ScopedDb, projectId: string, taskId: string): Promise<LastQuestion | null> {
  const run = await db.AgentRun.findOne(
    { task: taskId, worker: { $ne: null }, outcome: { $in: [...QUESTIONS, ...SETTLED] } },
    "outcome detail finishedAt"
  )
    .sort({ finishedAt: -1 })
    .lean();
  const outcome = QUESTIONS.find((question) => question === run?.outcome);
  if (!run || !outcome) return null;
  return {
    outcome,
    text: run.detail,
    askedAt: run.finishedAt,
    ...(await editorCommentsSince(db, { projectId, taskId, since: run.finishedAt })),
  };
}
