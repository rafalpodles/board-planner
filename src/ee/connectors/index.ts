// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import { coda } from "./coda/definition";
import { jira } from "./jira/definition";
import { fieldsOfKind, type Connector } from "./contract";

export const CONNECTORS: readonly Connector[] = [coda, jira];

export const CONNECTOR_FIELDS: readonly string[] = CONNECTORS.flatMap((connector) => connector.fields.map((field) => field.name));

export const CONNECTOR_SECRETS: readonly string[] = CONNECTORS.flatMap((connector) =>
  fieldsOfKind(connector, "secret").map((field) => field.name)
);

export const CONNECTOR_HOSTS: readonly string[] = CONNECTORS.flatMap((connector) =>
  fieldsOfKind(connector, "host").map((field) => field.name)
);

export const CONNECTOR_MAPS: readonly string[] = CONNECTORS.flatMap((connector) =>
  fieldsOfKind(connector, "map").map((field) => field.name)
);

export const CONNECTOR_HOST_MAPS: readonly { host: string; map: string }[] = CONNECTORS.flatMap((connector) =>
  fieldsOfKind(connector, "map").map(({ host, name }) => ({ host, map: name }))
);

export const CONNECTOR_HOST_SECRETS = CONNECTORS.flatMap((connector) =>
  fieldsOfKind(connector, "secret").map((secret) => ({
    host: secret.host,
    token: secret.name,
    label: connector.shortName,
    fallback: fieldsOfKind(connector, "host").find((field) => field.name === secret.host)?.fallback ?? "",
  }))
);

export const CONNECTOR_FIELD_LABELS: Record<string, string> = Object.fromEntries(
  CONNECTORS.flatMap((connector) =>
    connector.fields
      .filter((field) => field.kind !== "secret")
      .map((field) => [field.name, `${connector.shortName} ${field.label}`])
  )
);

export const CONNECTOR_SECRET_LABELS: Record<string, string> = Object.fromEntries(
  CONNECTORS.flatMap((connector) =>
    fieldsOfKind(connector, "secret").map((field) => [field.name, `${connector.shortName} token`])
  )
);

export const CONNECTOR_STAMPS: readonly { field: string; since: string }[] = CONNECTORS.flatMap((connector) =>
  fieldsOfKind(connector, "text").flatMap(({ name, since }) => (since ? [{ field: name, since }] : []))
);

export function connectorSchemaFields(): Record<string, object> {
  return Object.fromEntries([
    ...CONNECTOR_STAMPS.map(({ since }) => [since, { type: Date, default: null }]),
    ...CONNECTORS.flatMap((connector) =>
      connector.fields.map((field) => {
        if (field.kind === "map") return [field.name, { type: Object, default: {} }];
        if (field.kind === "secret") return [field.name, { type: String, default: "" }];
        return [field.name, { type: String, default: field.kind === "host" ? field.fallback : "", trim: true }];
      })
    ),
  ]);
}
