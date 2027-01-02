// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
"use client";

import type { ReactNode } from "react";
import { useApi } from "@/hooks/use-api";
import { clearsStoredToken } from "@/lib/host-bound-secrets";
import { useToast } from "@/components/ui/Toast";
import { Input } from "@/components/ui/Input";
import { Button } from "@/components/ui/Button";
import type { ApiProject } from "@/types";
import {
  ConnectorPanel,
  useConnectorSettings,
  type ConnectorHost,
  type ConnectorPanelProps,
  type ConnectorSettings,
} from "../ConnectorSettings";
import { CODA_COLUMNS, CODA_KEY_COLUMN } from "./columns";
import { CODA_DEFAULT_HOST, coda as connector } from "./definition";

export function useCodaSettings(host: ConnectorHost): ConnectorSettings {
  return useConnectorSettings(connector, host);
}

export function CodaPanel({ coda, ...props }: ConnectorPanelProps & { coda: ConnectorSettings }) {
  return (
    <ConnectorPanel {...props} settings={coda}>
      {(disconnect) => (
        <CodaForm projectId={props.projectId} project={props.project} coda={coda} fail={props.fail} disconnect={disconnect} />
      )}
    </ConnectorPanel>
  );
}

function CodaForm({
  projectId,
  project,
  coda,
  fail,
  disconnect,
}: {
  projectId: string;
  project: ApiProject;
  coda: ConnectorSettings;
  fail: (err: unknown, fallback: string) => void;
  disconnect: ReactNode;
}) {
  const api = useApi();
  const { toast } = useToast();
  const { draft, syncing, setSyncing } = coda;
  const text = (name: string) => String(draft.value[name]);
  return (
    <>
      <p className="text-sm text-text-muted">
        Mirrors this board into a Superhuman Docs (formerly Coda) table. One-way: nothing is written back to this board.
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input
          label="Doc ID"
          value={text("codaDocId")}
          dirty={draft.isDirty("codaDocId")}
          onChange={(e) => draft.set("codaDocId", e.target.value)}
          placeholder="from the doc URL, e.g. dNc_5Xy0abc"
        />
        <Input
          label="Table ID or Name"
          value={text("codaTableId")}
          dirty={draft.isDirty("codaTableId")}
          onChange={(e) => draft.set("codaTableId", e.target.value)}
          placeholder="grid-abc123 or Tasks"
        />
      </div>
      <Input
        label="Host"
        value={text("codaHost")}
        dirty={draft.isDirty("codaHost")}
        onChange={(e) => draft.set("codaHost", e.target.value)}
        placeholder={CODA_DEFAULT_HOST}
      />
      {project.codaTokenSet &&
        clearsStoredToken(text("codaHost"), String(draft.baseline.codaHost), text("codaToken"), CODA_DEFAULT_HOST) && (
          <p className="text-sm text-warning">
            The stored token was issued for the old host. Saving a new host clears it: enter the token for the new
            host below, or it will have to be re-entered before the next sync.
          </p>
        )}
      <Input
        label="API Token"
        type="password"
        value={text("codaToken")}
        dirty={draft.isDirty("codaToken")}
        onChange={(e) => draft.set("codaToken", e.target.value)}
        placeholder={project.codaTokenSet ? "Set. Enter a new token to replace" : "Superhuman Docs API token"}
      />
      <p className="text-xs text-text-muted">
        The table must already have these columns: {CODA_COLUMNS.join(", ")}. Rows are matched on {CODA_KEY_COLUMN}, so
        syncing twice updates instead of duplicating.
      </p>
      <div className="flex flex-wrap gap-2">
        {project.codaTokenSet && project.codaDocId && project.codaTableId && (
          <Button
            size="sm"
            variant="secondary"
            disabled={syncing}
            onClick={async () => {
              setSyncing(true);
              try {
                const result = await api.post(`/api/projects/${projectId}/coda/sync`, {}, { relayed: true });
                toast(
                  result.allApplied
                    ? `Synced ${result.tasksPushed} tasks to Superhuman Docs`
                    : `Sent ${result.tasksPushed} tasks; Superhuman Docs is still applying them`,
                  result.allApplied ? "success" : "info"
                );
              } catch (err) {
                fail(err, "Superhuman Docs sync failed");
              } finally {
                setSyncing(false);
              }
            }}
          >
            {syncing ? "Syncing…" : "Sync Tasks Now"}
          </Button>
        )}
        {disconnect}
      </div>
    </>
  );
}
