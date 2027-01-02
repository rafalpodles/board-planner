import { Types } from "mongoose";
import { ProjectAuditAction } from "@/types";
import type { ScopedDb } from "@/lib/db-scope";
import { onOneLine } from "@/lib/unseen-characters";

// Only the lines passed as lines are stored as lines; the view renders nothing else on more than one. A name somebody
// typed is one line, whatever it carries: a newline would print as a settings line of its own
export async function logProjectAudit(
  db: ScopedDb,
  projectId: Types.ObjectId | string,
  userId: Types.ObjectId | string,
  action: ProjectAuditAction,
  detail?: string | string[]
): Promise<void> {
  try {
    const lines = (Array.isArray(detail) ? detail : [detail ?? ""]).map(onOneLine).filter(Boolean);
    await db.ProjectAuditLog.create({
      project: projectId,
      user: userId,
      action,
      detail: lines.join("\n"),
      ...(Array.isArray(detail) ? { lines } : {}),
    });
  } catch {
    console.warn("Failed to log project audit");
  }
}
