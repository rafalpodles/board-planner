import type { Types } from "mongoose";
import type { DataMigration } from "@/lib/migrations";
import type { ScopedDb } from "@/lib/db-scope";
import { organisationUploads } from "@/lib/upload-ownership";

type HasProject = { project?: Types.ObjectId | null };

async function projectsReferencing(db: ScopedDb, fileId: string): Promise<Set<string>> {
  const reference = `/api/uploads/${fileId}`;
  const found = new Set<string>();
  const add = (rows: HasProject[]) => rows.forEach((row) => row.project && found.add(String(row.project)));

  add(await db.PmMessage.find({ "attachments.fileId": fileId }).select("project").lean<HasProject[]>());
  add(
    await db.Task.find({ $or: [{ description: { $regex: reference } }, { "checklist.text": { $regex: reference } }] })
      .select("project")
      .lean<HasProject[]>()
  );
  const comments = await db.Comment.find({ body: { $regex: reference } }).select("task").lean<{ task?: Types.ObjectId }[]>();
  const taskIds = comments.flatMap((comment) => (comment.task ? [comment.task] : []));
  if (taskIds.length > 0) add(await db.Task.find({ _id: { $in: taskIds } }).select("project").lean<HasProject[]>());
  return found;
}

export const uploadProjects: DataMigration = {
  id: "0004-upload-projects",
  phase: "after",
  async up(db) {
    const uploads = organisationUploads(db);
    if (!uploads) throw new Error("no database connection for the uploads bucket");
    const counts = { stamped: 0, unreferenced: 0, ambiguous: 0 };
    for (const file of await uploads.unstamped()) {
      const projects = await projectsReferencing(db, String(file._id));
      if (projects.size === 0) {
        console.log(`Migration 0004-upload-projects: file ${file._id} is referenced from nothing, left unstamped`);
        counts.unreferenced += 1;
        continue;
      }
      if (projects.size > 1) {
        console.log(`Migration 0004-upload-projects: file ${file._id} is referenced from ${[...projects].join(", ")}, left unstamped`);
        counts.ambiguous += 1;
        continue;
      }
      const [project] = projects;
      if (await uploads.stamp(file._id, project)) counts.stamped += 1;
    }
    return counts;
  },
};
