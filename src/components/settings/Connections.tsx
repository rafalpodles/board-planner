"use client";

import { useState } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { ApiProject } from "@/types";
import { CONNECTORS } from "@/ee/connectors";
import { isConfigured, type ConnectorId } from "@/ee/connectors/contract";
import type { RepositoryProvider } from "@/lib/repository";
import { BrandIcon, type BrandId } from "@/components/ui/BrandIcon";
import { Button } from "@/components/ui/Button";
import { IconButton } from "@/components/ui/IconButton";
import { ProBadge } from "@/components/ui/ProUpsell";
import { Pill } from "@/components/ui/Pill";
import { connectionHealth, formatDay, healthBadge, type ConnectionHealth } from "@/lib/connection-health";

export type IntegrationId =
  "github" | "gitlab" | ConnectorId | "channels" | "webhooks";

interface Definition {
  id: IntegrationId;
  brand: BrandId;
  name: string;
  blurb: string;
  isConfigured: (project: ApiProject) => boolean;
  summary: (project: ApiProject) => string;
  /**
   * True when the repository URL already implies this connection. Such a row is never
   * offered in the picker — pasting the URL is what adds it.
   */
  impliedByRepository?: (provider: RepositoryProvider) => boolean;
  /** What the board last learnt about the token, which can contradict "configured" (BP-1108) */
  health?: (project: ApiProject) => ConnectionHealth;
}

function stoppedSince(health: ConnectionHealth): string | null {
  if (health.state === "rejected") return formatDay(health.since);
  if (health.state === "expired") return formatDay(health.on);
  return null;
}

export const INTEGRATIONS: Definition[] = [
  {
    id: "github",
    brand: "github",
    name: "GitHub",
    blurb: "Link pull requests to tasks by key",
    isConfigured: (p) => !!p.githubTokenSet,
    summary: (p) => {
      if (!p.githubTokenSet) return "Needs an access token";
      const since = stoppedSince(connectionHealth(p.githubConnection));
      if (since) return `Pull requests stopped linking on ${since}`;
      return p.githubConnection?.missingAccess?.length ? "Linking pull requests, without CI results" : "Linking pull requests";
    },
    impliedByRepository: (provider) => provider === "github",
    health: (p) => connectionHealth(p.githubConnection),
  },
  {
    id: "gitlab",
    brand: "gitlab",
    name: "GitLab",
    blurb: "Link merge requests to tasks by key",
    isConfigured: (p) => !!p.gitlabTokenSet,
    summary: (p) => {
      if (!p.gitlabTokenSet) return "Needs an access token";
      const since = stoppedSince(connectionHealth(p.gitlabConnection));
      return since ? `Merge requests stopped linking on ${since}` : "Linking merge requests";
    },
    impliedByRepository: (provider) => provider === "gitlab",
    health: (p) => connectionHealth(p.gitlabConnection),
  },
  ...CONNECTORS.map((connector): Definition => ({
    id: connector.id,
    brand: connector.brand,
    name: connector.name,
    blurb: connector.blurb,
    isConfigured: (p) => isConfigured(connector, p),
    summary: (p) => String((p as unknown as Record<string, unknown>)[connector.target] || "Not configured yet"),
  })),
  {
    id: "channels",
    brand: "slack",
    name: "Team Channels",
    // Named apart from the personal grid under Notifications, which also says "Slack": this one
    // posts to a shared room and does not care who is watching what
    blurb: "Post board events to a shared Slack or Discord channel",
    isConfigured: (p) => (p.notificationChannels?.length ?? 0) > 0,
    summary: (p) => {
      const n = p.notificationChannels?.length ?? 0;
      return n === 0 ? "No channels yet" : `${n} channel${n === 1 ? "" : "s"}`;
    },
  },
  {
    id: "webhooks",
    brand: "webhook",
    name: "Webhooks",
    blurb: "POST board events to any URL",
    isConfigured: (p) => (p.webhooks?.length ?? 0) > 0,
    summary: (p) => {
      const n = p.webhooks?.length ?? 0;
      return n === 0
        ? "No endpoints yet"
        : `${n} endpoint${n === 1 ? "" : "s"}`;
    },
  },
];

interface Props {
  project: ApiProject;
  /** What the repository URL on screen resolves to, which may not be saved yet */
  repositoryProvider: RepositoryProvider;
  /** Rows the user added by hand this session; the rest are derived from the project */
  opened: IntegrationId[];
  /** Rows holding unsaved edits, kept on screen whatever the rest of the page says */
  unsaved: IntegrationId[];
  expanded: IntegrationId | null;
  onExpand: (id: IntegrationId | null) => void;
  onOpen: (id: IntegrationId) => void;
  onRemove: (id: IntegrationId) => void;
  renderBody: (id: IntegrationId) => React.ReactNode;
  /** Integrations this instance's plan does not include: badged Pro, never "Connected" */
  needsPro?: IntegrationId[];
}

/**
 * One list. A row expands where it sits, so the thing you just added is under the button
 * you pressed — the previous shape put the summary in one card and the vendor's form in
 * another below it, and the two disagreed about what was connected.
 */
export function Connections({
  project,
  repositoryProvider,
  opened,
  unsaved,
  expanded,
  onExpand,
  onOpen,
  onRemove,
  renderBody,
  needsPro = [],
}: Props) {
  const [picking, setPicking] = useState(false);

  const visible = INTEGRATIONS.filter(
    (i) =>
      i.isConfigured(project) ||
      i.impliedByRepository?.(repositoryProvider) ||
      opened.includes(i.id) ||
      unsaved.includes(i.id),
  );
  // A repository URL adds GitHub or GitLab on its own, but they stay in the picker anyway:
  // dropping them meant someone looking for "GitHub" found nothing and concluded it was gone
  const available = INTEGRATIONS.filter(
    (i) => !visible.some((v) => v.id === i.id),
  );

  return (
    <section className="mb-4 rounded-xl border border-border bg-bg-card">
      <header className="border-b border-border px-4 py-3">
        <h3 className="text-title-sm">Connections</h3>
        <p className="mt-0.5 text-sm text-text-muted">
          Where this board sends events, and what it reads back.
        </p>
      </header>

      <div className="divide-y divide-border">
        {visible.map((integration) => {
          const open = expanded === integration.id;
          const connected = integration.isConfigured(project);
          const unhealthy = connected && integration.health ? healthBadge(integration.health(project)) : null;
          const implied =
            integration.impliedByRepository?.(repositoryProvider) ?? false;

          return (
            <div key={integration.id}>
              <div className="flex items-center gap-3 px-4 py-3">
                <BrandIcon
                  brand={integration.brand}
                  className="h-5 w-5 shrink-0"
                />
                <button
                  type="button"
                  onClick={() => onExpand(open ? null : integration.id)}
                  aria-expanded={open}
                  className="focus-ring min-w-0 flex-1 rounded text-left"
                >
                  <span className="block text-sm font-medium">
                    {integration.name}
                  </span>
                  <span className="block truncate text-xs text-text-muted">
                    {integration.summary(project)}
                  </span>
                </button>

                {needsPro.includes(integration.id) ? (
                  <ProBadge />
                ) : unhealthy ? (
                  <Pill tone={unhealthy.tone === "danger" ? "danger" : "warning"}>{unhealthy.label}</Pill>
                ) : (
                  <Pill tone={connected ? "on" : "neutral"}>{connected ? "Connected" : "Not set up"}</Pill>
                )}

                {/* An implied row cannot be removed here — clearing the repository URL is
                    what removes it, and a button that silently did nothing would be worse */}
                {!implied && !connected && (
                  <IconButton
                    size="xs"
                    variant="dangerGhost"
                    onClick={() => onRemove(integration.id)}
                    aria-label={`Remove ${integration.name}`}
                  >
                    <X aria-hidden className="h-3.5 w-3.5" />
                  </IconButton>
                )}
                <IconButton
                  size="xs"
                  onClick={() => onExpand(open ? null : integration.id)}
                  aria-label={`${open ? "Collapse" : "Configure"} ${integration.name}`}
                >
                  {open ? <ChevronUp aria-hidden className="h-4 w-4" /> : <ChevronDown aria-hidden className="h-4 w-4" />}
                </IconButton>
              </div>

              {open && (
                <div className="space-y-4 px-4 pb-4">
                  {renderBody(integration.id)}
                </div>
              )}
            </div>
          );
        })}

        {visible.length === 0 && (
          <p className="px-4 py-6 text-center text-sm text-text-muted">
            Nothing connected yet. Paste a repository URL above, or add one of
            these:
          </p>
        )}
      </div>

      {available.length > 0 && (
        <div className="border-t border-border px-4 py-3">
          {/* On an empty project the options are the fastest thing to show, so they are
              already open rather than hidden behind a button */}
          {picking || visible.length === 0 ? (
            <div className="grid gap-2 sm:grid-cols-2">
              {available.map((integration) => (
                <button
                  key={integration.id}
                  type="button"
                  onClick={() => {
                    onOpen(integration.id);
                    onExpand(integration.id);
                    setPicking(false);
                  }}
                  className="focus-ring flex items-center gap-3 rounded-lg border border-border px-3 py-2.5 text-left transition-colors hover:border-primary hover:bg-primary/5"
                >
                  <BrandIcon
                    decorative
                    brand={integration.brand}
                    className="h-5 w-5 shrink-0"
                  />
                  <span className="min-w-0">
                    <span className="flex items-center gap-2 text-sm font-medium">
                      {integration.name}
                      {needsPro.includes(integration.id) && <ProBadge />}
                    </span>
                    <span className="block text-xs text-text-muted">
                      {integration.blurb}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setPicking(true)}
            >
              + Add Integration
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
