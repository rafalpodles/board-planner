import type { ScopedDb } from "@/lib/db-scope";
import { taskVerdict } from "@/lib/task-permission";
import { UPLOAD_ADDRESS } from "@/lib/upload-cleanup";

export const EDITOR_COMMENTS_LIMIT = 20;

export interface EditorComment {
  author: string;
  username: string;
  body: string;
  createdAt: Date;
}

export interface EditorComments {
  comments: EditorComment[];
  olderLeftOut: boolean;
}

/** The newest comments a person wrote in the app since a moment, by somebody who may edit this task now, oldest first. */
export async function editorCommentsSince(
  db: ScopedDb,
  {
    projectId,
    taskId,
    since,
    namingFiles = false,
  }: { projectId: string; taskId: string; since: Date; /** Only those that name an uploaded file */ namingFiles?: boolean }
): Promise<EditorComments> {
  const writtenInTheApp = {
    task: taskId,
    createdAt: { $gt: since },
    source: "web-ui" as const,
    editedSource: { $in: [null, "web-ui" as const] },
    ...(namingFiles ? { body: { $regex: UPLOAD_ADDRESS, $options: "i" } } : {}),
  };

  // Whoever may not edit is left out before the limit, or their comments could push an editor's out
  const writers = (await db.Comment.distinct("author", writtenInTheApp)).map(String);
  if (writers.length === 0) return { comments: [], olderLeftOut: false };
  const people = await db.User.find({ _id: { $in: writers }, deactivatedAt: null })
    .select("username fullName role organisation")
    .lean();
  const verdicts = await Promise.all(people.map((person) => taskVerdict(db, person, projectId, taskId, "edit")));
  const editors = new Map(
    people.filter((_, index) => verdicts[index].kind === "allowed").map((person) => [String(person._id), person])
  );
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
      .map((comment) => {
        const person = editors.get(String(comment.author))!;
        return {
          author: person.fullName?.trim() || person.username,
          username: person.username,
          body: comment.body,
          createdAt: comment.createdAt,
        };
      }),
    olderLeftOut: newestFirst.length > EDITOR_COMMENTS_LIMIT,
  };
}
