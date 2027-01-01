// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import { isAllowedMcpServerUrl } from "@/lib/url-validation";
import { CONNECTORS } from "./index";
import { normaliseHost, usesConnector, type Connector } from "./contract";

const MAX_MAP_ENTRIES = 200;
const MAP_ID = /^[\w:-]{1,100}$/;

function isIdMap(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= MAX_MAP_ENTRIES &&
    entries.every(([from, to]) => MAP_ID.test(from) && typeof to === "string" && MAP_ID.test(to))
  );
}

export function connectorsUsedBy(updates: Record<string, unknown>, connectors = CONNECTORS): Connector[] {
  return connectors.filter((connector) => usesConnector(connector, updates));
}

/** Settles each connector field of a project update in place; answers what is wrong with the first bad one */
export function settleConnectorUpdates(updates: Record<string, unknown>, connectors = CONNECTORS): string | null {
  for (const field of connectors.flatMap((connector) => connector.fields)) {
    const value = updates[field.name];
    if (value === undefined) continue;
    if (field.kind === "map") {
      if (value !== "" && !isIdMap(value)) return `${field.name} must map one id to another`;
      updates[field.name] = value === "" ? {} : value;
      continue;
    }
    if (typeof value !== "string") return `${field.name} must be a string`;
    if (field.kind !== "host") continue;
    const host = normaliseHost(value);
    if (host && !isAllowedMcpServerUrl(host)) return `${field.name} must be a public https URL`;
    updates[field.name] = host || field.fallback;
  }
  return null;
}
