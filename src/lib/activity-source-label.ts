import type { ShownActivitySource } from "@/types";

const LABELS: Record<ShownActivitySource, string> = {
  "web-ui": "Web",
  "pm-agent": "PM Agent",
  "ai-triage": "AI Triage",
  worker: "Worker",
  mcp: "MCP",
  api: "API",
  import: "Import",
  sync: "Sync",
  system: "System",
  legacy: "Legacy",
};

const HUMAN: ReadonlySet<ShownActivitySource> = new Set(["web-ui", "legacy"]);

export function sourceOf(source: string | undefined): ShownActivitySource {
  return source && Object.hasOwn(LABELS, source) ? (source as ShownActivitySource) : "legacy";
}

export function sourceLabel(source: ShownActivitySource): string {
  return LABELS[source];
}

export function isMachineSource(source: ShownActivitySource): boolean {
  return !HUMAN.has(source);
}

export function sourceTitle(source: ShownActivitySource, detail?: string): string {
  switch (source) {
    case "web-ui":
      return "Through the web app";
    case "pm-agent":
      return detail ? `By the PM agent (${detail})` : "By the PM agent";
    case "ai-triage":
      return "By AI triage, from a suggestion on a new task";
    case "worker":
      return detail ? `By the worker ${detail}` : "By a worker";
    case "mcp":
      return detail ? `Through MCP: ${detail}` : "Through MCP";
    case "api":
      return detail ? `Through the API: ${detail}` : "Through the API";
    case "import":
      return "By an import";
    case "sync":
      return detail ? `By the sync with ${detail}` : "By a sync with another tracker";
    case "system":
      return "By Board Planner itself, with nobody acting";
    case "legacy":
      return "Recorded before Board Planner kept where entries came from";
  }
}
