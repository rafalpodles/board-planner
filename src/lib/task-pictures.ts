import { Types } from "mongoose";
import type { ScopedDb } from "@/lib/db-scope";
import { editorCommentsSince, editorsAmong, namesOf, type EditorComment } from "@/lib/editor-comments";
import { LONGEST_SIGNATURE, pictureTypeOf, type PictureType } from "@/lib/image-type";
import { answersSince, remarksStillTold, stopsSinceDelivery, type Stops } from "@/lib/last-question";
import { newestPlan } from "@/lib/task-plan";
import { uploadIdsIn } from "@/lib/upload-cleanup";
import { organisationUploads } from "@/lib/upload-ownership";
import type { ITask, ITaskQuestion } from "@/types";

export interface NamedFile {
  fileId: string;
  from: "description" | "criteria" | "comment";
  /** Of a comment only, which an answer on a question's card is listed as */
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

type Answer = ITaskQuestion["answer"];

/** What people wrote on the cards of a run's questions; a session reads its own answer. Of the remarks on its plans and on delivered work, only those the next run is told. */
function writtenOnCards(task: Pick<ITask, "question" | "earlierQuestions">, stops: Stops): Answer[] {
  const questions = [task.question, ...(task.earlierQuestions ?? [])].filter((asked) => asked?.kind !== "plan" && asked?.askedBy?.kind !== "session");
  const onDelivered = stops.stops.flatMap(({ sentBack, answer }) => (sentBack ? [answer] : []));
  return [...questions.map((asked) => asked?.answer), newestPlan(task)?.answer, ...remarksStillTold(stops), ...onDelivered];
}

// Not the option they chose, which is the agent's wording. Unlike a verdict's words, its pictures count only
// while the person may edit the task.
async function answersNamingFiles(
  db: ScopedDb,
  of: { projectId: string; taskId: string },
  answers: Answer[]
): Promise<EditorComment[]> {
  const given = answers.flatMap((answer) => (answer && uploadIdsIn(answer.text).length > 0 ? [answer] : []));
  if (given.length === 0) return [];
  const editors = await editorsAmong(db, { ...of, people: [...new Set(given.map(({ by }) => String(by)))] });
  return given.flatMap(({ by, text, at }) => {
    const editor = editors.get(String(by));
    return editor ? [{ ...namesOf(editor), body: text, createdAt: at }] : [];
  });
}

/**
 * The uploaded files this task names: in the answers to what stopped it since it was last delivered, its description, its
 * criteria, then its other comments, newest first. A comment counts when it was written in the app by
 * somebody who may edit the task now, and so does an answer on a question's card. What a picture shows reaches
 * an agent as surely as text does, so a comment gives one under the rule that lets its text in (editor-comments.ts).
 */
export async function filesNamedBy(
  db: ScopedDb,
  { projectId, taskId }: { projectId: string; taskId: string },
  /** Where the caller has read them already */
  stopped: Promise<Stops> = stopsSinceDelivery(db, projectId, taskId)
): Promise<TaskFiles> {
  const [task, stops, { comments, olderLeftOut }] = await Promise.all([
    db.Task.findOne({ _id: taskId, project: projectId }, "description checklist.text question.kind question.askedBy.kind question.answer earlierQuestions.kind earlierQuestions.askedBy.kind earlierQuestions.answer").lean(),
    stopped,
    editorCommentsSince(db, { projectId, taskId, since: EVER, namingFiles: true }),
  ]);
  if (!task) return { files: [], more: false };
  const onCards = await answersNamingFiles(db, { projectId, taskId }, writtenOnCards(task, stops));
  const newestFirst = [...onCards, ...comments].reverse().sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
  const since = answersSince(stops);
  const answers = since ? newestFirst.filter(({ createdAt }) => createdAt > since) : [];

  const named = new Map<string, NamedFile>();
  const add = (text: string | undefined, source: Omit<NamedFile, "fileId">) => {
    for (const fileId of uploadIdsIn(text)) if (!named.has(fileId)) named.set(fileId, { fileId, ...source });
  };
  const addComments = (written: EditorComment[]) => {
    for (const { body, author, createdAt } of written) add(body, { from: "comment", author, writtenAt: createdAt });
  };
  addComments(answers);
  add(task.description, { from: "description" });
  for (const item of task.checklist ?? []) add(item.text, { from: "criteria" });
  addComments(newestFirst);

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
