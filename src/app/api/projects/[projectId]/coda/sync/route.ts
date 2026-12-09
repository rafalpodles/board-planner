import { requireEntitlement, withProjectPermission } from "@/lib/middleware";
import { syncProjectToCoda } from "@/ee/connectors/coda/sync";

export const POST = withProjectPermission("integration.manage", 
  requireEntitlement("integrations.coda", async (_request, { params, db }) => syncProjectToCoda(db, (await params).projectId))
);
