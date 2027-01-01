import { requireEntitlement, withProjectPermission } from "@/lib/middleware";
import { coda } from "@/ee/connectors/coda/definition";
import { syncProjectToCoda } from "@/ee/connectors/coda/sync";

export const POST = withProjectPermission(
  "integration.manage",
  requireEntitlement(coda.feature, async (_request, { params, db }) => syncProjectToCoda(db, (await params).projectId))
);
