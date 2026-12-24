// What a stored setting path is called where a person reads it: the audit logs, never the key itself
export const SETTING_LABELS: Record<string, string> = {
  name: "Name",
  description: "Description",
  icon: "Icon",
  repositoryUrl: "Repository",
  deploymentEnvironment: "Deployment environment",
  triageMode: "AI triage",
  doneWindowDays: "Done tasks on the board (days, 0 is all)",
  gitlabHost: "GitLab host",
  codaHost: "Coda host",
  codaDocId: "Coda doc",
  codaTableId: "Coda table",
  "worker.enabled": "Workers",
  "worker.lockedByInstance": "Workers locked by an admin",
  "pm.enabled": "PM agent",
  "pm.lockedByInstance": "PM agent locked by an admin",
  "pm.model": "PM model",
  "pm.contextNotes": "PM project context",
  "pm.autonomy.dailyReview": "PM scheduled review",
  "pm.autonomy.reviewHour": "PM first review at",
  "pm.autonomy.reviewIntervalHours": "PM review every (hours)",
  "pm.autonomy.timezone": "PM timezone",
  "pm.autonomy.handleNeedsHumanReview": 'PM reviews "Needs human review"',
};

// A whole subtree written at once, which older rows name by its root alone ("Changed: pm")
const ROOT_LABELS: Record<string, string> = {
  pm: "PM agent settings",
  worker: "Worker settings",
  columns: "Columns",
  categories: "Categories",
  customFields: "Task fields",
  notificationChannels: "Team channels",
  webhooks: "Webhooks",
  repositories: "Repositories",
};

const INSTANCE_SETTING_LABELS: Record<string, string> = {
  aiModel: "AI model",
  openrouterKey: "OpenRouter key",
};

const own = (labels: Record<string, string>, key: string) =>
  Object.hasOwn(labels, key) ? labels[key] : undefined;

function words(key: string): string {
  const spaced = key
    .split(".")
    .pop()!
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function settingLabel(key: string): string {
  return own(SETTING_LABELS, key) ?? own(ROOT_LABELS, key) ?? own(INSTANCE_SETTING_LABELS, key) ?? words(key);
}

/** "Changed: pm.enabled, pm.model" as "Changed: PM agent, PM model" */
export function changedLine(keys: string[]): string {
  return `Changed: ${keys.map(settingLabel).join(", ")}`;
}

const CHANGED = /^Changed: (.+)$/;
const KEY = /^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)*$/;

/**
 * One line of a stored audit entry as a person reads it. Rows written before the labels existed
 * name their settings by path; the path is replaced by its label and anything else is left alone.
 */
export function readableAuditLine(line: string): string {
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
