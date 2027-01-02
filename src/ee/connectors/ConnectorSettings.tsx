// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
"use client";

import { useState, type ReactNode } from "react";
import { useApi } from "@/hooks/use-api";
import { useDraft } from "@/hooks/use-draft";
import { useEntitlement, type EntitlementState } from "@/hooks/use-entitlement";
import { useToast } from "@/components/ui/Toast";
import { Button } from "@/components/ui/Button";
import { ProUpsell } from "@/components/ui/ProUpsell";
import { useDirtyGroup } from "@/components/settings/settings-context";
import type { ApiProject } from "@/types";
import { clearedSettings, emptyValue, isConfigured, type Connector, type ConnectorField, type ConnectorValue } from "./contract";

export type ConnectorValues = Record<string, ConnectorValue>;
type ConnectorDraft = ReturnType<typeof useDraft<ConnectorValues>>;

export interface ConnectorHost {
  project: ApiProject;
  replaceAndReturn: (payload: ConnectorValues) => Promise<ApiProject>;
  fail: (err: unknown, fallback: string) => void;
}

export interface ConnectorSettings {
  connector: Connector;
  draft: ConnectorDraft;
  plan: EntitlementState;
  syncing: boolean;
  setSyncing: (syncing: boolean) => void;
}

export interface ConnectorPanelProps {
  projectId: string;
  project: ApiProject;
  replaceProject: (next: ApiProject) => void;
  fail: (err: unknown, fallback: string) => void;
}

const shown = (project: ApiProject) => project as unknown as Record<string, unknown>;

// A secret is never sent back, so its box starts empty whatever is stored
function valuesOf(connector: Connector, project: ApiProject): ConnectorValues {
  return Object.fromEntries(
    connector.fields.map((field) => [
      field.name,
      field.kind === "secret" ? "" : ((shown(project)[field.name] as ConnectorValue) || emptyValue(field)),
    ])
  );
}

function payloadOf(connector: Connector, values: ConnectorValues): ConnectorValues {
  return Object.fromEntries(
    connector.fields.flatMap((field) => {
      const value = values[field.name];
      const settled = typeof value === "string" ? value.trim() : value;
      return field.kind === "secret" && !settled ? [] : [[field.name, settled]];
    })
  );
}

/**
 * Owned by the integrations section, so an unsaved edit and a sync in flight survive switching to
 * another integration, and the plan is read once rather than on every expand.
 */
export function useConnectorSettings(connector: Connector, { project, replaceAndReturn, fail }: ConnectorHost): ConnectorSettings {
  const { toast } = useToast();
  const draft = useDraft<ConnectorValues>(valuesOf(connector, project));
  const plan = useEntitlement(connector.feature);
  const [syncing, setSyncing] = useState(false);

  useDirtyGroup(
    {
      id: `integrations-${connector.id}`,
      section: "integrations",
      label: `Integrations · ${connector.shortName}`,
      count: draft.count,
    },
    {
      save: async () => {
        try {
          draft.commit(valuesOf(connector, await replaceAndReturn(payloadOf(connector, draft.value))));
          toast(`${connector.shortName} settings saved`, "success");
        } catch (err) {
          fail(err, `Failed to save the ${connector.shortName} settings`);
        }
      },
      discard: draft.discard,
    }
  );

  return { connector, draft, plan, syncing, setSyncing };
}

export function ConnectorPanel({
  settings,
  children,
  ...host
}: ConnectorPanelProps & { settings: ConnectorSettings; children: (disconnect: ReactNode) => ReactNode }) {
  const { connector, plan } = settings;
  if (plan.loading) {
    return (
      <p role="status" className="text-body text-text-muted">
        Checking this instance&apos;s plan…
      </p>
    );
  }
  if (plan.error) {
    return (
      <p role="alert" className="text-body text-danger">
        Couldn&apos;t check this instance&apos;s plan. Reload the page to try again.
      </p>
    );
  }
  const disconnect = isConfigured(connector, host.project) ? <Disconnect settings={settings} {...host} /> : null;
  if (plan.entitled) return <>{children(disconnect)}</>;
  return (
    <>
      <ProUpsell title={`${connector.shortName} Sync`}>{connector.upsell}</ProUpsell>
      {disconnect && (
        <>
          <p className="text-body text-text-muted">These settings are kept for when this instance has Pro.</p>
          <KeptSettings connector={connector} project={host.project} />
          <div className="flex flex-wrap gap-2">{disconnect}</div>
        </>
      )}
    </>
  );
}

function keptValue(field: ConnectorField, project: ApiProject): string {
  const stored = shown(project);
  if (field.kind === "secret") return stored[`${field.name}Set`] ? "Set" : "Not set";
  if (field.kind === "map") return Object.keys((stored[field.name] as object) ?? {}).length > 0 ? "Set" : "Not set";
  return String(stored[field.name] || emptyValue(field) || "-");
}

function KeptSettings({ connector, project }: { connector: Connector; project: ApiProject }) {
  return (
    <dl className="divide-y divide-border rounded-control border border-border text-body" data-testid={`${connector.id}-kept`}>
      {connector.fields.map((field) => (
        <div key={field.name} className="flex gap-4 px-4 py-2">
          <dt className="w-24 shrink-0 text-text-muted sm:w-48">{field.label}</dt>
          <dd className="min-w-0 break-words">{keptValue(field, project)}</dd>
        </div>
      ))}
    </dl>
  );
}

function Disconnect({ settings, projectId, replaceProject, fail }: ConnectorPanelProps & { settings: ConnectorSettings }) {
  const api = useApi();
  const { toast } = useToast();
  const { connector, draft } = settings;
  return (
    <Button
      size="sm"
      variant="secondary"
      onClick={async () => {
        try {
          replaceProject(await api.put(`/api/projects/${projectId}`, clearedSettings(connector)));
          draft.commit(clearedSettings(connector));
          toast(`${connector.shortName} disconnected`, "success");
        } catch (err) {
          fail(err, `Failed to disconnect ${connector.shortName}`);
        }
      }}
    >
      Disconnect
    </Button>
  );
}
