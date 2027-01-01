// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import { jiraWikiToMarkdown } from "@/lib/import/jira-wiki";
import { ConnectorRefusal } from "../sync";
import { REREAD_MS, type RemoteItem, type StatusGroup, type Tracker, type TrackerStatus } from "../tracker/tracker";
import { JiraRefusal, NOT_JIRA, jiraFetch, type JiraAccount } from "./client";
import { JIRA_SOURCE } from "./definition";

const PAGE_SIZE = 50;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,254}$/;
const ISSUE_FIELDS = ["summary", "description", "status", "priority", "duedate", "issuetype", "created", "updated", "resolutiondate"];

interface JiraStatus {
  id: string;
  name: string;
  statusCategory?: { key?: string };
}

interface JiraIssue {
  id: string;
  key: string;
  fields: {
    summary?: string | null;
    description?: string | null;
    status: JiraStatus;
    priority?: { name?: string } | null;
    duedate?: string | null;
    issuetype?: { name?: string } | null;
    created: string;
    updated: string;
    resolutiondate?: string | null;
  };
}

const GROUPS: Record<string, StatusGroup> = { new: "todo", indeterminate: "active", done: "done" };

const statusOf = ({ id, name, statusCategory }: JiraStatus): TrackerStatus => ({
  id: String(id),
  name,
  group: GROUPS[statusCategory?.key ?? ""] ?? "todo",
});

function itemOf({ id, key, fields }: JiraIssue): RemoteItem {
  const status = statusOf(fields.status);
  return {
    id: String(id),
    key,
    title: fields.summary ?? "",
    description: jiraWikiToMarkdown(fields.description ?? ""),
    status,
    priority: fields.priority?.name ?? null,
    dueDate: fields.duedate ?? null,
    type: fields.issuetype?.name ?? "",
    createdAt: new Date(fields.created),
    updatedAt: new Date(fields.updated),
    finishedAt: status.group === "done" && fields.resolutiondate ? new Date(fields.resolutiondate) : null,
  };
}

// Minutes back from now: a date in JQL is read in the account's own time zone
export function changedSinceJql(projectKey: string, since: Date | null, finishedSince: Date, now = Date.now()): string {
  const ago = (from: number, unit: number) => Math.max(1, Math.ceil((now - from) / unit));
  const clauses = [`project = "${projectKey}"`, `(statusCategory != Done OR updated >= "-${ago(finishedSince.getTime(), DAY_MS)}d")`];
  if (since) clauses.push(`updated >= "-${ago(since.getTime() - REREAD_MS, MINUTE_MS)}m"`);
  return `${clauses.join(" AND ")} ORDER BY updated ASC`;
}

// An address copied from the browser names a page; only the gateway Atlassian has for scoped tokens needs its path
function siteOf(host: string): string {
  const { origin, pathname, hostname } = new URL(host);
  return hostname.endsWith(".atlassian.net") ? origin : `${origin}${pathname.replace(/\/+$/, "")}`;
}

export function jiraTracker(signIn: JiraAccount, projectKeySetting: string): Tracker {
  const account = { ...signIn, host: siteOf(signIn.host) };
  const projectKey = projectKeySetting.trim().toUpperCase();
  if (!PROJECT_KEY.test(projectKey)) {
    throw new ConnectorRefusal("The Jira project key is the short one in front of an issue number, such as ABC in ABC-12.", 400);
  }

  return {
    source: JIRA_SOURCE,
    username: "connector-jira",
    displayName: "Jira Sync",
    site: account.host,
    target: `${account.host} ${projectKey}`,
    types: { Story: "user-story", Task: "user-story", Bug: "bug", Epic: "epic" },

    async statuses() {
      try {
        const types = await jiraFetch<{ statuses: JiraStatus[] }[]>(account, `project/${projectKey}/statuses`);
        if (!Array.isArray(types)) throw new ConnectorRefusal(NOT_JIRA, 502);
        return [...new Map(types.flatMap((type) => type.statuses).map((status) => [String(status.id), statusOf(status)])).values()];
      } catch (err) {
        if (err instanceof JiraRefusal && err.jiraStatus === 404) {
          throw new ConnectorRefusal(`The Jira account cannot see a project ${projectKey} on this site.`, 502);
        }
        throw err;
      }
    },

    async *changedSince(since, finishedSince) {
      const jql = changedSinceJql(projectKey, since, finishedSince);
      let nextPageToken: string | undefined;
      do {
        const page = await jiraFetch<{ issues: JiraIssue[]; nextPageToken?: string; isLast?: boolean }>(account, "search/jql", {
          jql,
          fields: ISSUE_FIELDS,
          maxResults: PAGE_SIZE,
          ...(nextPageToken && { nextPageToken }),
        });
        if (!Array.isArray(page?.issues)) throw new ConnectorRefusal(NOT_JIRA, 502);
        yield page.issues.map(itemOf);
        nextPageToken = page.isLast ? undefined : page.nextPageToken;
      } while (nextPageToken);
    },
  };
}
