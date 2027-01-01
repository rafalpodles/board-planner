// A stand-in for the Jira Cloud REST API v2, built from Atlassian's public documentation: search by
// JQL (only the clauses the sync writes), the statuses of a project, reading, editing, moving and making
// one issue, and Basic sign-in.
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

const fresh = () => ({ account: "sync@example.com:jira-e2e-token", project: "ABC", issues: [], log: [], refuseWith: null, offScreen: [], ways: null });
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

const PROJECT_NUMBER = "10";
const PRIORITIES = ["Highest", "High", "Medium", "Low", "Lowest"];

const answerOf = (issue, names) => {
  const all = { ...fieldsOf(issue), project: { id: PROJECT_NUMBER } };
  return {
    id: issue.id,
    key: issue.key,
    fields: names ? Object.fromEntries(names.map((name) => [name, all[name]])) : all,
    ...(issue.properties && { properties: issue.properties }),
  };
};

/** What Jira finds wrong with a write, in the shape it says it in */
function errorsIn(fields) {
  const errors = {};
  for (const name of Object.keys(fields)) {
    if (state.offScreen.includes(name)) errors[name] = `Field '${name}' cannot be set. It is not on the appropriate screen, or unknown.`;
  }
  if (fields.priority && !PRIORITIES.includes(fields.priority.name)) errors.priority = "Specify a valid value for priority";
  return Object.keys(errors).length > 0 ? { errorMessages: [], errors } : null;
}

function write(issue, { summary, description, priority, duedate }) {
  if (summary !== undefined) issue.summary = summary;
  if (description !== undefined) issue.description = description;
  if (priority !== undefined) issue.priority = priority.name;
  if (duedate !== undefined) issue.duedate = duedate;
  issue.updated = new Date().toISOString();
}

function oneIssue(req, res, url, body) {
  const [, id, transitions] = /^\/rest\/api\/2\/issue(?:\/([^/]+)(\/transitions)?)?$/.exec(url.pathname) ?? [];
  if (!id && req.method === "POST") {
    const errors = errorsIn(body.fields);
    if (errors) return json(res, errors, 400);
    const number = Math.max(0, ...state.issues.map(({ key }) => Number(key.split("-")[1]))) + 1;
    const issue = {
      id: String(95000 + number),
      key: `${state.project}-${number}`,
      type: body.fields.issuetype.name,
      properties: Object.fromEntries((body.properties ?? []).map(({ key, value }) => [key, value])),
    };
    write(issue, body.fields);
    state.issues.push({ ...issue, created: issue.updated });
    return json(res, { id: issue.id, key: issue.key }, 201);
  }
  const issue = state.issues.find((one) => one.id === id);
  if (!issue) return json(res, { errorMessages: ["Issue does not exist or you do not have permission to see it."] }, 404);
  const ways = STATUSES.filter(({ name }) => name !== (issue.status ?? "To Do") && (!state.ways || state.ways.includes(name)));
  if (req.method === "GET" && !transitions) return json(res, answerOf(issue, url.searchParams.get("fields")?.split(",")));
  if (req.method === "GET") {
    return json(res, { transitions: ways.map((to) => ({ id: `9${to.id}`, name: to.name, to, hasScreen: false, isAvailable: true })) });
  }
  if (req.method === "POST") {
    const to = ways.find((way) => `9${way.id}` === body.transition.id);
    if (!to) return json(res, { errorMessages: ["It seems that you have tried to perform an illegal workflow operation."] }, 400);
    issue.status = to.name;
    issue.updated = new Date().toISOString();
    return res.writeHead(204).end();
  }
  const errors = errorsIn(body.fields);
  if (errors) return json(res, errors, 400);
  write(issue, body.fields);
  return res.writeHead(204).end();
}

function search({ jql, fields, maxResults = 50, nextPageToken }) {
  const project = /^project = "([A-Z0-9_]+)"/.exec(jql)?.[1];
  const since = /AND updated >= "-(\d+)m"/.exec(jql)?.[1];
  const finished = /\(statusCategory != Done OR updated >= "-(\d+)d"\)/.exec(jql)?.[1];
  if (!project || !(finished || since) || !jql.endsWith("ORDER BY updated ASC")) throw new Error(`a search the stub does not know: ${jql}`);

  const found = state.issues
    .filter((issue) => issue.key.startsWith(`${project}-`))
    .map((issue) => ({ issue, at: new Date(issue.updated).getTime(), fields: fieldsOf(issue) }))
    .filter(({ at, fields: f }) => !finished || f.status.statusCategory.key !== "done" || at >= Date.now() - finished * DAY)
    .filter(({ at }) => !since || at >= Date.now() - since * MINUTE)
    .sort((a, b) => a.at - b.at);
  const from = Number(nextPageToken ?? 0);
  const to = from + maxResults;
  return {
    issues: found.slice(from, to).map(({ issue }) => answerOf(issue, fields)),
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
    if (url.pathname === "/issues") {
      json(res, state.issues);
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
    if (/^\/rest\/api\/2\/issue(\/|$)/.test(url.pathname)) {
      oneIssue(req, res, url, body);
      return;
    }
    if (req.method === "GET" && url.pathname === `/rest/api/2/project/${state.project}`) {
      json(res, { id: PROJECT_NUMBER, key: state.project });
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
