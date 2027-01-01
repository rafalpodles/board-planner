// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import type { ScopedDb } from "@/lib/db-scope";
import { isAllowedMcpServerUrl } from "@/lib/url-validation";
import { CONNECTORS, CONNECTOR_STAMPS } from "./index";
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

/** Notes when a setting was first filled in; changing it from one value to another keeps the time */
export function stampConnectorUpdates(updates: Record<string, unknown>, before: Record<string, unknown> | null, stamps = CONNECTOR_STAMPS): void {
  for (const { field, since } of stamps) {
    if (updates[field] === undefined) continue;
    if (!String(updates[field]).trim()) updates[since] = null;
    else if (!before?.[field] || !before[since]) updates[since] = new Date();
  }
}

/** A board pointed elsewhere, or disconnected, starts over: nothing runs by itself until somebody has looked at it and synced */
export async function forgetWhereItWas(
  db: ScopedDb,
  projectId: string,
  updates: Record<string, unknown>,
  before: Record<string, unknown>,
  connectors = CONNECTORS
): Promise<void> {
  for (const { target, fields, match } of connectors) {
    if (match.by !== "external-ref") continue;
    const places = [target, ...fields.filter(({ kind }) => kind === "host").map(({ name }) => name)];
    const moved = places.some((name) => updates[name] !== undefined && updates[name] !== (before[name] ?? ""));
    if (moved) await db.TrackerSync.updateOne({ project: projectId, source: match.source }, { $set: { target: "" } });
  }
}
