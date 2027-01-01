import type { ScopedDb } from "@/lib/db-scope";
import { editorCommentsSince, type EditorComments } from "@/lib/editor-comments";

export interface LastQuestion extends EditorComments {
  outcome: "blocked" | "refused";
  text: string;
  askedAt: Date;
}

/** What last stopped this task for a person, whatever ran or was released since, and what they answered in comments. */
export async function lastQuestionOf(db: ScopedDb, projectId: string, taskId: string): Promise<LastQuestion | null> {
  const run = await db.AgentRun.findOne({ task: taskId, outcome: { $in: ["blocked", "refused"] } }, "outcome detail finishedAt")
    .sort({ finishedAt: -1 })
    .lean();
  if (!run) return null;
  return {
    outcome: run.outcome as LastQuestion["outcome"],
    text: run.detail,
    askedAt: run.finishedAt,
    ...(await editorCommentsSince(db, { projectId, taskId, since: run.finishedAt })),
  };
}
