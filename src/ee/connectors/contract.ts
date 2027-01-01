// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import type { BrandId } from "@/components/ui/BrandIcon";
import type { FeatureKey } from "@/lib/entitlements";

export type ConnectorId = "coda" | "jira";
export type ConnectorValue = string | Record<string, string>;

interface FieldBase {
  /** The project field it is stored in */
  name: string;
  label: string;
}

/** An address the connector sends its secret to */
export interface HostField extends FieldBase {
  kind: "host";
  fallback: string;
  /** What `fallback` used to be, which boards made back then still store */
  formerFallback?: string;
}

/** Sealed with the organisation's data key, never sent to a client, and dropped when its host moves */
export interface SecretField extends FieldBase {
  kind: "secret";
  host: string;
}

export interface TextField extends FieldBase {
  kind: "text";
  /** The project field that keeps when this one was last filled in from empty */
  since?: string;
}

/** One id to another, such as a status on the other side to a column here */
export interface MapField extends FieldBase {
  kind: "map";
  /** Whose ids it is about; another host has others */
  host: string;
}

export type ConnectorField = HostField | SecretField | TextField | MapField;

/** How a task here is recognised on the other side */
export type ConnectorMatch = { by: "task-key" } | { by: "external-ref"; source: string };

export interface Connector {
  id: ConnectorId;
  /** Its own key, so a plan includes or leaves out one connector without a code change */
  feature: FeatureKey;
  brand: BrandId;
  name: string;
  shortName: string;
  blurb: string;
  upsell: string;
  fields: readonly ConnectorField[];
  /** The field whose value says what the board is connected to */
  target: string;
  /** What has to be filled in before a sync can run */
  required: readonly string[];
  match: ConnectorMatch;
}

type Stored = Record<string, unknown>;

export function fieldsOfKind<K extends ConnectorField["kind"]>(connector: Connector, kind: K) {
  return connector.fields.filter((field): field is Extract<ConnectorField, { kind: K }> => field.kind === kind);
}

export function emptyValue(field: ConnectorField): ConnectorValue {
  if (field.kind === "host") return field.fallback;
  return field.kind === "map" ? {} : "";
}

export function clearedSettings(connector: Connector): Record<string, ConnectorValue> {
  return Object.fromEntries(connector.fields.map((field) => [field.name, emptyValue(field)]));
}

export function normaliseHost(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/\/+$/, "") : "";
}

function isEmpty(value: unknown): boolean {
  return !value || (typeof value === "object" && value !== null && Object.keys(value).length === 0);
}

function isCleared(field: ConnectorField, value: unknown): boolean {
  if (value === undefined || value === null || value === "") return true;
  if (field.kind === "map") return isEmpty(value);
  if (field.kind !== "host") return false;
  const host = normaliseHost(value);
  return host === field.fallback || host === field.formerFallback;
}

/** A write naming the connector's fields for more than emptying them, which is what needs the plan */
export function usesConnector(connector: Connector, updates: Stored): boolean {
  return connector.fields.some((field) => !isCleared(field, updates[field.name]));
}

/** `project` as the API answers it, with a stored secret reduced to `<field>Set` */
export function isConfigured(connector: Connector, project: object): boolean {
  const shown = project as Stored;
  return !!shown[connector.target] || fieldsOfKind(connector, "secret").some((field) => !!shown[`${field.name}Set`]);
}

export function missingSettings(connector: Connector, project: object): string[] {
  const stored = project as Stored;
  return connector.fields
    .filter((field) => connector.required.includes(field.name) && isEmpty(stored[field.name]))
    .map((field) => field.label);
}

export function externalKeyOf(
  connector: Connector,
  project: { key: string },
  task: { taskNumber: number; externalRef?: { source: string; id: string } | null }
): string | null {
  const { match } = connector;
  if (match.by === "task-key") return `${project.key}-${task.taskNumber}`;
  return task.externalRef?.source === match.source ? task.externalRef.id : null;
}
