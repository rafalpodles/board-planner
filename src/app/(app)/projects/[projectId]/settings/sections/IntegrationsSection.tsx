"use client";

import { useRef, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { webhookDeliveryStatus } from "@/lib/webhook-delivery-status";
import { useDraft } from "@/hooks/use-draft";
import { clearsStoredToken } from "@/lib/host-bound-secrets";
import { repositoryProvider } from "@/lib/repository";
import { holds } from "@/lib/permissions";
import { MAX_ADDITIONAL_REPOSITORIES } from "@/lib/repository-limits";
import { useToast } from "@/components/ui/Toast";
import {
  ApiWebhook,
  ApiNotificationChannel,
  WEBHOOK_EVENTS,
  NOTIFICATION_CHANNEL_TYPES,
  NotificationChannelType,
  WebhookEvent,
} from "@/types";
import { Input } from "@/components/ui/Input";
import { Button } from "@/components/ui/Button";
import { SecretField } from "@/components/ui/SecretField";
import { SettingRow } from "@/components/settings/SettingRow";
import { ConnectionStatus } from "@/components/settings/ConnectionStatus";
import { diffById } from "@/lib/row-diff";
import { distinctRowNames } from "@/lib/row-names";
import { SettingsCard, EmptyState } from "@/components/settings/SettingsCard";
import { Connections, IntegrationId } from "@/components/settings/Connections";
import { useDirtyGroup } from "@/components/settings/settings-context";
import { CodaPanel, useCodaSettings } from "@/ee/connectors/coda/settings";
import { WebhookSigningSecret } from "@/components/settings/WebhookSigningSecret";
import { SectionProps } from "./types";

interface RepositoryRow {
  key: string;
  url: string;
  name: string;
}

function additionalRows(project: { repositories?: { id: string; url: string; name: string }[] }): RepositoryRow[] {
  return (project.repositories ?? []).slice(1).map((r) => ({ key: r.id, url: r.url, name: r.name }));
}

/** Which of a project's repositories a sync could not read, when it read the others */
export function repositoriesNote(failed: { repository: string; error: string }[] | undefined): string {
  if (!failed || failed.length === 0) return "";
  return `; could not read ${failed.map((f) => `${f.repository} (${f.error})`).join(", ")}`;
}

type ChannelDraft = ApiNotificationChannel & {
  webhookUrl?: string;
  tempId?: string;
};
type WebhookDraft = ApiWebhook & { url?: string; tempId?: string };

export function IntegrationsSection({
  projectId,
  project,
  patchProject,
  replaceProject,
}: SectionProps) {
  const api = useApi();
  const { toast } = useToast();

  const repository = useDraft({ repositoryUrl: project.repositoryUrl || "" });
  // Everything after the primary, which is the field above
  const more = useDraft<{ rows: RepositoryRow[] }>({ rows: additionalRows(project) });
  const github = useDraft({
    githubToken: "",
    deploymentEnvironment: project.deploymentEnvironment || "production",
  });
  const gitlab = useDraft({
    gitlabHost: project.gitlabHost || "https://gitlab.com",
    gitlabToken: "",
  });

  // A new row carries a real URL; an existing one only ever has the mask
  const channels = useDraft<{ channels: ChannelDraft[] }>({
    channels: project.notificationChannels || [],
  });
  const webhooks = useDraft<{ webhooks: WebhookDraft[] }>({
    webhooks: project.webhooks || [],
  });

  // Rows have no _id until they are saved, and undefined === undefined, so without this
  // removing one unsaved row removed every unsaved row
  const nextTempId = useRef(0);
  const makeTempId = () => `new-${(nextTempId.current += 1)}`;
  const rowKey = (r: { _id?: string; tempId?: string }) =>
    r._id || r.tempId || "";

  // What each row calls itself to a screen reader. Computed across the whole list rather than per
  // row, because whether a name needs its position appended is a question about its neighbours.
  const channelRowNames = distinctRowNames(
    channels.value.channels.map((ch) => ch.name)
  );
  const webhookRowNames = distinctRowNames(
    webhooks.value.webhooks.map((wh, i) => wh.urlMasked || `Webhook ${i + 1}`)
  );

  const maySync = holds(project, "repository.sync");
  const [githubSyncing, setGithubSyncing] = useState(false);
  const [gitlabSyncing, setGitlabSyncing] = useState(false);
  const [newWebhookUrl, setNewWebhookUrl] = useState("");
  const [newChannelType, setNewChannelType] =
    useState<NotificationChannelType>("slack");
  const [newChannelName, setNewChannelName] = useState("");
  const [newChannelUrl, setNewChannelUrl] = useState("");

  function fail(err: unknown, fallback: string) {
    toast(err instanceof Error ? err.message : fallback, "error");
  }

  useDirtyGroup(
    {
      id: "integrations-repository",
      section: "integrations",
      label: "Integrations · Repository",
      count: repository.count,
    },
    {
      save: async () => {
        try {
          const updated = await replaceAndReturn({
            repositoryUrl: repository.value.repositoryUrl.trim(),
          });
          repository.commit({ repositoryUrl: updated.repositoryUrl || "" });
          toast("Repository saved", "success");
        } catch (err) {
          fail(err, "Failed to save the repository");
        }
      },
      discard: repository.discard,
    },
  );

  useDirtyGroup(
    {
      id: "integrations-more-repositories",
      section: "integrations",
      label: "Integrations · Additional repositories",
      count: more.count,
    },
    {
      save: async () => {
        try {
          const updated = await api.put(`/api/projects/${projectId}`, {
            // A row nothing was typed into is not a repository, and would only come back as a refusal
            additionalRepositories: more.value.rows
              .filter((row) => row.url.trim() || row.name.trim())
              .map((row) => ({ url: row.url.trim(), name: row.name.trim() })),
          });
          replaceProject(updated);
          more.commit({ rows: additionalRows(updated) });
          toast("Repositories saved", "success");
        } catch (err) {
          fail(err, "Failed to save the repositories");
        }
      },
      discard: more.discard,
    },
  );

  useDirtyGroup(
    {
      id: "integrations-github",
      section: "integrations",
      label: "Integrations · GitHub",
      count: github.count,
    },
    {
      save: async () => {
        try {
          const payload: Record<string, string> = {};
          if (github.value.githubToken.trim())
            payload.githubToken = github.value.githubToken.trim();
          if (github.isDirty("deploymentEnvironment"))
            payload.deploymentEnvironment = github.value.deploymentEnvironment.trim();
          const updated = await replaceAndReturn(payload);
          github.commit({
            githubToken: "",
            deploymentEnvironment: updated.deploymentEnvironment || "production",
          });
          toast("GitHub settings saved", "success");
        } catch (err) {
          fail(err, "Failed to save GitHub settings");
        }
      },
      discard: github.discard,
    },
  );

  useDirtyGroup(
    {
      id: "integrations-gitlab",
      section: "integrations",
      label: "Integrations · GitLab",
      count: gitlab.count,
    },
    {
      save: async () => {
        try {
          const payload: Record<string, string> = {
            gitlabHost: gitlab.value.gitlabHost.trim(),
          };
          if (gitlab.value.gitlabToken.trim())
            payload.gitlabToken = gitlab.value.gitlabToken.trim();
          const updated = await replaceAndReturn(payload);
          gitlab.commit({
            gitlabHost: updated.gitlabHost || "https://gitlab.com",
            gitlabToken: "",
          });
          toast("GitLab settings saved", "success");
        } catch (err) {
          fail(err, "Failed to save GitLab settings");
        }
      },
      discard: gitlab.discard,
    },
  );

  // Registered here so Save all keeps Coda between GitLab and the channels, as it was
  const coda = useCodaSettings({ project, replaceAndReturn, fail });

  useDirtyGroup(
    {
      id: "integrations-channels",
      section: "integrations",
      label: "Integrations · Team channels",
      count: channels.count,
    },
    {
      save: async () => {
        const diff = diffById<ChannelDraft>(
          channels.baseline.channels,
          channels.value.channels,
        );
        let saved = project.notificationChannels || [];
        try {
          for (const row of diff.added) {
            saved = await api.post(`/api/projects/${projectId}/notifications`, {
              type: row.type,
              name: row.name,
              webhookUrl: row.webhookUrl,
              events: row.events,
            });
          }
          for (const row of diff.changed) {
            saved = await api.put(`/api/projects/${projectId}/notifications`, {
              channelId: row._id,
              name: row.name,
              events: row.events,
              enabled: row.enabled,
            });
          }
          for (const channelId of diff.removed) {
            saved = await api.del(`/api/projects/${projectId}/notifications`, {
              channelId,
            });
          }
          patchProject({ notificationChannels: saved });
          channels.commit({ channels: saved });
          toast("Channels saved", "success");
        } catch (err) {
          fail(err, "Failed to save channels");
          patchProject({ notificationChannels: saved });
          channels.rebase({ channels: saved });
        }
      },
      discard: channels.discard,
    },
  );

  useDirtyGroup(
    {
      id: "integrations-webhooks",
      section: "integrations",
      label: "Integrations · Webhooks",
      count: webhooks.count,
    },
    {
      save: async () => {
        const diff = diffById<WebhookDraft>(
          webhooks.baseline.webhooks,
          webhooks.value.webhooks,
        );
        let saved = project.webhooks || [];
        try {
          for (const row of diff.added) {
            saved = await api.post(`/api/projects/${projectId}/webhooks`, {
              url: row.url,
              events: row.events,
            });
          }
          for (const row of diff.changed) {
            saved = await api.put(`/api/projects/${projectId}/webhooks`, {
              webhookId: row._id,
              events: row.events,
              enabled: row.enabled,
            });
          }
          for (const webhookId of diff.removed) {
            saved = await api.del(`/api/projects/${projectId}/webhooks`, {
              webhookId,
            });
          }
          // commit, not rebase: on success the server's answer is the whole truth, and the rows
          // it just created carry ids the draft has never seen. Moving the baseline alone would
          // leave those as a difference, so the counter would stay dirty and the next Save would
          // re-issue a diff that had already been applied.
          patchProject({ webhooks: saved });
          webhooks.commit({ webhooks: saved });
          toast("Webhooks saved", "success");
        } catch (err) {
          fail(err, "Failed to save webhooks");
          patchProject({ webhooks: saved });
          webhooks.rebase({ webhooks: saved });
        }
      },
      discard: webhooks.discard,
    },
  );

  async function replaceAndReturn(payload: Record<string, string>) {
    const updated = await api.put(`/api/projects/${projectId}`, payload);
    replaceProject(updated);
    return updated;
  }

  const githubTokenTyped = github.value.githubToken.trim() !== "";

  async function reloadProject() {
    replaceProject(await api.get(`/api/projects/${projectId}`));
  }

  async function syncGithub() {
    setGithubSyncing(true);
    try {
      const result = await api.post(`/api/projects/${projectId}/github/sync`, {}, { relayed: true });
      toast(
        `Synced: ${result.prsLinked} PRs linked to ${result.tasksLinked} tasks${
          result.prsUnlinked > 0
            ? `, ${result.prsUnlinked} stale ${result.prsUnlinked === 1 ? "link" : "links"} removed`
            : ""
        }${
          result.autoTransitioned > 0 ? `, ${result.autoTransitioned} auto-transitioned` : ""
        }${repositoriesNote(result.failed)}${deploymentsNote(result.deployments)}`,
        "success",
      );
    } catch (err) {
      fail(err, "Sync failed");
    } finally {
      await reloadProject().catch(() => undefined);
      setGithubSyncing(false);
    }
  }

  // Only the token is saved: an edited environment stays a pending change for Save all
  async function saveGithubTokenAndSync() {
    setGithubSyncing(true);
    try {
      await replaceAndReturn({ githubToken: github.value.githubToken.trim() });
    } catch (err) {
      fail(err, "The token was not saved");
      setGithubSyncing(false);
      return;
    }
    github.set("githubToken", "");
    github.rebase((prev) => ({ ...prev, githubToken: "" }));
    if (maySync) return syncGithub();
    toast("GitHub token saved", "success");
    setGithubSyncing(false);
  }

  async function syncGitlab() {
    setGitlabSyncing(true);
    try {
      const result = await api.post(`/api/projects/${projectId}/gitlab/sync`, {}, { relayed: true });
      toast(
        `Synced: ${result.prsLinked} MRs linked to ${result.tasksLinked} tasks${
          result.prsUnlinked > 0
            ? `, ${result.prsUnlinked} stale ${result.prsUnlinked === 1 ? "link" : "links"} removed`
            : ""
        }${
          result.autoTransitioned > 0 ? `, ${result.autoTransitioned} auto-transitioned` : ""
        }${repositoriesNote(result.failed)}`,
        "success",
      );
    } catch (err) {
      fail(err, "Sync failed");
    } finally {
      await reloadProject().catch(() => undefined);
      setGitlabSyncing(false);
    }
  }

  // The host goes with the token, because a new host without its token clears the stored one
  async function saveGitlabTokenAndSync() {
    setGitlabSyncing(true);
    let updated;
    try {
      updated = await replaceAndReturn({
        gitlabHost: gitlab.value.gitlabHost.trim(),
        gitlabToken: gitlab.value.gitlabToken.trim(),
      });
    } catch (err) {
      fail(err, "The token was not saved");
      setGitlabSyncing(false);
      return;
    }
    gitlab.commit({ gitlabHost: updated.gitlabHost || "https://gitlab.com", gitlabToken: "" });
    if (maySync) return syncGitlab();
    toast("GitLab token saved", "success");
    setGitlabSyncing(false);
  }

  function addWebhook() {
    if (!newWebhookUrl.trim()) return;
    webhooks.set("webhooks", [
      ...webhooks.value.webhooks,
      {
        tempId: makeTempId(),
        urlMasked: newWebhookUrl.trim(),
        url: newWebhookUrl.trim(),
        events: [...WEBHOOK_EVENTS],
        enabled: true,
      } as WebhookDraft,
    ]);
    setNewWebhookUrl("");
  }

  function updateWebhook(webhookId: string, patch: Record<string, unknown>) {
    webhooks.set(
      "webhooks",
      webhooks.value.webhooks.map((w) =>
        rowKey(w) === webhookId ? { ...w, ...patch } : w,
      ),
    );
  }

  function removeWebhook(webhookId: string) {
    webhooks.set(
      "webhooks",
      webhooks.value.webhooks.filter((w) => rowKey(w) !== webhookId),
    );
  }

  /** Rotating a credential is an action with a verb, so it happens now, not on save. */
  async function replaceWebhookUrl(webhookId: string, url: string) {
    if (webhooks.count > 0) {
      toast("Save or discard your webhook changes before replacing a URL", "error");
      return false;
    }
    try {
      const saved: ApiWebhook[] = await api.put(
        `/api/projects/${projectId}/webhooks`,
        {
          webhookId,
          url,
        },
      );
      patchProject({ webhooks: saved });
      webhooks.commit({ webhooks: saved });
      toast("Webhook URL replaced", "success");
    } catch (err) {
      fail(err, "Failed to replace the URL");
      return false;
    }
  }

  function addChannel() {
    if (!newChannelName.trim() || !newChannelUrl.trim()) return;
    channels.set("channels", [
      ...channels.value.channels,
      {
        type: newChannelType,
        name: newChannelName.trim(),
        tempId: makeTempId(),
        webhookUrlMasked: newChannelUrl.trim(),
        webhookUrl: newChannelUrl.trim(),
        events: [...WEBHOOK_EVENTS],
        enabled: true,
      } as ChannelDraft,
    ]);
    setNewChannelName("");
    setNewChannelUrl("");
  }

  function updateChannel(channelId: string, patch: Record<string, unknown>) {
    channels.set(
      "channels",
      channels.value.channels.map((c) =>
        rowKey(c) === channelId ? { ...c, ...patch } : c,
      ),
    );
  }

  function removeChannel(channelId: string) {
    channels.set(
      "channels",
      channels.value.channels.filter((c) => rowKey(c) !== channelId),
    );
  }

  async function replaceChannelUrl(channelId: string, webhookUrl: string) {
    // Rotating commits the server's answer over the whole draft, which would swallow any
    // row staged but not saved. Ask for that to be settled rather than losing it silently.
    if (channels.count > 0) {
      toast("Save or discard your channel changes before replacing a URL", "error");
      return false;
    }
    try {
      const saved: ApiNotificationChannel[] = await api.put(
        `/api/projects/${projectId}/notifications`,
        { channelId, webhookUrl },
      );
      patchProject({ notificationChannels: saved });
      channels.commit({ channels: saved });
      toast("Webhook URL replaced", "success");
    } catch (err) {
      fail(err, "Failed to replace the URL");
      return false;
    }
  }

  function toggleEvent(current: WebhookEvent[], event: WebhookEvent) {
    return current.includes(event)
      ? current.filter((e) => e !== event)
      : [...current, event];
  }

  // A vendor's form appears once it is configured, or once it is picked from the
  // catalogue — not merely because the vendor exists
  const [opened, setOpened] = useState<IntegrationId[]>([]);
  const [expanded, setExpanded] = useState<IntegrationId | null>(null);

  const draftProvider = repositoryProvider(
    {
      repositoryUrl: repository.value.repositoryUrl,
      gitlabHost: project.gitlabHost,
    },
    project.githubWebBase,
  );
  const providerLabel =
    draftProvider === "github"
      ? "GitHub"
      : draftProvider === "gitlab"
        ? "GitLab"
        : "";

  const draftOf: Record<IntegrationId, { count: number; discard: () => void }> = {
    github,
    gitlab,
    coda: coda.draft,
    channels,
    webhooks,
  };
  const unsavedRows = (Object.keys(draftOf) as IntegrationId[]).filter(
    (id) => draftOf[id].count > 0,
  );

  return (
    <>
      <SettingsCard
        title="Where the code lives"
        // Only once something is typed: an empty field is not a failure to recognise
        status={
          repository.value.repositoryUrl.trim()
            ? {
                label: providerLabel || "Host not recognised",
                on: !!providerLabel,
              }
            : undefined
        }
        description="One URL, whoever hosts it. Pull-request linking parses it, a worker is told to fetch it, and pasting a GitHub or GitLab address is what adds that connection below."
      >
        <SettingRow
          label="Repository URL"
          hint="Paste the address you would clone from"
        >
          <Input
            value={repository.value.repositoryUrl}
            aria-label="Repository URL"
            dirty={repository.isDirty("repositoryUrl")}
            onChange={(e) => repository.set("repositoryUrl", e.target.value)}
            placeholder="https://github.com/owner/repo"
          />
          {repository.value.repositoryUrl.trim() && (
            <p className="mt-1.5 text-xs text-text-muted">
              {providerLabel
                ? `Recognised as ${providerLabel}, so its connection is listed below.`
                : "Not a host this instance recognises. A self-hosted GitLab is recognised once its GitLab host below is saved, and a GitHub Enterprise host once the operator has pointed this instance at it; anything else links no pull requests."}
            </p>
          )}
        </SettingRow>
        {repository.value.repositoryUrl.trim() && (
          <SettingRow
            label="Additional repositories"
            hint="A task of this project runs in all of them"
          >
            <div className="space-y-2">
              {more.value.rows.map((row, index) => (
                <div key={row.key} className="space-y-1.5 rounded-md border border-border p-2">
                  <Input
                    value={row.url}
                    aria-label={`Additional repository ${index + 1} URL`}
                    placeholder="https://github.com/owner/other-repo"
                    onChange={(e) =>
                      more.set(
                        "rows",
                        more.value.rows.map((each) => (each.key === row.key ? { ...each, url: e.target.value } : each)),
                      )
                    }
                  />
                  <div className="flex gap-2">
                    <div className="min-w-0 flex-1">
                    <Input
                      value={row.name}
                      aria-label={`Additional repository ${index + 1} name`}
                      placeholder="Name (optional)"
                      maxLength={100}
                      onChange={(e) =>
                        more.set(
                          "rows",
                          more.value.rows.map((each) => (each.key === row.key ? { ...each, name: e.target.value } : each)),
                        )
                      }
                    />
                    </div>
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label={`Remove additional repository ${index + 1}`}
                      onClick={() => more.set("rows", more.value.rows.filter((each) => each.key !== row.key))}
                    >
                      Remove
                    </Button>
                  </div>
                </div>
              ))}
              {more.value.rows.length < MAX_ADDITIONAL_REPOSITORIES && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() =>
                    more.set("rows", [...more.value.rows, { key: makeTempId(), url: "", name: "" }])
                  }
                >
                  Add a repository
                </Button>
              )}
              {more.value.rows.length > 0 && (
                <p className="text-xs text-text-muted">
                  With several repositories a task is claimed only by a machine that holds a checkout of every one,
                  and a worker new enough to run them together (from 1.10.0). Project settings → Workers shows which
                  machines do.
                </p>
              )}
            </div>
          </SettingRow>
        )}
      </SettingsCard>

      <Connections
        project={project}
        needsPro={!coda.plan.loading && !coda.plan.error && !coda.plan.entitled ? ["coda"] : []}
        repositoryProvider={draftProvider}
        opened={opened}
        unsaved={unsavedRows}
        expanded={expanded}
        onExpand={setExpanded}
        onOpen={(id) => setOpened((o) => (o.includes(id) ? o : [...o, id]))}
        onRemove={(id) => {
          draftOf[id].discard();
          setOpened((o) => o.filter((x) => x !== id));
          setExpanded((e) => (e === id ? null : e));
        }}
        renderBody={(id) => {
          switch (id) {
            case "github":
              return (
                <>
                  <p className="text-sm text-text-muted">
                    Links pull requests to tasks by task key in the branch name
                    or PR title. Uses the repository URL above.
                  </p>
                  {project.githubTokenSet && (
                    <ConnectionStatus provider="GitHub" connection={project.githubConnection} requests="pull requests" />
                  )}
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <Input
                        label="Access token"
                        type="password"
                        value={github.value.githubToken}
                        dirty={github.isDirty("githubToken")}
                        onChange={(e) =>
                          github.set("githubToken", e.target.value)
                        }
                        placeholder={
                          project.githubTokenSet
                            ? "Set. Enter a new token to replace"
                            : "github_pat_... or ghp_..."
                        }
                      />
                      <p className="mt-1 text-xs text-text-muted">
                        A fine-grained token for this repository, read-only: Pull requests, Checks, Commit
                        statuses, Contents, and Deployments for Insights.{" "}
                        <a
                          className="text-primary underline"
                          href={`${project.githubWebBase || "https://github.com"}/settings/personal-access-tokens/new`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          Create one on GitHub
                        </a>
                      </p>
                    </div>
                    <div>
                      <Input
                        label="Production environment"
                        value={github.value.deploymentEnvironment}
                        dirty={github.isDirty("deploymentEnvironment")}
                        onChange={(e) =>
                          github.set("deploymentEnvironment", e.target.value)
                        }
                        placeholder="production"
                      />
                      <p className="mt-1 text-xs text-text-muted">
                        The GitHub deployment environment Insights reads for DORA, on Pro. The token then
                        also needs read access to deployments.
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    {githubTokenTyped ? (
                      <>
                        <Button size="sm" disabled={githubSyncing} onClick={saveGithubTokenAndSync}>
                          {githubSyncing ? "Saving..." : maySync ? "Save token and sync" : "Save token"}
                        </Button>
                        <span className="text-xs text-text-muted">
                          Checks the token with GitHub before it is stored.
                        </span>
                      </>
                    ) : (
                      project.githubTokenSet && maySync && (
                        <Button size="sm" variant="secondary" disabled={githubSyncing} onClick={syncGithub}>
                          {githubSyncing ? "Syncing..." : "Sync pull requests now"}
                        </Button>
                      )
                    )}
                  </div>
                </>
              );
            case "gitlab":
              return (
                <>
                  <p className="text-sm text-text-muted">
                    Same matching as GitHub, for merge requests. Uses the
                    repository URL above; a self-hosted instance is recognised
                    by the host below.
                  </p>
                  {project.gitlabTokenSet && (
                    <ConnectionStatus provider="GitLab" connection={project.gitlabConnection} requests="merge requests" />
                  )}
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Input
                      label="Host"
                      value={gitlab.value.gitlabHost}
                      dirty={gitlab.isDirty("gitlabHost")}
                      onChange={(e) => gitlab.set("gitlabHost", e.target.value)}
                      placeholder="https://gitlab.com (or your self-hosted instance)"
                    />
                  </div>
                  {project.gitlabTokenSet &&
                    clearsStoredToken(
                      gitlab.value.gitlabHost,
                      gitlab.baseline.gitlabHost,
                      gitlab.value.gitlabToken,
                      "https://gitlab.com"
                    ) && (
                      <p className="text-sm text-warning">
                        The stored token was issued for the old host. Saving a new host clears it:
                        enter the token for the new host below, or it will have to be re-entered
                        before the next sync.
                      </p>
                    )}
                  <Input
                    label="Access token"
                    type="password"
                    value={gitlab.value.gitlabToken}
                    dirty={gitlab.isDirty("gitlabToken")}
                    onChange={(e) => gitlab.set("gitlabToken", e.target.value)}
                    placeholder={
                      project.gitlabTokenSet
                        ? "Set. Enter a new token to replace"
                        : "glpat-... (needs read_api scope)"
                    }
                  />
                  <div className="flex flex-wrap gap-2">
                    {gitlab.value.gitlabToken.trim() && project.repositoryProvider === "gitlab" ? (
                      <>
                        <Button size="sm" disabled={gitlabSyncing} onClick={saveGitlabTokenAndSync}>
                          {gitlabSyncing ? "Saving..." : maySync ? "Save token and sync" : "Save token"}
                        </Button>
                        <span className="self-center text-xs text-text-muted">
                          Checks the token with GitLab before it is stored.
                        </span>
                      </>
                    ) : (
                      project.gitlabTokenSet &&
                      maySync &&
                      project.repositoryProvider === "gitlab" && (
                        <Button size="sm" variant="secondary" disabled={gitlabSyncing} onClick={syncGitlab}>
                          {gitlabSyncing ? "Syncing..." : "Sync merge requests now"}
                        </Button>
                      )
                    )}
                    {project.gitlabTokenSet && (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={async () => {
                          try {
                            replaceProject(
                              await api.put(`/api/projects/${projectId}`, {
                                gitlabHost: "https://gitlab.com",
                                gitlabToken: "",
                              }),
                            );
                            gitlab.commit({
                              gitlabHost: "https://gitlab.com",
                              gitlabToken: "",
                            });
                            toast("GitLab disconnected", "success");
                          } catch (err) {
                            fail(err, "Failed to disconnect GitLab");
                          }
                        }}
                      >
                        Disconnect
                      </Button>
                    )}
                  </div>
                </>
              );
            case "coda":
              return (
                <CodaPanel
                  projectId={projectId}
                  project={project}
                  coda={coda}
                  replaceProject={replaceProject}
                  fail={fail}
                />
              );
            case "channels":
              return (
                <>
                  <p className="text-sm text-text-muted">
                    Posts a formatted message to a shared channel when something happens on the
                    board, the same message for everyone, regardless of who watches what. For the
                    notifications addressed to you, see My notifications.
                  </p>
                  <div className="space-y-3">
                    {channels.value.channels.map((ch, i) => {
                      // Nothing stops two channels sharing a name, so the shared one is not on
                      // its own enough to tell the rows apart — see distinctRowNames
                      const rowName = channelRowNames[i];
                      return (
                      <div
                        key={rowKey(ch)}
                        className="rounded-lg border border-border p-3"
                      >
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span
                              className={`rounded px-2 py-0.5 text-xs font-medium ${
                                ch.type === "slack"
                                  ? "bg-purple-500/10 text-purple-500"
                                  : "bg-indigo-500/10 text-indigo-500"
                              }`}
                            >
                              {ch.type === "slack" ? "Slack" : "Discord"}
                            </span>
                            <span className="text-sm font-medium">
                              {ch.name}
                            </span>
                          </div>
                          <div className="flex items-center gap-2">
                            <button
                              // The visible word is the state, so on its own it was the whole
                              // accessible name: it said nothing about what pressing does, and
                              // nothing about which channel. aria-pressed carries the state
                              // instead, and the name stays put while the state changes.
                              aria-label={`Enabled for ${rowName}`}
                              aria-pressed={ch.enabled}
                              onClick={() =>
                                updateChannel(rowKey(ch), {
                                  enabled: !ch.enabled,
                                })
                              }
                              className={`rounded px-2 py-0.5 text-xs ${
                                ch.enabled
                                  ? "bg-green-500/10 text-green-500"
                                  : "bg-bg-input text-text-muted"
                              }`}
                            >
                              {ch.enabled ? "Active" : "Disabled"}
                            </button>
                            <button
                              aria-label={`Delete ${rowName}`}
                              onClick={() => removeChannel(rowKey(ch))}
                              className="text-xs text-text-muted hover:text-danger"
                            >
                              Delete
                            </button>
                          </div>
                        </div>
                        <div className="mb-2">
                          <SecretField
                            disabled={!ch._id}
                            label={`Webhook URL for ${rowName}`}
                            masked={ch.webhookUrlMasked}
                            placeholder={
                              ch.type === "slack"
                                ? "https://hooks.slack.com/services/..."
                                : "https://discord.com/api/webhooks/..."
                            }
                            onReplace={(webhookUrl) =>
                              replaceChannelUrl(ch._id, webhookUrl)
                            }
                          />
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {WEBHOOK_EVENTS.map((evt) => (
                            <button
                              key={evt}
                              aria-label={`${evt.replace(/_/g, " ")} for ${rowName}`}
                              aria-pressed={ch.events.includes(evt)}
                              onClick={() =>
                                updateChannel(rowKey(ch), {
                                  events: toggleEvent(ch.events, evt),
                                })
                              }
                              className={`rounded-full border px-2 py-0.5 text-xs transition-colors ${
                                ch.events.includes(evt)
                                  ? "border-primary bg-primary/10 text-primary-on-tint"
                                  : "border-border text-text-muted"
                              }`}
                            >
                              {evt.replace(/_/g, " ")}
                            </button>
                          ))}
                        </div>
                      </div>
                      );
                    })}
                    {channels.value.channels.length === 0 && (
                      <EmptyState>
                        No channels yet. Add one to get board updates in Slack
                        or Discord.
                      </EmptyState>
                    )}
                  </div>
                  <div className="space-y-2">
                    <div className="flex gap-2">
                      <select
                        aria-label="New channel type"
                        value={newChannelType}
                        onChange={(e) =>
                          setNewChannelType(
                            e.target.value as NotificationChannelType,
                          )
                        }
                        className="rounded-lg border border-border bg-bg-input px-3 py-2 text-sm"
                      >
                        {NOTIFICATION_CHANNEL_TYPES.map((t) => (
                          <option key={t} value={t}>
                            {t === "slack" ? "Slack" : "Discord"}
                          </option>
                        ))}
                      </select>
                      <Input
                        aria-label="New channel name"
                        value={newChannelName}
                        onChange={(e) => setNewChannelName(e.target.value)}
                        placeholder="Channel name..."
                      />
                    </div>
                    <div className="flex gap-2">
                      <Input
                        aria-label="New channel webhook URL"
                        value={newChannelUrl}
                        onChange={(e) => setNewChannelUrl(e.target.value)}
                        placeholder={
                          newChannelType === "slack"
                            ? "https://hooks.slack.com/services/..."
                            : "https://discord.com/api/webhooks/..."
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            addChannel();
                          }
                        }}
                      />
                      <Button variant="secondary" onClick={addChannel}>
                        Add
                      </Button>
                    </div>
                  </div>
                </>
              );
            case "webhooks":
              return (
                <>
                  <p className="text-sm text-text-muted">
                    Raw HTTP POST to your own endpoint when an event fires.
                  </p>
                  <WebhookSigningSecret projectId={projectId} />
                  <div className="space-y-3">
                    {webhooks.value.webhooks.map((wh, i) => {
                      // A webhook has no name of its own, so the masked URL is what tells one row
                      // from another on screen — and the only thing that can do it in a name. The
                      // mask is lossy, so two endpoints can arrive here identical (see
                      // distinctRowNames).
                      const rowName = webhookRowNames[i];
                      return (
                      <div
                        key={rowKey(wh)}
                        className="rounded-lg border border-border p-3"
                      >
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <div className="min-w-0 max-w-[380px] flex-1">
                            <SecretField
                              disabled={!wh._id}
                              label={`URL for ${rowName}`}
                              masked={wh.urlMasked}
                              placeholder="https://example.com/hooks/board"
                              onReplace={(url) =>
                                replaceWebhookUrl(wh._id, url)
                              }
                            />
                          </div>
                          <div className="flex items-center gap-2">
                            <button
                              aria-label={`Enabled for ${rowName}`}
                              aria-pressed={wh.enabled}
                              onClick={() =>
                                updateWebhook(rowKey(wh), {
                                  enabled: !wh.enabled,
                                })
                              }
                              className={`rounded px-2 py-0.5 text-xs ${
                                wh.enabled
                                  ? "bg-green-500/10 text-green-500"
                                  : "bg-bg-input text-text-muted"
                              }`}
                            >
                              {wh.enabled ? "Active" : "Disabled"}
                            </button>
                            <button
                              aria-label={`Delete ${rowName}`}
                              onClick={() => removeWebhook(rowKey(wh))}
                              className="text-xs text-text-muted hover:text-danger"
                            >
                              Delete
                            </button>
                          </div>
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {WEBHOOK_EVENTS.map((evt) => (
                            <button
                              key={evt}
                              aria-label={`${evt.replace(/_/g, " ")} for ${rowName}`}
                              aria-pressed={wh.events.includes(evt)}
                              onClick={() =>
                                updateWebhook(rowKey(wh), {
                                  events: toggleEvent(wh.events, evt),
                                })
                              }
                              className={`rounded-full border px-2 py-0.5 text-xs transition-colors ${
                                wh.events.includes(evt)
                                  ? "border-primary bg-primary/10 text-primary-on-tint"
                                  : "border-border text-text-muted"
                              }`}
                            >
                              {evt.replace(/_/g, " ")}
                            </button>
                          ))}
                        </div>
                        {wh._id && (
                          <p
                            className={`mt-2 text-xs ${
                              webhookDeliveryStatus(wh).tone === "failed" ? "text-danger" : "text-text-muted"
                            }`}
                          >
                            {webhookDeliveryStatus(wh).text}
                          </p>
                        )}
                      </div>
                      );
                    })}
                    {webhooks.value.webhooks.length === 0 && (
                      <EmptyState>
                        No webhooks yet. Add a URL to receive board events as
                        JSON.
                      </EmptyState>
                    )}
                  </div>
                  <div className="flex gap-2">
                    <Input
                      aria-label="New webhook URL"
                      value={newWebhookUrl}
                      onChange={(e) => setNewWebhookUrl(e.target.value)}
                      placeholder="https://example.com/webhook"
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addWebhook();
                        }
                      }}
                    />
                    <Button variant="secondary" onClick={addWebhook}>
                      Add
                    </Button>
                  </div>
                </>
              );
            default:
              return null;
          }
        }}
      />
    </>
  );
}

type DeploymentSyncAnswer =
  | { ran: true; inserted: number; finished: number }
  | { ran: false; reason: string; error?: string }
  | undefined;

export function deploymentsNote(deployments: DeploymentSyncAnswer): string {
  if (!deployments) return "";
  if (deployments.ran) {
    if (deployments.inserted === 0) return "";
    return `; ${deployments.inserted} new ${deployments.inserted === 1 ? "deployment" : "deployments"} read`;
  }
  if (deployments.reason === "rate limited") return "; deployments wait for GitHub's rate limit";
  if (deployments.reason === "failed") return `; deployments could not be read: ${deployments.error ?? "GitHub did not answer"}`;
  return "";
}
