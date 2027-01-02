import { CONNECTOR_FIELDS } from "@/ee/connectors";
import type { Permission } from "@/lib/permissions";

const INTEGRATION_FIELDS = new Set([
  "repositoryUrl",
  "githubToken",
  "deploymentEnvironment",
  "gitlabHost",
  "gitlabToken",
  ...CONNECTOR_FIELDS,
  "additionalRepositories",
]);

export function permissionForProjectField(field: string): Permission {
  if (INTEGRATION_FIELDS.has(field)) return "integration.manage";
  if (field === "worker") return "worker.manage";
  if (field === "pm") return "pm.manage";
  if (field === "doneWindowDays" || field === "columnRules" || field === "columnRulesBefore") return "column.manage";
  return "project.settings";
}
