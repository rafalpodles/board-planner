// A stand-in for the Jira Cloud REST API v2, built from Atlassian's public documentation: search by
// JQL (only the clauses the sync writes), the statuses of a project, and Basic sign-in.
// Specs load its issues through POST /control and read what it was asked through GET /log.

import { readBody, serve } from "./stub-guard.mjs";

const PORT = Number(process.env.JIRA_STUB_PORT ?? 3996);
const LOOPBACK = "127.0.0.1";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const STATUSES = [
  { id: "10000", name: "To Do", statusCategory: { key: "new" } },
  { id: "10001", name: "In Progress", statusCategory: { key: "indeterminate" } },
  { id: "10002", name: "Waiting For Customer", statusCategory: { key: "indeterminate" } },
  { id: "10003", name: "Done", statusCategory: { key: "done" } },
];

const fresh = () => ({ account: "sync@example.com:jira-e2e-token", project: "ABC", issues: [], log: [], refuseWith: null });
let state = fresh();

function json(res, body, status = 200, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
}

const jiraTime = (at) => new Date(at).toISOString().replace("Z", "+0000");

function fieldsOf(issue) {
  return {
    summary: issue.summary,
    description: issue.description ?? null,
    status: STATUSES.find(({ name }) => name === (issue.status ?? "To Do")),
    priority: issue.priority ? { name: issue.priority } : null,
    duedate: issue.duedate ?? null,
    issuetype: { name: issue.type ?? "Story" },
    created: jiraTime(issue.created ?? issue.updated),
    updated: jiraTime(issue.updated),
    resolutiondate: issue.resolutiondate ? jiraTime(issue.resolutiondate) : null,
  };
}

function search({ jql, fields, maxResults = 50, nextPageToken }) {
  const project = /^project = "([A-Z0-9_]+)"/.exec(jql)?.[1];
  const since = /AND updated >= "-(\d+)m"/.exec(jql)?.[1];
  const finished = /\(statusCategory != Done OR updated >= "-(\d+)d"\)/.exec(jql)?.[1];
  if (!project || !(finished || since) || !jql.endsWith("ORDER BY updated ASC")) throw new Error(`a search the stub does not know: ${jql}`);

  const found = state.issues
    .filter((issue) => issue.key.startsWith(`${project}-`))
    .map((issue) => ({ id: issue.id, key: issue.key, at: new Date(issue.updated).getTime(), fields: fieldsOf(issue) }))
    .filter(({ at, fields: f }) => !finished || f.status.statusCategory.key !== "done" || at >= Date.now() - finished * DAY)
    .filter(({ at }) => !since || at >= Date.now() - since * MINUTE)
    .sort((a, b) => a.at - b.at);
  const from = Number(nextPageToken ?? 0);
  const to = from + maxResults;
  return {
    issues: found.slice(from, to).map(({ id, key, fields: all }) => ({
      id,
      key,
      ...(fields && { fields: Object.fromEntries(fields.map((name) => [name, all[name]])) }),
    })),
    isLast: to >= found.length,
    ...(to < found.length && { nextPageToken: String(to) }),
  };
}

serve({
  name: "jira stub",
  port: PORT,
  host: LOOPBACK,
  handler: async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${LOOPBACK}`);

    if (url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
      return;
    }
    if (req.method === "POST" && url.pathname === "/control") {
      state = { ...fresh(), ...JSON.parse((await readBody(req)) || "{}") };
      json(res, { ok: true });
      return;
    }
    if (url.pathname === "/log") {
      json(res, state.log);
      return;
    }

    const body = req.method === "GET" ? null : JSON.parse((await readBody(req)) || "{}");
    state.log.push({ method: req.method, path: url.pathname, body });

    if (req.headers.authorization !== `Basic ${Buffer.from(state.account).toString("base64")}`) {
      json(res, { errorMessages: ["Client must be authenticated to access this resource."] }, 401);
      return;
    }
    if (state.refuseWith) {
      json(res, { errorMessages: ["Refused"] }, state.refuseWith, { "Retry-After": "30" });
      return;
    }
    if (req.method === "POST" && url.pathname === "/rest/api/2/search/jql") {
      json(res, search(body));
      return;
    }
    const statuses = /^\/rest\/api\/2\/project\/([^/]+)\/statuses$/.exec(url.pathname);
    if (req.method === "GET" && statuses) {
      if (statuses[1] !== state.project) {
        json(res, { errorMessages: [`No project could be found with key '${statuses[1]}'.`] }, 404);
        return;
      }
      json(res, ["Story", "Bug"].map((name, id) => ({ id: String(id), name, subtask: false, statuses: STATUSES })));
      return;
    }

    json(res, { errorMessages: ["Not found"] }, 404);
  },
});
