import type { ScopedDb } from "@/lib/db-scope";
import { taskVerdict } from "@/lib/task-permission";
import { UPLOAD_ADDRESS } from "@/lib/upload-cleanup";
import type { PickedComment } from "@/types";

export const EDITOR_COMMENTS_LIMIT = 20;

export interface EditorComment {
  author: string;
  username: string;
  body: string;
  createdAt: Date;
  /** Comments on the pull request that this person picked as changes to make, which others may have written (BP-1286) */
  picked?: PickedComment[];
}

export interface EditorComments {
  comments: EditorComment[];
  olderLeftOut: boolean;
}

export const namesOf = ({ fullName, username }: { fullName?: string; username: string }) => ({
  author: fullName?.trim() || username,
  username,
});

/** Those of these people whose words count: with an active account, and allowed to edit this task now. */
export async function editorsAmong(
  db: ScopedDb,
  { projectId, taskId, people }: { projectId: string; taskId: string; people: string[] }
) {
  const active = await db.User.find({ _id: { $in: people }, deactivatedAt: null })
    .select("username fullName role organisation")
    .lean();
  const verdicts = await Promise.all(active.map((person) => taskVerdict(db, person, projectId, taskId, "edit")));
  return new Map(
    active.filter((_, index) => verdicts[index].kind === "allowed").map((person) => [String(person._id), person])
  );
}

/** The newest comments a person wrote in the app since a moment, or between two, by somebody who may edit this task now, oldest first. */
export async function editorCommentsSince(
  db: ScopedDb,
  {
    projectId,
    taskId,
    since,
    until,
    namingFiles = false,
  }: { projectId: string; taskId: string; since: Date; until?: Date; /** Only those that name an uploaded file */ namingFiles?: boolean }
): Promise<EditorComments> {
  const writtenInTheApp = {
    task: taskId,
    createdAt: { $gt: since, ...(until ? { $lte: until } : {}) },
    source: "web-ui" as const,
    editedSource: { $in: [null, "web-ui" as const] },
    ...(namingFiles ? { body: { $regex: UPLOAD_ADDRESS, $options: "i" } } : {}),
  };

  // Whoever may not edit is left out before the limit, or their comments could push an editor's out
  const writers = (await db.Comment.distinct("author", writtenInTheApp)).map(String);
  if (writers.length === 0) return { comments: [], olderLeftOut: false };
  const editors = await editorsAmong(db, { projectId, taskId, people: writers });
  if (editors.size === 0) return { comments: [], olderLeftOut: false };

  const newestFirst = await db.Comment.find({
    ...writtenInTheApp,
    author: { $in: [...editors.values()].map((person) => person._id) },
  })
    .select("author body createdAt")
    .sort({ createdAt: -1, _id: -1 })
    .limit(EDITOR_COMMENTS_LIMIT + 1)
    .lean();

  return {
    comments: newestFirst
      .slice(0, EDITOR_COMMENTS_LIMIT)
      .reverse()
      .map((comment) => ({
        ...namesOf(editors.get(String(comment.author))!),
        body: comment.body,
        createdAt: comment.createdAt,
      })),
    olderLeftOut: newestFirst.length > EDITOR_COMMENTS_LIMIT,
  };
}
