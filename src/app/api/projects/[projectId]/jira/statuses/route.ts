import { requireEntitlement, withProjectPermission } from "@/lib/middleware";
import { jira } from "@/ee/connectors/jira/definition";
import { jiraStatusChoices } from "@/ee/connectors/jira/sync";

export const GET = withProjectPermission(
  "integration.manage",
  requireEntitlement(jira.feature, async (_request, { params, db }) => jiraStatusChoices(db, (await params).projectId))
);
