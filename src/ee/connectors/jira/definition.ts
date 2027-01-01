// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import type { Connector } from "../contract";

/** The name a Jira export file is imported under too, so both meet on the same task */
export const JIRA_SOURCE = "Jira";

export const jira: Connector = {
  id: "jira",
  feature: "integrations.jira",
  brand: "jira",
  name: "Jira",
  shortName: "Jira",
  blurb: "Keep this board in step with a Jira Cloud project",
  upsell: "Keeping this board in step with a Jira project is part of Board Planner Pro. Importing a Jira export file is free.",
  fields: [
    { kind: "host", name: "jiraHost", label: "Site", fallback: "" },
    { kind: "text", name: "jiraEmail", label: "Account E-Mail" },
    { kind: "text", name: "jiraProjectKey", label: "Project Key" },
    { kind: "text", name: "jiraIssueType", label: "New Issue Type", since: "jiraIssueTypeSince" },
    { kind: "map", name: "jiraStatuses", label: "Status Mapping", host: "jiraHost" },
    { kind: "secret", name: "jiraToken", label: "API Token", host: "jiraHost" },
  ],
  target: "jiraProjectKey",
  required: ["jiraHost", "jiraEmail", "jiraProjectKey", "jiraToken"],
  match: { by: "external-ref", source: JIRA_SOURCE },
};
