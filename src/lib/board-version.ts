import type { ScopedDb } from "./db-scope";
import type { ITask } from "@/types";

type ProjectId = ITask["project"] | string;

/**
 * Says that what a board shows has changed, for the server processes watching it (board-watch.ts).
 * Called after the write has landed, once per request or batch. Never throws: the write it speaks
 * for is done, and a board that is not told finds out at its next poll.
 */
export async function raiseBoardVersion(db: ScopedDb, projects: ProjectId | ProjectId[]): Promise<void> {
  const ids = (Array.isArray(projects) ? projects : [projects]).map((project) => String(typeof project === "string" ? project : project._id));
  if (ids.length === 0) return;
  try {
    await db.Project.updateMany({ _id: { $in: ids } }, { $inc: { boardVersion: 1 } }, { timestamps: false });
  } catch (err) {
    console.error(`Could not tell open boards that project ${ids.join(", ")} changed:`, err);
  }
}
