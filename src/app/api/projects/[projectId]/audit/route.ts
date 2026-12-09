import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { auditList } from "@/lib/audit-routes";

export const GET = withProjectPermission("audit.read", async (request, { params, db }) => {
  const { projectId } = await params;
  await connectDB();
  return auditList(db, request, { projectId });
});
