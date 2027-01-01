// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
"use client";

import { useState } from "react";
import { useApi } from "@/hooks/use-api";
import { useDraft } from "@/hooks/use-draft";
import { useEntitlement, type EntitlementState } from "@/hooks/use-entitlement";
import { CODA_DEFAULT_HOST, clearsStoredToken } from "@/lib/host-bound-secrets";
import { useToast } from "@/components/ui/Toast";
import { Input } from "@/components/ui/Input";
import { Button } from "@/components/ui/Button";
import { ProUpsell } from "@/components/ui/ProUpsell";
import { useDirtyGroup } from "@/components/settings/settings-context";
import { ApiProject } from "@/types";
import { CODA_COLUMNS, CODA_KEY_COLUMN } from "./client";

type CodaDraft = ReturnType<typeof useCodaDraft>;

export interface CodaSettings {
  draft: CodaDraft;
  plan: EntitlementState;
  syncing: boolean;
  setSyncing: (syncing: boolean) => void;
}

const CLEARED = { codaDocId: "", codaTableId: "", codaHost: CODA_DEFAULT_HOST, codaToken: "" };

function useCodaDraft(project: ApiProject) {
  return useDraft({
    codaDocId: project.codaDocId || "",
    codaTableId: project.codaTableId || "",
    codaHost: project.codaHost || CODA_DEFAULT_HOST,
    codaToken: "",
  });
}

/**
 * Owned by the integrations section, so an unsaved edit and a sync in flight survive switching to
 * another integration, and the plan is read once rather than on every expand.
 */
export function useCodaSettings({
  project,
  replaceAndReturn,
  fail,
}: {
  project: ApiProject;
  replaceAndReturn: (payload: Record<string, string>) => Promise<ApiProject>;
  fail: (err: unknown, fallback: string) => void;
}): CodaSettings {
  const { toast } = useToast();
  const coda = useCodaDraft(project);
  const plan = useEntitlement("integrations.coda");
  const [syncing, setSyncing] = useState(false);

  useDirtyGroup(
    {
      id: "integrations-coda",
      section: "integrations",
      label: "Integrations · Superhuman Docs",
      count: coda.count,
    },
    {
      save: async () => {
        try {
          const payload: Record<string, string> = {
            codaDocId: coda.value.codaDocId.trim(),
            codaTableId: coda.value.codaTableId.trim(),
            codaHost: coda.value.codaHost.trim(),
          };
          if (coda.value.codaToken.trim()) payload.codaToken = coda.value.codaToken.trim();
          const updated = await replaceAndReturn(payload);
          coda.commit({
            codaDocId: updated.codaDocId || "",
            codaTableId: updated.codaTableId || "",
            codaHost: updated.codaHost || CODA_DEFAULT_HOST,
            codaToken: "",
          });
          toast("Superhuman Docs settings saved", "success");
        } catch (err) {
          fail(err, "Failed to save the Superhuman Docs settings");
        }
      },
      discard: coda.discard,
    }
  );

  return { draft: coda, plan, syncing, setSyncing };
}

export function CodaPanel({
  projectId,
  project,
  coda,
  replaceProject,
  fail,
}: {
  projectId: string;
  project: ApiProject;
  coda: CodaSettings;
  replaceProject: (next: ApiProject) => void;
  fail: (err: unknown, fallback: string) => void;
}) {
  if (coda.plan.loading) {
    return (
      <p role="status" className="text-sm text-text-muted">
        Checking this instance&apos;s plan…
      </p>
    );
  }
  if (coda.plan.error) {
    return (
      <p role="alert" className="text-sm text-danger">
        Couldn&apos;t check this instance&apos;s plan. Reload the page to try again.
      </p>
    );
  }
  const disconnect = <Disconnect projectId={projectId} project={project} coda={coda} replaceProject={replaceProject} fail={fail} />;
  if (!coda.plan.entitled) return <CodaOnFree project={project} disconnect={disconnect} />;
  return <CodaForm projectId={projectId} project={project} coda={coda} fail={fail} disconnect={disconnect} />;
}

function Disconnect({
  projectId,
  project,
  coda,
  replaceProject,
  fail,
}: {
  projectId: string;
  project: ApiProject;
  coda: CodaSettings;
  replaceProject: (next: ApiProject) => void;
  fail: (err: unknown, fallback: string) => void;
}) {
  const api = useApi();
  const { toast } = useToast();
  if (!(project.codaTokenSet || project.codaDocId)) return null;
  return (
    <Button
      size="sm"
      variant="secondary"
      onClick={async () => {
        try {
          replaceProject(await api.put(`/api/projects/${projectId}`, CLEARED));
          coda.draft.commit(CLEARED);
          toast("Superhuman Docs disconnected", "success");
        } catch (err) {
          fail(err, "Failed to disconnect Superhuman Docs");
        }
      }}
    >
      Disconnect
    </Button>
  );
}

function CodaOnFree({ project, disconnect }: { project: ApiProject; disconnect: React.ReactNode }) {
  const configured = !!(project.codaDocId || project.codaTokenSet);
  return (
    <>
      <ProUpsell title="Superhuman Docs Sync">
        Mirroring this board into a Superhuman Docs (formerly Coda) table is part of Board Planner Pro.
      </ProUpsell>
      {configured && (
        <>
          <p className="text-sm text-text-muted">These settings are kept for when this instance has Pro.</p>
          <dl className="divide-y divide-border rounded-lg border border-border text-sm" data-testid="coda-kept">
            {[
              ["Doc ID", project.codaDocId || "-"],
              ["Table", project.codaTableId || "-"],
              ["Host", project.codaHost || CODA_DEFAULT_HOST],
              ["API Token", project.codaTokenSet ? "Set" : "Not set"],
            ].map(([label, value]) => (
              <div key={label} className="flex gap-4 px-4 py-2">
                <dt className="w-24 shrink-0 text-text-muted sm:w-48">{label}</dt>
                <dd className="min-w-0 break-words">{value}</dd>
              </div>
            ))}
          </dl>
          <div className="flex flex-wrap gap-2">{disconnect}</div>
        </>
      )}
    </>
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
  coda: CodaSettings;
  fail: (err: unknown, fallback: string) => void;
  disconnect: React.ReactNode;
}) {
  const api = useApi();
  const { toast } = useToast();
  const { draft, syncing, setSyncing } = coda;
  return (
    <>
      <p className="text-sm text-text-muted">
        Mirrors this board into a Superhuman Docs (formerly Coda) table. One-way: nothing is written back to this board.
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input
          label="Doc ID"
          value={draft.value.codaDocId}
          dirty={draft.isDirty("codaDocId")}
          onChange={(e) => draft.set("codaDocId", e.target.value)}
          placeholder="from the doc URL, e.g. dNc_5Xy0abc"
        />
        <Input
          label="Table ID or Name"
          value={draft.value.codaTableId}
          dirty={draft.isDirty("codaTableId")}
          onChange={(e) => draft.set("codaTableId", e.target.value)}
          placeholder="grid-abc123 or Tasks"
        />
      </div>
      <Input
        label="Host"
        value={draft.value.codaHost}
        dirty={draft.isDirty("codaHost")}
        onChange={(e) => draft.set("codaHost", e.target.value)}
        placeholder={CODA_DEFAULT_HOST}
      />
      {project.codaTokenSet &&
        clearsStoredToken(draft.value.codaHost, draft.baseline.codaHost, draft.value.codaToken, CODA_DEFAULT_HOST) && (
          <p className="text-sm text-warning">
            The stored token was issued for the old host. Saving a new host clears it: enter the token for the new
            host below, or it will have to be re-entered before the next sync.
          </p>
        )}
      <Input
        label="API Token"
        type="password"
        value={draft.value.codaToken}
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
                const result = await api.post(`/api/projects/${projectId}/coda/sync`, {});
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
