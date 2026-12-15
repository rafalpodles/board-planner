import { connectDB } from "@/lib/db";
import { withAdmin } from "@/lib/middleware";
import { auditExport } from "@/lib/audit-routes";
import { machineRefusal } from "@/lib/machine-refusal";

export const GET = withAdmin(async (request, { user, db }) => {
  const refused = machineRefusal(user);
  if (refused) return refused;

  await connectDB();
  return auditExport(db, request, { name: "audit-log" });
});
