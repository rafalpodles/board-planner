"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useApi } from "@/hooks/use-api";
import { useAuth } from "@/hooks/use-auth";
import { useToast } from "@/components/ui/Toast";
import { Switch } from "@/components/ui/Switch";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { useDirtyGroup } from "@/components/settings/settings-context";
import { ModelPicker, type ModelCatalogue } from "@/components/settings/ModelPicker";
import { DEFAULT_PROJECT_ICON } from "@/types";
import { projectPath } from "@/lib/urls";
import { openrouterModel } from "@/lib/managed-models";
import { Loading } from "@/components/ui/Spinner";

interface AgentRow {
  _id: string;
  key: string;
  name: string;
  icon?: string;
  enabled: boolean;
  lockedByInstance: boolean;
  model: string;
  autonomy: {
    dailyReview: boolean;
    reviewIntervalHours: number;
    handleNeedsHumanReview: boolean;
  };
}

type Governed = Pick<AgentRow, "enabled" | "lockedByInstance" | "model">;
type Edits = Record<string, Partial<Governed>>;

const changedFields = (row: AgentRow, edit: Partial<Governed> | undefined) =>
  Object.entries(edit ?? {}).filter(([field, value]) => row[field as keyof Governed] !== value);

interface AgentsResponse {
  pmAvailable: boolean;
  pmNeedsPlan?: boolean;
  pmKeyUnreadable?: boolean;
  pmLocked?: boolean;
  defaults: { aiModel: string };
  projects: AgentRow[];
}

export default function AdminAgentsPage() {
  const api = useApi();
  const router = useRouter();
  const { isAdmin, isLoading: authLoading } = useAuth();
  const { toast } = useToast();

  const [data, setData] = useState<AgentsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [edits, setEdits] = useState<Edits>({});
  const [catalogue, setCatalogue] = useState<ModelCatalogue | null>(null);

  const inflight = useRef<Promise<void> | null>(null);

  // One read at a time: a second answer landing after the first would put back the model typed in between
  const load = useCallback(() => {
    inflight.current ??= (async () => {
      try {
        const [res, models]: [AgentsResponse, ModelCatalogue] = await Promise.all([
          api.get("/api/admin/agents"),
          // Without the list the field takes a typed name, and the server still judges it
          api.get("/api/settings/ai-models").catch(() => ({ restricted: false, model: "", models: null, providers: null })),
        ]);
        setData(res);
        setCatalogue(models);
      } catch {
        toast("Failed to load agents", "error");
      } finally {
        setLoading(false);
        inflight.current = null;
      }
    })();
    return inflight.current;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (authLoading) return;
    if (!isAdmin) {
      router.replace("/projects");
      return;
    }
    load();
  }, [isAdmin, authLoading, load, router]);

  function edit(row: AgentRow, change: Partial<Governed>) {
    setEdits((prev) => ({ ...prev, [row._id]: { ...prev[row._id], ...change } }));
  }

  const pending = (data?.projects ?? []).flatMap((row) =>
    changedFields(row, edits[row._id]).length > 0 ? [row] : []
  );
  const count = pending.reduce((sum, row) => sum + changedFields(row, edits[row._id]).length, 0);

  async function saveRow(row: AgentRow) {
    const changes = Object.fromEntries(changedFields(row, edits[row._id])) as Partial<Governed>;
    try {
      const updated = await api.patch(`/api/admin/agents/${row._id}`, changes);
      // Only the fields this request changed: the answer also carries the row's other fields as
      // they were stored when it left, and taking those overwrote a field typed into meanwhile
      const answer = updated as Record<string, unknown>;
      const confirmed = Object.fromEntries(
        Object.keys(changes)
          .filter((field) => field in answer)
          .map((field) => [field, answer[field]])
      );
      setData((prev) =>
        prev
          ? { ...prev, projects: prev.projects.map((p) => (p._id === row._id ? { ...p, ...confirmed } : p)) }
          : prev
      );
      // An edit made while the request was out is still the reader's, so only what was sent is let go
      setEdits((prev) => {
        const left = Object.fromEntries(
          Object.entries(prev[row._id] ?? {}).filter(
            ([field, value]) => changes[field as keyof Governed] !== value
          )
        );
        return { ...prev, [row._id]: left };
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : "Update failed", "error");
      load();
    }
  }

  useDirtyGroup(
    { id: "agents-governance", section: "agents", label: "PM Agents", count },
    {
      save: async () => {
        for (const row of pending) await saveRow(row);
      },
      discard: () => setEdits({}),
    }
  );

  if (authLoading || loading) {
    return <Loading label="Loading PM agents" />;
  }
  if (!isAdmin || !data || !catalogue) return null;

  return (
    <div>

      {!data.pmAvailable && (
        <div className="mb-6 flex gap-3 rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-sm">
          <span aria-hidden="true">⚠</span>
          {data.pmKeyUnreadable ? (
            <p>
              <strong className="font-semibold">No agent can run</strong>: the stored OpenRouter key cannot be read.{" "}
              <Link href="/settings/ai-keys" className="underline">
                Enter it again
              </Link>
              .
            </p>
          ) : data.pmLocked ? (
            <p>
              <strong className="font-semibold">No agent can run</strong>: the operator has switched its AI key off for this
              organisation.{" "}
              <Link href="/settings/ai-keys" className="underline">
                Add your own key
              </Link>{" "}
              to keep going.
            </p>
          ) : data.pmNeedsPlan ? (
            <p>
              <strong className="font-semibold">No agent can run</strong>: on the Free plan the PM agent needs your
              own OpenRouter key.{" "}
              <Link href="/settings/ai-keys" className="underline">
                Add a key
              </Link>
              , or{" "}
              <Link href="/settings/organisation" className="underline">
                upgrade to Pro
              </Link>{" "}
              and use ours.
            </p>
          ) : (
            <p>
              <strong className="font-semibold">No OpenRouter key is configured</strong>, so no agent can
              run regardless of the switches below.{" "}
              <Link href="/settings/ai-keys" className="underline">
                Add one here
              </Link>
              .
            </p>
          )}
        </div>
      )}

      <p className="mb-6 text-sm text-text-muted" data-testid="ai-model-moved">
        The model for the PM agent and for drafting a task with AI is set next to the key:{" "}
        <Link href="/settings/ai-keys" className="underline">
          Settings → AI Key
        </Link>
        . A project can name its own PM model in the table below; AI task drafting always uses the one default.
      </p>

      <SettingsCard title="Agent per Project">
        <div className="-m-4 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border bg-bg-input text-meta text-text-muted">
                <th className="px-4 py-2 text-left font-medium">Project</th>
                <th className="px-3 py-2 text-left font-medium">Agent On</th>
                <th className="px-3 py-2 text-left font-medium">Locked Off</th>
                <th className="px-3 py-2 text-left font-medium">Model</th>
                <th className="px-4 py-2 text-left font-medium">Autonomy</th>
              </tr>
            </thead>
            <tbody>
              {data.projects.map((stored) => {
                const row = { ...stored, ...edits[stored._id] };
                const changed = new Set(changedFields(stored, edits[stored._id]).map(([field]) => field));
                const name = `${row.key}: ${row.name}`;
                return (
                  <tr key={row._id} className="border-b border-border last:border-b-0">
                    <td className="max-w-40 px-4 py-2 sm:max-w-50">
                      <Link href={projectPath(row.key)} title={row.name} className="flex min-w-0 items-center gap-2 hover:underline">
                        <span aria-hidden="true">{row.icon || DEFAULT_PROJECT_ICON}</span>
                        <span className="shrink-0 rounded-tag bg-bg-input px-1.5 py-0.5 font-mono text-key">{row.key}</span>
                        <span className="truncate">{row.name}</span>
                      </Link>
                    </td>
                    <td className="px-3 py-2">
                      <span className="inline-flex">
                        <Switch
                          label={`PM agent for ${name}`}
                          labelHidden
                          checked={row.enabled && !row.lockedByInstance}
                          dirty={changed.has("enabled")}
                          disabled={row.lockedByInstance}
                          onChange={(enabled) => edit(stored, { enabled })}
                        />
                      </span>
                    </td>
                    <td className="px-3 py-2">
                      <span className="inline-flex">
                        <Switch
                          label={`Lock the PM agent off for ${name}`}
                          labelHidden
                          checked={row.lockedByInstance}
                          dirty={changed.has("lockedByInstance")}
                          onChange={(lockedByInstance) => edit(stored, { lockedByInstance })}
                        />
                      </span>
                    </td>
                    <td className="px-3 py-2">
                      <ModelPicker
                        ariaLabel={`PM model for ${name}`}
                        value={row.model}
                        catalogue={catalogue}
                        emptyLabel={`Default: ${openrouterModel(data.defaults.aiModel)}`}
                        placeholder={openrouterModel(data.defaults.aiModel)}
                        className="min-w-[12rem] text-xs"
                        onChange={(model) => edit(stored, { model })}
                      />
                    </td>
                    <td className="min-w-32 px-4 py-2 text-xs text-text-muted">
                      {row.autonomy.dailyReview
                        ? `Reviews every ${row.autonomy.reviewIntervalHours}h`
                        : "Manual only"}
                      {row.autonomy.handleNeedsHumanReview && " · handles review queue"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </SettingsCard>
    </div>
  );
}
