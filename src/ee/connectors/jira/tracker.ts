// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import { jiraWikiToMarkdown } from "@/lib/import/jira-wiki";
import { ConnectorRefusal } from "../sync";
import { ItemRefusal, REREAD_MS, Unconfirmed, type Outgoing, type Refused, type RemoteItem, type StatusGroup, type Tracker, type TrackerStatus } from "../tracker/tracker";
import { JiraRefusal, JiraUnheard, NOT_JIRA, jiraFetch, type JiraAccount } from "./client";
import { JIRA_SOURCE } from "./definition";
import { markdownToJiraWiki } from "./markdown-to-wiki";

const PAGE_SIZE = 50;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,254}$/;
// An issue property is out of sight in Jira, and comes back with a search
const MARK = "board-planner";
const ISSUE_FIELDS = ["summary", "description", "status", "priority", "duedate", "issuetype", "created", "updated", "resolutiondate"];

interface JiraStatus {
  id: string;
  name: string;
  statusCategory?: { key?: string };
}

interface JiraIssue {
  id: string;
  key: string;
  properties?: Record<string, { task?: unknown } | undefined>;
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
    project?: { id?: string };
  };
}

interface JiraTransition {
  id: string;
  to: { id: string };
  hasScreen?: boolean;
  isAvailable?: boolean;
}

interface JiraItemType {
  name: string;
  subtask?: boolean;
  statuses: JiraStatus[];
}

const GROUPS: Record<string, StatusGroup> = { new: "todo", indeterminate: "active", done: "done" };

const statusOf = ({ id, name, statusCategory }: JiraStatus): TrackerStatus => ({
  id: String(id),
  name,
  group: GROUPS[statusCategory?.key ?? ""] ?? "todo",
});

function itemOf({ id, key, fields, properties }: JiraIssue): RemoteItem {
  const status = statusOf(fields.status);
  const madeFrom = properties?.[MARK]?.task;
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
    madeFrom: typeof madeFrom === "string" ? madeFrom : null,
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
export function siteOf(host: string): string {
  const { origin, pathname, hostname } = new URL(host);
  return hostname.endsWith(".atlassian.net") ? origin : `${origin}${pathname.replace(/\/+$/, "")}`;
}

/** What a board is connected to, as its sync remembers it */
export const targetOf = (host: string, projectKey: string) => `${siteOf(host)} ${projectKey.trim().toUpperCase()}`;

const PRIORITIES: Record<string, string> = { urgent: "Highest", high: "High", medium: "Medium", low: "Low" };
const FIELDS: Record<keyof Outgoing, string> = { title: "summary", description: "description", priority: "priority", dueDate: "duedate" };

function jiraFields({ title, description, priority, dueDate }: Outgoing): Record<string, unknown> {
  return {
    ...(title !== undefined && { summary: title }),
    ...(description !== undefined && { description: markdownToJiraWiki(description) }),
    ...(priority !== undefined && { priority: { name: PRIORITIES[priority] ?? priority } }),
    ...(dueDate !== undefined && { duedate: dueDate }),
  };
}

const MAX_EMPTY_PAGES = 10;
const UNHEARD = "Jira did not confirm that it made the issue. The next sync looks for it.";
const ABOUT_ONE_ISSUE = [400, 403, 404, 409, 413, 422];

function aboutIssue(err: unknown): unknown {
  if (!(err instanceof JiraRefusal) || !ABOUT_ONE_ISSUE.includes(err.jiraStatus)) return err;
  const said = [...err.reasons, ...Object.entries(err.fieldErrors).map(([field, reason]) => `${field}: ${reason}`)];
  return new ItemRefusal(said.length > 0 ? `Jira refused: ${said.join(" ")}` : err.message);
}

const isUnheard = (err: unknown) => err instanceof JiraUnheard || (err instanceof JiraRefusal && err.jiraStatus >= 500);

/** A write that Jira may have made without saying so */
async function write(account: JiraAccount, path: string, body: object, method?: "PUT"): Promise<void> {
  try {
    await jiraFetch<void>(account, path, body, method);
  } catch (err) {
    throw isUnheard(err) ? new Unconfirmed((err as Error).message, 502) : err;
  }
}

/** Jira refuses a whole write over one field that is not on the project's screen, so it goes again without it */
async function sendFields<T>(changes: Outgoing, send: (fields: Record<string, unknown>) => Promise<T>, needed?: keyof Outgoing): Promise<{ answer?: T; refused: Refused }> {
  const left = { ...changes };
  const refused: Refused = {};
  while (Object.keys(left).length > 0) {
    try {
      return { answer: await send(jiraFields(left)), refused };
    } catch (err) {
      const named = (Object.keys(left) as (keyof Outgoing)[]).filter((field) => err instanceof JiraRefusal && err.jiraStatus === 400 && FIELDS[field] in err.fieldErrors);
      if (named.length === 0 || (needed && named.includes(needed))) throw aboutIssue(err);
      for (const field of named) {
        refused[field] = (err as JiraRefusal).fieldErrors[FIELDS[field]];
        delete left[field];
      }
    }
  }
  return { refused };
}

export interface JiraTracker extends Tracker {
  /** The names of the project's issue types, without subtasks */
  itemTypes(): Promise<string[]>;
}

export function jiraTracker(signIn: JiraAccount, projectKeySetting: string): JiraTracker {
  const account = { ...signIn, host: siteOf(signIn.host) };
  const projectKey = projectKeySetting.trim().toUpperCase();
  if (!PROJECT_KEY.test(projectKey)) {
    throw new ConnectorRefusal("The Jira project key is the short one in front of an issue number, such as ABC in ABC-12.", 400);
  }

  const seen = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (err) {
      if (err instanceof JiraRefusal && err.jiraStatus === 404) {
        throw new ConnectorRefusal(`The Jira account cannot see a project ${projectKey} on this site.`, 502);
      }
      throw err;
    }
  };

  let types: Promise<JiraItemType[]> | undefined;
  const readTypes = () =>
    (types ??= seen(async () => {
      const answer = await jiraFetch<JiraItemType[]>(account, `project/${projectKey}/statuses`);
      if (!Array.isArray(answer)) throw new ConnectorRefusal(NOT_JIRA, 502);
      return answer;
    }));

  let id: Promise<string> | undefined;
  const projectId = () => (id ??= seen(async () => String((await jiraFetch<{ id: string }>(account, `project/${projectKey}`)).id)));

  return {
    source: JIRA_SOURCE,
    username: "connector-jira",
    displayName: "Jira Sync",
    site: account.host,
    target: targetOf(account.host, projectKey),
    types: { Story: "user-story", Task: "user-story", Bug: "bug", Epic: "epic" },

    async statuses() {
      return [...new Map((await readTypes()).flatMap((type) => type.statuses).map((status) => [String(status.id), statusOf(status)])).values()];
    },

    async itemTypes() {
      return (await readTypes()).filter(({ subtask }) => !subtask).map(({ name }) => name);
    },

    async *changedSince(since, finishedSince) {
      const jql = changedSinceJql(projectKey, since, finishedSince);
      let nextPageToken: string | undefined;
      let emptyPages = 0;
      do {
        const page = await jiraFetch<{ issues: JiraIssue[]; nextPageToken?: string; isLast?: boolean }>(account, "search/jql", {
          jql,
          fields: ISSUE_FIELDS,
          properties: [MARK],
          maxResults: PAGE_SIZE,
          ...(nextPageToken && { nextPageToken }),
        });
        if (!Array.isArray(page?.issues)) throw new ConnectorRefusal(NOT_JIRA, 502);
        yield page.issues.map(itemOf);
        const next = page.isLast ? undefined : page.nextPageToken;
        emptyPages = page.issues.length === 0 ? emptyPages + 1 : 0;
        if (next && (next === nextPageToken || emptyPages > MAX_EMPTY_PAGES)) throw new ConnectorRefusal(NOT_JIRA, 502);
        nextPageToken = next;
      } while (nextPageToken);
    },

    async item(issueId) {
      try {
        const issue = await jiraFetch<JiraIssue>(account, `issue/${issueId}?fields=${[...ISSUE_FIELDS, "project"].join(",")}&properties=${MARK}`);
        return String(issue.fields.project?.id) === (await projectId()) ? itemOf(issue) : null;
      } catch (err) {
        if (err instanceof JiraRefusal && err.jiraStatus === 404) return null;
        throw aboutIssue(err);
      }
    },

    readsBack: (description) => jiraWikiToMarkdown(markdownToJiraWiki(description)),

    async edit(issueId, changes) {
      return (await sendFields(changes, (fields) => write(account, `issue/${issueId}`, { fields }, "PUT"))).refused;
    },

    async move(issueId, statusIds) {
      try {
        const { transitions } = await jiraFetch<{ transitions: JiraTransition[] }>(account, `issue/${issueId}/transitions`);
        const open = transitions.filter(({ isAvailable }) => isAvailable !== false).sort((a, b) => Number(!!a.hasScreen) - Number(!!b.hasScreen));
        let refusal: ItemRefusal | null = null;
        for (const statusId of statusIds) {
          const way = open.find(({ to }) => String(to.id) === statusId);
          if (!way) continue;
          try {
            await write(account, `issue/${issueId}/transitions`, { transition: { id: way.id } });
            return statusId;
          } catch (err) {
            const about = aboutIssue(err);
            if (!(about instanceof ItemRefusal)) throw err;
            refusal ??= about;
          }
        }
        if (refusal) throw refusal;
        return null;
      } catch (err) {
        throw aboutIssue(err);
      }
    },

    async create(type, taskId, values) {
      try {
        const { answer, refused } = await sendFields(values, (fields) =>
          jiraFetch<{ id: string; key: string }>(account, "issue", {
            fields: { ...fields, project: { key: projectKey }, issuetype: { name: type } },
            properties: [{ key: MARK, value: { task: taskId } }],
          }),
          "title"
        );
        if (!answer?.key) throw new Unconfirmed(UNHEARD, 502);
        return { id: String(answer.id), key: answer.key, refused };
      } catch (err) {
        throw isUnheard(err) ? new Unconfirmed(UNHEARD, 502) : err;
      }
    },
  };
}
