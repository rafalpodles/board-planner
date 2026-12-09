import type { Permission } from "@/lib/permissions";

const INTEGRATION_FIELDS = new Set([
  "repositoryUrl",
  "githubToken",
  "deploymentEnvironment",
  "gitlabHost",
  "gitlabToken",
  "codaHost",
  "codaDocId",
  "codaTableId",
  "codaToken",
  "additionalRepositories",
]);

export function permissionForProjectField(field: string): Permission {
  if (INTEGRATION_FIELDS.has(field)) return "integration.manage";
  if (field === "worker") return "worker.manage";
  if (field === "pm") return "pm.manage";
  if (field === "doneWindowDays") return "column.manage";
  return "project.settings";
}
