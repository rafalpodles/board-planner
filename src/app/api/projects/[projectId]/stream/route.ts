import { boardStream } from "@/lib/board-stream";
import { stillPermitted, withProjectPermission } from "@/lib/middleware";

export const GET = withProjectPermission("project.read", async (request, { params, user, db }) => {
  const { projectId } = await params;
  return boardStream(db, projectId, user, () => stillPermitted(request, projectId, "project.read"));
});
