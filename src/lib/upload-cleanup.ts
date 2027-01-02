import mongoose from "mongoose";
import { asValueRecord } from "./custom-fields";
import type { ScopedDb } from "./db-scope";
import { organisationUploads } from "./upload-ownership";
import type { ITask } from "@/types";

export const UPLOAD_ADDRESS = "/api/uploads/([0-9a-f]{24})";
const REFERENCE = new RegExp(UPLOAD_ADDRESS, "gi");
const MOST_FILES_PER_DELETE = 200;

export function uploadIdsIn(...texts: (string | null | undefined)[]): string[] {
  const ids = new Set<string>();
  for (const text of texts) {
    for (const match of (text ?? "").matchAll(REFERENCE)) ids.add(match[1].toLowerCase());
  }
  return [...ids];
}

/** Where people name a file on a task itself, its comments apart. What an agent asked, and the options it gave, are not read. */
export const TASK_TEXTS = "description checklist.text question.answer.text earlierQuestions.answer.text sentBack.remarks customFieldValues";

type WithTexts = Partial<Pick<ITask, "description" | "checklist" | "question" | "earlierQuestions" | "sentBack" | "customFieldValues">>;

export function textsOfTask({ description, checklist, question, earlierQuestions, sentBack, customFieldValues }: WithTexts): (string | undefined)[] {
  return [
    description,
    ...(checklist ?? []).map(({ text }) => text),
    ...[question, ...(earlierQuestions ?? [])].map((asked) => asked?.answer?.text),
    ...(sentBack ?? []).map(({ remarks }) => remarks),
    ...Object.values(asValueRecord(customFieldValues)).filter((value) => typeof value === "string"),
  ];
}

const BOARD_TEXTS = "description taskTemplates.description taskTemplates.acceptanceCriteria pm.contextNotes pm.links.url boardRules.text";

// Custom fields are keyed by their id, so no path names them all
const inACustomField = (regex: string) => ({
  $expr: {
    $anyElementTrue: {
      $map: {
        input: { $objectToArray: { $ifNull: ["$customFieldValues", {}] } },
        as: "field",
        in: { $regexMatch: { input: { $cond: [{ $eq: [{ $type: "$$field.v" }, "string"] }, "$$field.v", ""] }, regex, options: "i" } },
      },
    },
  },
});

// One pass over each collection for the whole set, not one per file: none has an index to search these fields by
async function namedElsewhere(db: ScopedDb, ids: string[]): Promise<Set<string>> {
  const pattern = `/api/uploads/(${ids.join("|")})`;
  const matching = { $regex: pattern, $options: "i" };
  const inAny = (paths: string) => paths.split(" ").map((path) => (path === "customFieldValues" ? inACustomField(pattern) : { [path]: matching }));
  const [tasks, comments, messages, boards, sprints] = await Promise.all([
    db.Task.find({ $or: inAny(TASK_TEXTS) })
      .select(TASK_TEXTS)
      .lean(),
    db.Comment.find({ body: matching }).select("body").lean(),
    db.PmMessage.find({ $or: [{ "attachments.fileId": { $in: ids } }, { content: matching }] })
      .select("attachments content")
      .lean(),
    db.Project.find({ $or: inAny(BOARD_TEXTS) })
      .select(BOARD_TEXTS)
      .lean(),
    db.Sprint.find({ goal: matching }).select("goal").lean(),
  ]);
  return new Set([
    ...uploadIdsIn(
      ...tasks.flatMap(textsOfTask),
      ...comments.map((comment) => comment.body),
      ...messages.map((message) => message.content),
      ...boards.map((board) => JSON.stringify(board)),
      ...sprints.map((sprint) => sprint.goal)
    ),
    ...messages.flatMap((message) => (message.attachments ?? []).map((attachment: { fileId: string }) => attachment.fileId.toLowerCase())),
  ]);
}

/**
 * Called after the row that quoted these files is gone: each one this board holds is removed unless
 * something else in the organisation still names it. Never throws, so a delete is not undone by it.
 */
export async function releaseUploads(db: ScopedDb, project: string, ids: string[]): Promise<void> {
  const uploads = organisationUploads(db);
  if (!uploads || ids.length === 0) return;
  try {
    const wanted = ids.slice(0, MOST_FILES_PER_DELETE);
    const held = await uploads.ofProject(wanted.map((id) => new mongoose.Types.ObjectId(id)), project);
    if (held.length === 0) return;
    const kept = await namedElsewhere(db, held.map((file) => String(file._id)));
    for (const file of held) {
      if (kept.has(String(file._id))) continue;
      try {
        await uploads.discard(file._id);
      } catch (error) {
        console.error(`Uploaded file ${file._id} of board ${project} could not be released: ${error instanceof Error ? error.message : error}`);
      }
    }
  } catch (error) {
    console.error(`Uploaded files of a deleted row on board ${project} could not be released: ${error instanceof Error ? error.message : error}`);
  }
}

export async function releaseProjectUploads(db: ScopedDb, project: string): Promise<void> {
  try {
    await organisationUploads(db)?.discardProject(project);
  } catch (error) {
    console.error(`Uploaded files of a deleted board could not be released: ${error instanceof Error ? error.message : error}`);
  }
}
