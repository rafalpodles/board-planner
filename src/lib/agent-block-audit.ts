import type { ApiAgentBlock, InstanceAuditAction } from "@/types";
import { CAPABILITIES, gateKindByKey, providerLabel } from "./agent-kinds";

const capabilityLabel = (value: string) => CAPABILITIES.find((c) => c.value === value)?.label ?? value;
const modelName = (value: string) => value || "the machine's default";

const moved = (what: string, from: string, to: string) => (from === to ? [] : [`${what}: ${from} → ${to}`]);

/** What the audit log says of a save. A prompt, a description or a gate's setting is named, never quoted. */
export function blockChanges(before: ApiAgentBlock, after: ApiAgentBlock): string[] {
  const params = new Set([...Object.keys(before.params), ...Object.keys(after.params)]);
  const labels = gateKindByKey(after.gateKind)?.params ?? [];
  return [
    ...(before.name === after.name ? [] : [`Renamed from ${before.name}`]),
    ...(before.description === after.description ? [] : ["Description changed"]),
    ...(before.prompt === after.prompt ? [] : ["Prompt changed"]),
    ...moved("What it may touch", capabilityLabel(before.capability), capabilityLabel(after.capability)),
    ...moved("Runs on", providerLabel(before.provider), providerLabel(after.provider)),
    ...moved("Model", modelName(before.model), modelName(after.model)),
    ...moved("Fallback model", before.fallbackModel || "none", after.fallbackModel || "none"),
    ...[...params]
      .filter((key) => (before.params[key] ?? "") !== (after.params[key] ?? ""))
      .map((key) => `${labels.find((param) => param.key === key)?.label ?? key} changed`),
  ];
}

/** What a gate or step was set to when it was added or deleted */
export function blockSetup(block: ApiAgentBlock): string {
  if (block.kind === "gate") return gateKindByKey(block.gateKind)?.name ?? "";
  return [capabilityLabel(block.capability), providerLabel(block.provider), block.model].filter(Boolean).join(", ");
}

const ACTIONS = {
  gate: { created: "gate_created", updated: "gate_updated", deleted: "gate_deleted" },
  step: { created: "step_created", updated: "step_updated", deleted: "step_deleted" },
} as const satisfies Record<ApiAgentBlock["kind"], Record<string, InstanceAuditAction>>;

export const blockAction = (kind: ApiAgentBlock["kind"], what: "created" | "updated" | "deleted") => ACTIONS[kind][what];
