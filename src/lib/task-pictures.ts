import { Types } from "mongoose";
import type { ScopedDb } from "@/lib/db-scope";
import { editorCommentsSince } from "@/lib/editor-comments";
import { LONGEST_SIGNATURE, pictureTypeOf, type PictureType } from "@/lib/image-type";
import { uploadIdsIn } from "@/lib/upload-cleanup";
import { organisationUploads } from "@/lib/upload-ownership";

export interface NamedFile {
  fileId: string;
  from: "description" | "criteria" | "comment";
  /** Of a comment only */
  author?: string;
  writtenAt?: Date;
}

export interface TaskFiles {
  files: NamedFile[];
  /** The task names more than are listed */
  more: boolean;
}

export const MAX_NAMED_FILES = 50;

export const MAX_PICTURE_BYTES = 5 * 1024 * 1024;

const EVER = new Date(0);

/**
 * The uploaded files this task names: its description, its criteria, then the newest comments written
 * in the app by somebody who may edit the task now. What a picture shows reaches an agent as surely as
 * text does, so a comment gives one under the rule that lets its text in (editor-comments.ts).
 */
export async function filesNamedBy(
  db: ScopedDb,
  { projectId, taskId }: { projectId: string; taskId: string }
): Promise<TaskFiles> {
  const task = await db.Task.findOne({ _id: taskId, project: projectId }, "description checklist.text").lean();
  if (!task) return { files: [], more: false };
  const { comments, olderLeftOut } = await editorCommentsSince(db, { projectId, taskId, since: EVER, namingFiles: true });

  const named = new Map<string, NamedFile>();
  const add = (text: string | undefined, source: Omit<NamedFile, "fileId">) => {
    for (const fileId of uploadIdsIn(text)) if (!named.has(fileId)) named.set(fileId, { fileId, ...source });
  };
  add(task.description, { from: "description" });
  for (const item of task.checklist ?? []) add(item.text, { from: "criteria" });
  for (const { body, author, createdAt } of [...comments].reverse()) add(body, { from: "comment", author, writtenAt: createdAt });

  return { files: [...named.values()].slice(0, MAX_NAMED_FILES), more: olderLeftOut || named.size > MAX_NAMED_FILES };
}

export type PictureRead =
  | { kind: "picture"; type: PictureType; bytes: Buffer }
  | { kind: "missing" }
  | { kind: "not-a-picture" }
  | { kind: "too-large" };

/** One file this board holds, when its bytes are a picture within the limit. */
export async function readPicture(db: ScopedDb, projectId: string, fileId: string): Promise<PictureRead> {
  const uploads = organisationUploads(db);
  const [file] = (await uploads?.ofProject([new Types.ObjectId(fileId)], projectId)) ?? [];
  if (!uploads || !file) return { kind: "missing" };

  const chunks: Buffer[] = [];
  let length = 0;
  let type: PictureType | null = null;
  try {
    for await (const chunk of uploads.download(file)) {
      chunks.push(chunk as Buffer);
      length += (chunk as Buffer).length;
      if (!type && length >= LONGEST_SIGNATURE) {
        type = pictureTypeOf(Buffer.concat(chunks));
        if (!type) return { kind: "not-a-picture" };
      }
      if (length > MAX_PICTURE_BYTES) return { kind: "too-large" };
    }
  } catch {
    return { kind: "missing" };
  }
  return type ? { kind: "picture", type, bytes: Buffer.concat(chunks) } : { kind: "not-a-picture" };
}
