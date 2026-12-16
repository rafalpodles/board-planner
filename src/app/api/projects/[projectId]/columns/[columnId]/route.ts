import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { renameColumn } from "@/lib/board-config/columns";
import { respond } from "@/lib/board-config/respond";

export const PATCH = withProjectPermission("column.manage", async (request, { params, user, db }) => {
  const { projectId, columnId } = await params;
  await connectDB();

  const body = (await request.json().catch(() => null)) as { label?: unknown } | null;
  return respond(await renameColumn(db, projectId, user, columnId, body?.label));
});
