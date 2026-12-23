"use client";

import { useEffect, useRef, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { useAuth } from "@/hooks/use-auth";
import { ApiApiToken } from "@/types";
import { useProjects } from "@/hooks/use-projects";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useToast } from "@/components/ui/Toast";
import { Loading } from "@/components/ui/Spinner";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { SettingsCard, EmptyState } from "@/components/settings/SettingsCard";
import { SettingRow } from "@/components/settings/SettingRow";

interface OAuthConnection {
  _id: string;
  clientId: string;
  clientName: string;
  allowedProjects: string[];
  createdAt: string;
}

interface OAuthClientRow {
  _id: string;
  clientId: string;
  clientName: string;
  redirectUris: string[];
  createdAt: string;
  tokenCount: number;
}

type Confirming =
  | { kind: "token"; token: ApiApiToken }
  | { kind: "connection"; connection: OAuthConnection }
  | { kind: "client"; client: OAuthClientRow };

function CredentialRow({
  name,
  title,
  detail,
  action,
  onAction,
}: {
  name: string;
  title: React.ReactNode;
  detail: React.ReactNode;
  action: string;
  onAction: () => void;
}) {
  return (
    <div
      data-testid="credential-row"
      className="flex flex-wrap items-center gap-3 border-b border-border py-3 first:pt-0 last:border-b-0 last:pb-0"
    >
      <div className="min-w-0 flex-1">
        <p className="text-title-xs [overflow-wrap:anywhere]">{title}</p>
        <p className="text-xs text-text-muted [overflow-wrap:anywhere]">{detail}</p>
      </div>
      <Button size="sm" variant="dangerSecondary" aria-label={`${action} ${name}`} onClick={onAction}>
        {action}
      </Button>
    </div>
  );
}

export default function TokensPage() {
  const api = useApi();
  const { isAdmin } = useAuth();
  const { toast } = useToast();
  const [tokens, setTokens] = useState<ApiApiToken[]>([]);
  const { projects } = useProjects();
  const [connections, setConnections] = useState<OAuthConnection[]>([]);
  const [oauthClients, setOauthClients] = useState<OAuthClientRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const [revoking, setRevoking] = useState(false);
  const lastDialog = useRef<{ title: string; message: string; confirmLabel: string; loadingLabel: string } | null>(null);

  useEffect(() => {
    // The reader revokes rows out of these lists and creates rows into them, so a superseded
    // mount read is not a repaint of the same data: it puts a revoked token back on screen
    // (BP-601).
    let ignore = false;
    Promise.all([api.get("/api/tokens"), api.get("/api/oauth/connections")])
      .then(([t, c]: [ApiApiToken[], OAuthConnection[]]) => {
        if (ignore) return;
        setTokens(t);
        setConnections(c);
      })
      .catch(() => {
        if (!ignore) toast("Failed to load tokens", "error");
      })
      .finally(() => {
        if (!ignore) setLoading(false);
      });
    return () => {
      ignore = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!isAdmin) return;
    let ignore = false;
    api
      .get("/api/oauth/clients")
      .then((rows: OAuthClientRow[]) => {
        if (!ignore) setOauthClients(rows);
      })
      .catch(() => {});
    return () => {
      ignore = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin]);

  function toggleScope(projectId: string) {
    setScope((prev) =>
      prev.includes(projectId) ? prev.filter((id) => id !== projectId) : [...prev, projectId]
    );
  }

  function projectKeys(ids: string[]): string {
    const keys = ids
      .map((id) => projects.find((p) => p._id === id)?.key)
      .filter(Boolean);
    return keys.length > 0 ? keys.join(", ") : `${ids.length} project(s)`;
  }

  async function handleCreate() {
    if (!name.trim()) return;
    setCreating(true);
    try {
      const result = await api.post("/api/tokens", { name: name.trim(), allowedProjects: scope });
      setNewToken(result.token);
      setTokens((prev) => [
        {
          _id: result._id,
          name: result.name,
          prefix: result.prefix,
          allowedProjects: result.allowedProjects || [],
          lastUsedAt: null,
          createdAt: result.createdAt,
        },
        ...prev,
      ]);
      setName("");
      setScope([]);
      toast("Token created", "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to create token", "error");
    } finally {
      setCreating(false);
    }
  }

  async function revoke(target: Confirming) {
    setRevoking(true);
    try {
      if (target.kind === "token") {
        await api.del("/api/tokens", { id: target.token._id });
        setTokens((prev) => prev.filter((t) => t._id !== target.token._id));
        toast("Token revoked", "success");
      } else if (target.kind === "connection") {
        await api.del("/api/oauth/connections", { id: target.connection._id });
        setConnections((prev) => prev.filter((c) => c._id !== target.connection._id));
        toast("Connection revoked", "success");
      } else {
        await api.del("/api/oauth/clients", { id: target.client._id });
        setOauthClients((prev) => prev.filter((c) => c._id !== target.client._id));
        setConnections((prev) => prev.filter((c) => c.clientId !== target.client.clientId));
        toast("Client deleted", "success");
      }
    } catch {
      toast(
        target.kind === "token"
          ? "Failed to revoke token"
          : target.kind === "connection"
            ? "Failed to revoke connection"
            : "Failed to delete client",
        "error"
      );
    } finally {
      setRevoking(false);
      setConfirming(null);
    }
  }

  const dialog = (() => {
    if (!confirming) return lastDialog.current;
    if (confirming.kind === "token") {
      return {
        title: "Revoke this token?",
        message: `Anything using “${confirming.token.name}” stops working at once. This cannot be undone.`,
        confirmLabel: "Revoke",
        loadingLabel: "Revoking…",
      };
    }
    if (confirming.kind === "connection") {
      return {
        title: "Revoke this connection?",
        message: `“${confirming.connection.clientName || "Unnamed app"}” loses access at once, and has to be connected again to come back.`,
        confirmLabel: "Revoke",
        loadingLabel: "Revoking…",
      };
    }
    const name = confirming.client.clientName || confirming.client.clientId;
    return {
      title: "Delete this client?",
      message:
        confirming.client.tokenCount > 0
          ? `“${name}” has ${confirming.client.tokenCount} active connection(s). Deleting it revokes them.`
          : `“${name}” is removed, and an app using it has to register again.`,
      confirmLabel: "Delete",
      loadingLabel: "Deleting…",
    };
  })();

  if (dialog) lastDialog.current = dialog;

  if (loading) {
    return <Loading label="Loading API tokens" />;
  }

  return (
    <>
      <SettingsCard title="Create a token">
        <div>
          <SettingRow label="Name" hint="What uses it, so you can tell tokens apart later." htmlFor="tokenName">
            <div className="flex gap-2">
              <Input
                id="tokenName"
                aria-describedby="tokenName-hint"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Token name (e.g. MCP Server, CI)"
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleCreate();
                  }
                }}
              />
              <Button onClick={handleCreate} disabled={!name.trim() || creating}>
                {creating ? "Creating…" : "Create"}
              </Button>
            </div>
          </SettingRow>

          <SettingRow
            label="Project access"
            hint={
              scope.length === 0
                ? "No projects selected: token gets your full access (all projects)."
                : "Token is limited to the selected projects (read/write tasks, comments, sprints) and cannot perform admin actions."
            }
          >
            {projects.length === 0 ? (
              <p className="text-sm text-text-muted">No projects available.</p>
            ) : (
              <div className="max-h-48 space-y-2 overflow-y-auto scroll-ring-room">
                {projects.map((p) => (
                  <label
                    key={p._id}
                    className="flex min-h-11 cursor-pointer items-center gap-2 text-sm sm:min-h-0"
                  >
                    <input
                      type="checkbox"
                      checked={scope.includes(p._id)}
                      onChange={() => toggleScope(p._id)}
                      className="focus-ring h-5 w-5 shrink-0 rounded border-border sm:h-auto sm:w-auto"
                    />
                    <span>{p.name}</span>
                    <span className="font-mono text-key text-text-muted">{p.key}</span>
                  </label>
                ))}
              </div>
            )}
          </SettingRow>
        </div>

        {newToken && (
          <div className="rounded-control border border-warning/45 bg-warning/10 p-4">
            <p className="mb-2 text-sm font-medium text-warning">
              Copy your token now. It won&apos;t be shown again.
            </p>
            <div className="flex gap-2">
              <code className="flex-1 select-all break-all rounded-control border border-border bg-bg px-3 py-2 text-sm">
                {newToken}
              </code>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  navigator.clipboard.writeText(newToken);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2000);
                }}
              >
                {copied ? "Copied!" : "Copy"}
              </Button>
            </div>
            <p className="mt-2 text-xs text-text-muted">
              Usage: <code>Authorization: Bearer {newToken.substring(0, 11)}...</code>
            </p>
            <button
              onClick={() => setNewToken(null)}
              className="mt-2 text-xs text-text-muted hover:text-text"
            >
              Dismiss
            </button>
          </div>
        )}
      </SettingsCard>

      <SettingsCard title="Your tokens">
        {tokens.length === 0 ? (
          <EmptyState>No tokens yet.</EmptyState>
        ) : (
          <div>
            {tokens.map((token) => (
              <CredentialRow
                key={token._id}
                name={token.name}
                title={
                  <>
                    {token.name}
                    <span className="ml-2 text-xs font-normal text-text-muted">
                      {token.allowedProjects && token.allowedProjects.length > 0
                        ? `\u00b7 ${projectKeys(token.allowedProjects)}`
                        : "\u00b7 All projects"}
                    </span>
                  </>
                }
                detail={
                  <>
                    <code>{token.prefix}...</code>
                    {" \u00b7 "}
                    Created {new Date(token.createdAt).toLocaleDateString()}
                    {token.lastUsedAt && (
                      <>
                        {" \u00b7 "}
                        Last used {new Date(token.lastUsedAt).toLocaleDateString()}
                      </>
                    )}
                  </>
                }
                action="Revoke"
                onAction={() => setConfirming({ kind: "token", token })}
              />
            ))}
          </div>
        )}
      </SettingsCard>

      <SettingsCard
        title="Connected apps (OAuth)"
        description="Remote MCP connectors you authorized. Revoke to cut off access immediately."
      >
        {connections.length === 0 ? (
          <EmptyState>No active connections.</EmptyState>
        ) : (
          <div>
            {connections.map((c) => (
              <CredentialRow
                key={c._id}
                name={c.clientName || "Unnamed app"}
                title={
                  <>
                    {c.clientName || "Unnamed app"}
                    <span className="ml-2 text-xs font-normal text-text-muted">
                      {c.allowedProjects.length > 0 ? `· ${projectKeys(c.allowedProjects)}` : "· All projects"}
                    </span>
                  </>
                }
                detail={<>Connected {new Date(c.createdAt).toLocaleDateString()}</>}
                action="Revoke"
                onAction={() => setConfirming({ kind: "connection", connection: c })}
              />
            ))}
          </div>
        )}
      </SettingsCard>

      {isAdmin && (
        <SettingsCard
          title="OAuth clients"
          instanceScoped
          description="Apps registered via Dynamic Client Registration. Deleting a client revokes all its connections."
        >
          {oauthClients.length === 0 ? (
            <EmptyState>No registered clients.</EmptyState>
          ) : (
            <div>
              {oauthClients.map((c) => (
                <CredentialRow
                  key={c._id}
                  name={c.clientName || "Unnamed client"}
                  title={
                    <>
                      {c.clientName || "Unnamed client"}
                      <span className="ml-2 text-xs font-normal text-text-muted">
                        {`· ${c.tokenCount} connection(s)`}
                      </span>
                    </>
                  }
                  detail={
                    <>
                      <code>{c.clientId.substring(0, 16)}...</code>
                      {" · "}
                      Registered {new Date(c.createdAt).toLocaleDateString()}
                    </>
                  }
                  action="Delete"
                  onAction={() => setConfirming({ kind: "client", client: c })}
                />
              ))}
            </div>
          )}
        </SettingsCard>
      )}

      <ConfirmDialog
        open={!!confirming}
        onClose={() => setConfirming(null)}
        onConfirm={() => confirming && void revoke(confirming)}
        title={dialog?.title ?? ""}
        message={dialog?.message ?? ""}
        confirmLabel={dialog?.confirmLabel}
        loadingLabel={dialog?.loadingLabel}
        loading={revoking}
      />
    </>
  );
}
