import { requireEntitlement, withProjectPermission } from "@/lib/middleware";
import { jira } from "@/ee/connectors/jira/definition";
import { syncProjectWithJira } from "@/ee/connectors/jira/sync";

export const POST = withProjectPermission(
  "integration.manage",
  requireEntitlement(jira.feature, async (_request, { params, db }) => syncProjectWithJira(db, (await params).projectId))
);
