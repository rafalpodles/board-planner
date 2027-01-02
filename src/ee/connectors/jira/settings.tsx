// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { useApi } from "@/hooks/use-api";
import { effectiveColumns } from "@/lib/columns";
import { timeAgo } from "@/lib/time";
import { clearsStoredToken } from "@/lib/host-bound-secrets";
import { useToast } from "@/components/ui/Toast";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Button } from "@/components/ui/Button";
import type { ApiProject } from "@/types";
import {
  ConnectorPanel,
  useConnectorSettings,
  type ConnectorHost,
  type ConnectorPanelProps,
  type ConnectorSettings,
} from "../ConnectorSettings";
import { missingSettings } from "../contract";
import { jira as connector } from "./definition";
import type { JiraStatusChoice, JiraSyncState } from "./sync";

export function useJiraSettings(host: ConnectorHost): ConnectorSettings {
  return useConnectorSettings(connector, host);
}

export function JiraPanel({ jira, ...props }: ConnectorPanelProps & { jira: ConnectorSettings }) {
  return (
    <ConnectorPanel {...props} settings={jira}>
      {(disconnect) => <JiraForm {...props} jira={jira} disconnect={disconnect} />}
    </ConnectorPanel>
  );
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

interface SyncAnswer {
  created: number;
  updated: number;
  sent: number;
  problems: number;
  more: boolean;
}

function outcomeOf({ created, updated, sent, problems, more }: SyncAnswer): string {
  const parts = [
    created + updated > 0 && `${plural(created, "task")} created and ${updated} updated from Jira`,
    sent > 0 && `${plural(sent, "task")} sent to Jira`,
    problems > 0 && `${plural(problems, "change")} could not be made`,
    more && "sync again for the rest",
  ].filter(Boolean);
  return created + updated + sent + problems > 0 ? parts.join("; ") : ["No changes since the last sync", ...parts].join("; ");
}

function JiraForm({
  projectId,
  project,
  jira,
  fail,
  disconnect,
}: Omit<ConnectorPanelProps, "replaceProject"> & { jira: ConnectorSettings; disconnect: ReactNode }) {
  const api = useApi();
  const { toast } = useToast();
  const { draft, syncing, setSyncing } = jira;
  const text = (name: string) => String(draft.value[name]);
  const field = (name: string) => ({
    value: text(name),
    dirty: draft.isDirty(name),
    onChange: (e: { target: { value: string } }) => draft.set(name, e.target.value),
  });
  const ready = missingSettings(connector, { ...project, jiraToken: project.jiraTokenSet }).length === 0;

  const [state, setState] = useState<JiraSyncState | null>(null);
  useEffect(() => {
    if (!ready || syncing) return;
    let current = true;
    api.get(`/api/projects/${projectId}/jira/sync`).then(
      (answer) => current && setState(answer),
      () => current && setState(null)
    );
    return () => {
      current = false;
    };
  }, [api, projectId, ready, syncing, project]);

  const sync = async () => {
    setSyncing(true);
    try {
      const answer: SyncAnswer = await api.post(`/api/projects/${projectId}/jira/sync`, {}, { relayed: true });
      toast(outcomeOf(answer), answer.problems > 0 || answer.more ? "info" : "success");
    } catch (err) {
      fail(err, "Jira sync failed");
    } finally {
      setSyncing(false);
    }
  };

  return (
    <>
      <p className="text-body text-text-muted">
        Keeps this board and one Jira Cloud project the same: titles, statuses, priorities and due dates go both ways, and
        of two changes to the same field the later one stays. Every unfinished issue comes, and the ones finished in the
        last 30 days.
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label="Site" {...field("jiraHost")} placeholder="https://your-team.atlassian.net" />
        <Input label="Jira Project Key" {...field("jiraProjectKey")} placeholder="ABC, as in ABC-12" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label="Account E-Mail" type="email" {...field("jiraEmail")} placeholder="you@example.com" />
        <Input
          label="API Token"
          type="password"
          {...field("jiraToken")}
          placeholder={project.jiraTokenSet ? "Set. Enter a new token to replace" : "Jira API token"}
        />
      </div>
      {project.jiraTokenSet && clearsStoredToken(text("jiraHost"), String(draft.baseline.jiraHost), text("jiraToken"), "") && (
        <p className="text-body text-warning">
          The stored token was issued for the old site. Saving a new site clears it: enter the token for the new site, or
          it will have to be re-entered before the next sync. The status mapping starts over too.
        </p>
      )}
      <p className="text-meta text-text-muted">
        Jira shows the sync only what this account can see.{" "}
        <a
          className="text-primary underline"
          href="https://id.atlassian.com/manage-profile/security/api-tokens"
          target="_blank"
          rel="noreferrer"
        >
          Create an API token at Atlassian
        </a>
      </p>
      {ready && <JiraChoices projectId={projectId} project={project} jira={jira} />}
      <div className="flex flex-wrap items-center gap-2">
        {ready && (
          <Button size="sm" variant="secondary" disabled={syncing || draft.count > 0} onClick={sync}>
            {syncing ? "Syncing…" : "Sync Now"}
          </Button>
        )}
        {disconnect}
        {ready && draft.count > 0 && <span className="text-meta text-text-muted">Save your changes before syncing.</span>}
      </div>
      {ready && state && <SyncState projectKey={project.key} state={state} makesIssues={!!project.jiraIssueType} />}
    </>
  );
}

const minutes = (ms: number) => plural(Math.round(ms / 60_000), "minute");

const clockTime = (at: Date) =>
  at.toLocaleString([], {
    ...(at.toDateString() !== new Date().toDateString() && { day: "numeric", month: "short" }),
    hour: "2-digit",
    minute: "2-digit",
  });

function rhythmOf({ everyMs, automatic, syncedAt }: JiraSyncState): string {
  if (!syncedAt) return everyMs ? `Not synced yet. After the first Sync Now it runs by itself every ${minutes(everyMs)}.` : "Not synced yet.";
  return `Last synced ${timeAgo(syncedAt)}.${automatic ? ` Runs by itself every ${minutes(everyMs)}.` : ""}`;
}

function SyncState({ projectKey, state, makesIssues }: { projectKey: string; state: JiraSyncState; makesIssues: boolean }) {
  const { everyMs, automatic, syncedAt, error, pausedUntil, problems, problemCount } = state;
  return (
    <div className="space-y-2" data-testid="jira-sync-state">
      <p className="text-meta text-text-muted">{rhythmOf(state)}</p>
      {error && (
        <p role="alert" className="text-body text-danger">
          The last sync stopped: {error}
          {pausedUntil && ` ${automatic ? "It goes on by itself" : "Try again"} after ${clockTime(new Date(pausedUntil))}.`}
          {everyMs > 0 && syncedAt && !automatic && " It goes on by itself once the e-mail or the token is corrected."}
        </p>
      )}
      {problemCount > 0 && (
        <>
          <h4 className="text-body-strong text-text-muted">Not in Step with Jira ({problemCount})</h4>
          <ul className="divide-y divide-border rounded-control border border-border text-body">
            {problems.map(({ taskNumber, title, problem }) => (
              <li key={taskNumber} className="space-y-1 px-4 py-2">
                <Link href={`/projects/${projectKey}/tasks/${taskNumber}`} className="block break-words text-primary hover:underline">
                  {projectKey}-{taskNumber} {title}
                </Link>
                <p className="break-words text-text-muted">{problem}</p>
              </li>
            ))}
          </ul>
          <p className="text-meta text-text-muted">
            {problemCount > problems.length && `The newest ${problems.length} are shown. `}
            Each is tried again when the task or its issue changes.{makesIssues && " A task Jira would not make an issue from is also tried every hour."}
          </p>
        </>
      )}
    </div>
  );
}

const automaticLabel = (column: string | undefined) => (column ? `Automatic (${column})` : "Choose a column");

interface Choices {
  statuses: JiraStatusChoice[];
  issueTypes: string[];
}

function JiraChoices({ projectId, project, jira }: { projectId: string; project: ApiProject; jira: ConnectorSettings }) {
  const api = useApi();
  const [offered, setOffered] = useState<Choices | null>(null);
  const [error, setError] = useState("");
  const { draft } = jira;
  const chosen = draft.value.jiraStatuses as Record<string, string>;
  const columns = effectiveColumns(project.columns);

  // Read again after every save, since a new token changes nothing else that shows
  useEffect(() => {
    let current = true;
    setError("");
    api
      .get(`/api/projects/${projectId}/jira/statuses`, { relayed: true })
      .then((answer: Choices) => current && setOffered(answer))
      .catch((err: unknown) => current && setError(err instanceof Error ? err.message : "The statuses could not be read from Jira."));
    return () => {
      current = false;
    };
  }, [api, projectId, project]);

  const choose = (statusId: string, columnId: string) => {
    const { [statusId]: _previous, ...rest } = chosen;
    draft.set("jiraStatuses", columnId ? { ...rest, [statusId]: columnId } : rest);
  };

  if (error) {
    return (
      <p role="alert" className="text-body text-danger">
        {error}
      </p>
    );
  }
  if (!offered) {
    return (
      <p role="status" className="text-body text-text-muted">
        Reading the statuses from Jira…
      </p>
    );
  }

  const type = String(draft.value.jiraIssueType);
  const types = type && !offered.issueTypes.includes(type) ? [type, ...offered.issueTypes] : offered.issueTypes;

  return (
    <>
      <div className="space-y-2">
        <h4 className="flex items-center gap-2 text-body-strong text-text-muted">
          Status Mapping
          {draft.isDirty("jiraStatuses") && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-warning" title="Unsaved" />}
        </h4>
        <ul className="divide-y divide-border rounded-control border border-border text-body" data-testid="jira-statuses">
          {offered.statuses.map((status) => (
            <li key={status.id} className="flex items-center gap-4 px-4 py-2">
              <span className="min-w-0 flex-1 break-words">{status.name}</span>
              <Select
                size="sm"
                wrapperClassName="w-44 shrink-0 sm:w-64"
                aria-label={`Column for ${status.name}`}
                value={chosen[status.id] ?? ""}
                onChange={(e) => choose(status.id, e.target.value)}
                options={[
                  { value: "", label: automaticLabel(columns.find(({ id }) => id === status.automatic)?.label) },
                  ...columns.map(({ id, label }) => ({ value: id, label })),
                ]}
              />
            </li>
          ))}
        </ul>
        <p className="text-meta text-text-muted">
          A column chosen here applies from the next change of an issue&apos;s status. Tasks already on the board stay where they are.
        </p>
      </div>
      <div className="space-y-2">
        <Select
          label="New Tasks in Jira"
          dirty={draft.isDirty("jiraIssueType")}
          value={type}
          onChange={(e) => draft.set("jiraIssueType", e.target.value)}
          options={[{ value: "", label: "Do not create issues" }, ...types.map((name) => ({ value: name, label: `Create as ${name}` }))]}
        />
        <p className="text-meta text-text-muted">
          Applies to tasks made here after you save this. Their descriptions are sent too, until somebody edits them in Jira.
        </p>
      </div>
    </>
  );
}
