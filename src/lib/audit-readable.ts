import { CONNECTOR_FIELD_LABELS } from "@/ee/connectors";

// What a stored setting path is called where a person reads it: the audit logs, never the key itself
export const SETTING_LABELS: Record<string, string> = {
  name: "Name",
  description: "Description",
  icon: "Icon",
  repositoryUrl: "Repository",
  deploymentEnvironment: "Deployment Environment",
  triageMode: "AI Triage",
  doneWindowDays: "Done Tasks on the Board (days, 0 is all)",
  gitlabHost: "GitLab Host",
  ...CONNECTOR_FIELD_LABELS,
  "worker.enabled": "Workers",
  "worker.lockedByInstance": "Workers Locked by an Admin",
  "pm.enabled": "PM Agent",
  "pm.lockedByInstance": "PM Agent Locked by an Admin",
  "pm.model": "PM Model",
  "pm.contextNotes": "PM Project Context",
  "pm.autonomy.dailyReview": "PM Scheduled Review",
  "pm.autonomy.reviewHour": "PM First Review At",
  "pm.autonomy.reviewIntervalHours": "PM Review Every (hours)",
  "pm.autonomy.timezone": "PM Timezone",
  "pm.autonomy.handleNeedsHumanReview": 'PM Reviews "Needs human review"',
};

// A whole subtree written at once, which older rows name by its root alone ("Changed: pm")
const ROOT_LABELS: Record<string, string> = {
  pm: "PM Agent Settings",
  worker: "Worker Settings",
  columns: "Columns",
  columnRules: "Column Rules",
  categories: "Categories",
  customFields: "Task Fields",
  notificationChannels: "Team Channels",
  webhooks: "Webhooks",
  repositories: "Repositories",
};

const INSTANCE_SETTING_LABELS: Record<string, string> = {
  aiModel: "AI Model",
  openrouterKey: "OpenRouter Key",
};

const own = (labels: Record<string, string>, key: string) =>
  Object.hasOwn(labels, key) ? labels[key] : undefined;

function words(key: string): string {
  const spaced = key
    .split(".")
    .pop()!
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return spaced.replace(/(^| )[a-z]/g, (c) => c.toUpperCase());
}

export function settingLabel(key: string): string {
  return own(SETTING_LABELS, key) ?? own(ROOT_LABELS, key) ?? own(INSTANCE_SETTING_LABELS, key) ?? words(key);
}

/** "Changed: pm.enabled, pm.model" as "Changed: PM Agent, PM Model" */
export function changedLine(keys: string[]): string {
  return `Changed: ${keys.map(settingLabel).join(", ")}`;
}

const FROM_ADMIN_CONSOLE = /^instance admin: (.+)$/;
const ADMIN_CONSOLE_LABELS: Record<string, string> = {
  enabled: SETTING_LABELS["pm.enabled"],
  lockedByInstance: SETTING_LABELS["pm.lockedByInstance"],
  model: SETTING_LABELS["pm.model"],
  dailyTurnCap: "PM Turns per Day",
};

/** "instance admin: enabled=true, model=x", as the console wrote it, in the lines it writes today */
function adminConsoleLines(settings: string): string | null {
  const lines = settings.split(", ").map((part) => {
    const [, key, value] = /^([A-Za-z]+)=(.*)$/.exec(part) ?? [];
    const label = key && own(ADMIN_CONSOLE_LABELS, key);
    if (!label) return null;
    if (value === "true" || value === "false") return `${label}: ${value === "true" ? "on" : "off"}`;
    return `${label}: ${value === "" || (key === "dailyTurnCap" && value === "0") ? "default" : value}`;
  });
  return lines.includes(null) ? null : ["Admin console", ...lines].join("\n");
}

const CHANGED = /^Changed: (.+)$/;
const KEY = /^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)*$/;

/**
 * One line of a stored audit entry as a person reads it. Rows written before the labels existed
 * name their settings by path; the path is replaced by its label and anything else is left alone.
 */
export function readableAuditLine(line: string): string {
  const fromConsole = FROM_ADMIN_CONSOLE.exec(line);
  if (fromConsole) return adminConsoleLines(fromConsole[1]) ?? line;
  const changed = CHANGED.exec(line);
  if (changed) {
    const keys = changed[1].split(",").map((k) => k.trim());
    if (keys.every((k) => KEY.test(k))) return changedLine(keys);
    return line;
  }
  return line
    .split(", ")
    .map((part) => {
      const pair = /^([a-z][A-Za-z0-9.]*): (.*)$/.exec(part);
      return pair && (own(INSTANCE_SETTING_LABELS, pair[1]) || own(SETTING_LABELS, pair[1]))
        ? `${settingLabel(pair[1])}: ${pair[2]}`
        : part;
    })
    .join(", ");
}
