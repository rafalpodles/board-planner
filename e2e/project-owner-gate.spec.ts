import { test, expect, type APIRequestContext, type APIResponse, type Browser } from "@playwright/test";
import mongoose from "mongoose";
import { SAME_ORIGIN } from "./api";
import {
  ADMIN_ID,
  ADMIN_USERNAME,
  E2E_MONGODB_URI,
  FIELDS,
  MEMBER_ID,
  MEMBER_USERNAME,
  OWNER_ID,
  OWNER_USERNAME,
  PROJECT_AGENT_ID,
  PROJECT_ID,
  PROJECT_KEY,
  SIBLING_TASK_ID,
  WORKER_ID,
  seed,
  seedAgents,
  seedCustomFields,
  seedMachine,
  seedRuns,
} from "./seed";
import { signInContext } from "./session";
import { useLicenceKey } from "./licence-key";
import { scanInlineOwnerChecks, scanOwnerGatedRoutes } from "./owner-gated-routes";

/**
 * BP-699, BP-1179. Every route + method whose guard names an administration permission, driven once by a genuine board owner (a Grant
 * `relation: "owner"`, no instance standing) and once by a plain member. The instance admin
 * bypasses grant resolution, so it is kept out: only the owner persona can exercise the
 * owner preset these routes depend on.
 *
 * The list is scanned from `src/app/api/**\/route.ts` at collection time. A route with no recipe
 * below fails, so a new owner-gated route cannot join the product without joining this spec.
 *
 * Each recipe is the cheapest request that gets past the gate and makes the handler answer in its
 * own words — a validation 400, a read, or a refusal only the handler can compose — so a gate that
 * refused everybody fails here, and nothing leaves the rig.
 */

type Recipe = {
  setup?: () => Promise<void>;
  send: (request: APIRequestContext, path: string) => Promise<APIResponse>;
  handled: { status: number; body: RegExp };
};

async function inDb<T>(work: (db: NonNullable<typeof mongoose.connection.db>) => Promise<T>): Promise<T> {
  await mongoose.connect(E2E_MONGODB_URI);
  try {
    return await work(mongoose.connection.db!);
  } finally {
    await mongoose.disconnect();
  }
}

async function onProject(update: Record<string, unknown>) {
  await inDb((db) => db.collection("projects").updateOne({ _id: PROJECT_ID }, { $set: update }));
}

const PROBE_SERVER = "gate-probe";

const probeServer = () =>
  onProject({
    "pm.mcpServers": [
      {
        name: PROBE_SERVER,
        url: "https://mcp.example.com/mcp",
        authType: "bearer",
        authToken: "",
        enabled: true,
        allowWrites: false,
        toolAllowlist: [],
        oauth: { status: "connected", accessToken: "", refreshToken: "", clientId: "" },
      },
    ],
  });

const get = (request: APIRequestContext, path: string) => request.get(path);
const withBody =
  (method: "post" | "put" | "patch" | "delete", data: unknown) => (request: APIRequestContext, path: string) =>
    request[method](path, { headers: SAME_ORIGIN, data });

const JSON_ARRAY = /^\[/;

const RECIPES: Record<string, Recipe> = {
  "DELETE /api/projects/[projectId]": {
    // The one gated action with no validation to stop at. seed() runs before every test, so the
    // seeded board is the throwaway, and the member is always refused before the owner deletes it.
    send: (request, path) => request.delete(path, { headers: SAME_ORIGIN }),
    handled: { status: 200, body: /Project deleted/ },
  },
  "GET /api/projects/[projectId]/audit": { send: get, handled: { status: 200, body: JSON_ARRAY } },
  "GET /api/projects/[projectId]/audit/export": { send: get, handled: { status: 200, body: /^createdAt,actor,action,detail\r\n/ } },
  "POST /api/projects/[projectId]/import": { send: withBody("post", {}), handled: { status: 400, body: /The bundle must be an object/ } },
  // The check the settings page makes before the download: it answers without exporting or recording anything (BP-1011)
  "GET /api/projects/[projectId]/export": {
    send: (request, path) => request.get(`${path}?check=1`),
    handled: { status: 204, body: /^$/ },
  },
  "DELETE /api/projects/[projectId]/categories": {
    send: withBody("delete", {}),
    handled: { status: 400, body: /name is required/ },
  },
  "POST /api/projects/[projectId]/coda/sync": {
    // The suite's server has no licence, so past the owner gate it is the plan that refuses (BP-651)
    send: withBody("post", {}),
    handled: { status: 402, body: /requires a plan upgrade/ },
  },
  "GET /api/projects/[projectId]/jira/statuses": { send: get, handled: { status: 402, body: /requires a plan upgrade/ } },
  "GET /api/projects/[projectId]/jira/sync": { send: get, handled: { status: 402, body: /requires a plan upgrade/ } },
  "POST /api/projects/[projectId]/jira/sync": {
    send: withBody("post", {}),
    handled: { status: 402, body: /requires a plan upgrade/ },
  },
  "POST /api/projects/[projectId]/column-rules/preview": {
    send: withBody("post", { columnRules: "none" }),
    handled: { status: 400, body: /columnRules must be an array/ },
  },
  "GET /api/projects/[projectId]/columns": {
    send: get,
    handled: { status: 200, body: /"id":"in_progress"/ },
  },
  "PUT /api/projects/[projectId]/columns": {
    send: withBody("put", { columns: [] }),
    handled: { status: 400, body: /columns must be an array of 1-12 entries/ },
  },
  "POST /api/projects/[projectId]/columns": {
    send: withBody("post", { label: "QA", role: "nonsense" }),
    handled: { status: 400, body: /Column role must be one of/ },
  },
  "PATCH /api/projects/[projectId]/columns/[columnId]": {
    send: withBody("patch", {}),
    handled: { status: 400, body: /Column labels must be 1-40 chars/ },
  },
  "DELETE /api/projects/[projectId]/custom-fields/[fieldId]": {
    // A well-formed id no field has: the handler answers with the board's fields and removes nothing
    send: (request, path) => request.delete(path, { headers: SAME_ORIGIN }),
    handled: { status: 200, body: JSON_ARRAY },
  },
  // A single-organisation instance: the owner is told the operator's secret signs, and is never shown it (BP-669)
  "GET /api/projects/[projectId]/webhooks/signing-secret": {
    send: get,
    handled: { status: 200, body: /^\{"signing":"instance"\}$/ },
  },
  "POST /api/projects/[projectId]/webhooks/signing-secret": {
    send: withBody("post", {}),
    handled: { status: 409, body: /signs with one secret set by its operator/ },
  },
  "GET /api/projects/[projectId]/members": {
    send: get,
    handled: { status: 200, body: new RegExp(`"username":"${OWNER_USERNAME}"[^}]*"relation":"owner"`) },
  },
  "PUT /api/projects/[projectId]/members": {
    send: withBody("put", {}),
    handled: { status: 400, body: /userId and a relation are required/ },
  },
  "DELETE /api/projects/[projectId]/members": {
    send: (request, path) => request.delete(path, { headers: SAME_ORIGIN }),
    handled: { status: 400, body: /userId is required/ },
  },
  // BP-862: which identity provider groups give which role on the board
  "GET /api/projects/[projectId]/group-roles": {
    send: get,
    handled: { status: 200, body: /^\{"map":\[\],"hasProvider":(true|false)\}$/ },
  },
  "PUT /api/projects/[projectId]/group-roles": {
    send: withBody("put", { map: "not a list" }),
    handled: { status: 400, body: /map must be a list of groups and roles/ },
  },
  "GET /api/projects/[projectId]/invitations": { send: get, handled: { status: 200, body: JSON_ARRAY } },
  "POST /api/projects/[projectId]/invitations": {
    send: withBody("post", {}),
    handled: { status: 400, body: /Enter the address to invite/ },
  },
  "DELETE /api/projects/[projectId]/invitations/[invitationId]": {
    send: (request, path) => request.delete(path, { headers: SAME_ORIGIN }),
    handled: { status: 404, body: /Invitation not found/ },
  },
  "GET /api/projects/[projectId]/members/candidates": {
    // The instance admin holds no grant on the board, so the lookup must offer it
    send: (request, path) => request.get(`${path}?q=${ADMIN_USERNAME.slice(0, 3)}`),
    handled: { status: 200, body: new RegExp(`"username":"${ADMIN_USERNAME}"`) },
  },
  "GET /api/projects/[projectId]/notifications": { send: get, handled: { status: 200, body: JSON_ARRAY } },
  "POST /api/projects/[projectId]/notifications": {
    send: withBody("post", {}),
    handled: { status: 400, body: /Type must be one of/ },
  },
  "PUT /api/projects/[projectId]/notifications": {
    send: withBody("put", {}),
    handled: { status: 400, body: /channelId is required/ },
  },
  "DELETE /api/projects/[projectId]/notifications": {
    send: withBody("delete", {}),
    handled: { status: 400, body: /channelId is required/ },
  },
  "POST /api/projects/[projectId]/pm/mcp-oauth/disconnect": {
    // Clears the tokens of a server seeded for this test only; nothing is called
    setup: probeServer,
    send: withBody("post", { name: PROBE_SERVER }),
    handled: { status: 200, body: /"ok":true/ },
  },
  "POST /api/projects/[projectId]/pm/mcp-oauth/start": {
    // A bearer server is refused before discovery, which is the step that would reach the network
    setup: probeServer,
    send: withBody("post", { name: PROBE_SERVER }),
    handled: { status: 400, body: /does not use OAuth auth/ },
  },
  "POST /api/projects/[projectId]/pm/mcp-test": {
    // No url is refused before an McpClient is built
    send: withBody("post", { url: "" }),
    handled: { status: 400, body: /url must be a public https URL/ },
  },
  "POST /api/projects/[projectId]/pm/review": {
    // With the PM switched off the handler refuses before it takes a turn or calls the model
    setup: () => onProject({ "pm.enabled": false }),
    send: withBody("post", {}),
    handled: { status: 409, body: /PM agent is not enabled for this project/ },
  },
  "GET /api/projects/[projectId]/pm/usage": {
    send: get,
    handled: { status: 200, body: /"maxCallsPerTurn"/ },
  },
  "DELETE /api/projects/[projectId]/sprints/[sprintId]": {
    // A well-formed id no sprint has: the handler looks and deletes nothing
    send: (request, path) => request.delete(path, { headers: SAME_ORIGIN }),
    handled: { status: 404, body: /Sprint not found/ },
  },
  "POST /api/projects/[projectId]/board-rules": {
    send: withBody("post", {}),
    handled: { status: 400, body: /Write the rule first/ },
  },
  "PUT /api/projects/[projectId]/board-rules/[ruleId]": {
    send: withBody("put", {}),
    handled: { status: 400, body: /was must be the rule's text/ },
  },
  "DELETE /api/projects/[projectId]/board-rules/[ruleId]": {
    send: withBody("delete", {}),
    handled: { status: 400, body: /was must be the rule's text/ },
  },
  "DELETE /api/projects/[projectId]/templates": {
    send: withBody("delete", {}),
    handled: { status: 400, body: /templateId is required/ },
  },
  "GET /api/projects/[projectId]/github/webhook-secret": { send: get, handled: { status: 200, body: /"configured":false/ } },
  "POST /api/projects/[projectId]/github/webhook-secret": {
    send: withBody("post", {}),
    handled: { status: 200, body: /"secret":"[0-9a-f]{64}"/ },
  },
  "DELETE /api/projects/[projectId]/github/webhook-secret": {
    send: withBody("delete", {}),
    handled: { status: 200, body: /"configured":false/ },
  },
  "POST /api/projects/[projectId]/webhooks": {
    send: withBody("post", { url: "" }),
    handled: { status: 400, body: /A valid URL of at most \d+ characters is required/ },
  },
  "PUT /api/projects/[projectId]/webhooks": {
    send: withBody("put", {}),
    handled: { status: 400, body: /webhookId is required/ },
  },
  "DELETE /api/projects/[projectId]/webhooks": {
    send: withBody("delete", {}),
    handled: { status: 400, body: /webhookId is required/ },
  },
};

const ROUTES = scanOwnerGatedRoutes();

function concrete(path: string): string {
  return path
    .replace("[projectId]", PROJECT_KEY)
    .replace("[columnId]", "done")
    .replace("[fieldId]", new mongoose.Types.ObjectId().toString())
    .replace("[ruleId]", new mongoose.Types.ObjectId().toString())
    .replace("[sprintId]", new mongoose.Types.ObjectId().toString())
    .replace("[invitationId]", new mongoose.Types.ObjectId().toString());
}

type Who = "owner" | "member";

async function signedIn(browser: Browser, baseURL: string | undefined, who: Who) {
  const context = await browser.newContext({ baseURL });
  await signInContext(context, who);
  return context;
}

test.beforeEach(async ({ request }) => {
  await seed();
  // The coda/sync and jira recipes expect the plan to refuse past the owner gate: Free, whatever .env.local says
  await useLicenceKey(request, undefined);
});

test("the scan found the owner-gated routes, and every one of them has a recipe", () => {
  expect(ROUTES.length, "the route scan found nothing — every case below would be vacuous").toBeGreaterThanOrEqual(20);
  const scanned = ROUTES.map((r) => r.key);
  expect(scanned.filter((key) => !RECIPES[key]), "owner-gated routes with no recipe here").toEqual([]);
  expect(Object.keys(RECIPES).filter((key) => !scanned.includes(key)), "recipes for routes no longer owner-gated").toEqual([]);
});

// Both personas stand on the board through a grant alone, so the member's 403 below is the owner
// gate and not a missing grant
for (const [who, username] of [["owner", OWNER_USERNAME], ["member", MEMBER_USERNAME]] as const) {
  test(`the ${who} persona holds no instance standing, and reaches the board`, async ({ browser, baseURL }) => {
    const context = await signedIn(browser, baseURL, who);
    try {
      const me = await context.request.get("/api/auth/me");
      expect(me.status()).toBe(200);
      expect(await me.json()).toMatchObject({ username, role: "member" });

      const board = await context.request.get(`/api/projects/${PROJECT_KEY}`);
      expect(board.status(), await board.text()).toBe(200);
      expect((await board.json()).key).toBe(PROJECT_KEY);
    } finally {
      await context.close();
    }
  });
}

for (const route of ROUTES) {
  test(`${route.key}: a plain member is refused, the board owner gets through`, async ({ browser, baseURL }) => {
    const recipe = RECIPES[route.key];
    expect(recipe, `no request recipe for ${route.key} — add one to RECIPES`).toBeDefined();
    await recipe.setup?.();

    const path = concrete(route.path);
    const member = await signedIn(browser, baseURL, "member");
    const owner = await signedIn(browser, baseURL, "owner");
    try {
      const refused = await recipe.send(member.request, path);
      expect(refused.status(), await refused.text()).toBe(403);
      expect(await refused.json()).toEqual({ error: "Forbidden" });

      const handled = await recipe.send(owner.request, path);
      const body = await handled.text();
      expect(handled.status(), body).toBe(recipe.handled.status);
      expect(body).toMatch(recipe.handled.body);
    } finally {
      await member.close();
      await owner.close();
    }
  });
}

/**
 * BP-748. The owner-only behaviour a route decides inline — `check(…, <administration
 * permission>)`, `projectIdsPermitting(…, <administration permission>)` or `permissionsIn` —
 * rather than through the route's guard, scanned the same way and held
 * to the same rule. Not every one refuses: some only answer the owner differently, so each recipe
 * names what the member and the owner are each told, read from the field that decides it.
 */

type Answer = { status: number; body: RegExp };

type InlineRecipe = {
  setup?: () => Promise<void>;
  send: (request: APIRequestContext, path: string, who: Who) => Promise<APIResponse>;
  read?: (response: APIResponse) => Promise<string>;
  member: Answer;
  owner: Answer;
};

const field =
  <T>(pick: (body: T) => unknown) =>
  async (response: APIResponse): Promise<string> =>
    response.ok() ? JSON.stringify(pick(await response.json())) : response.text();

type Listed = { key?: string; project?: string; canEnable?: boolean; canAdmin?: boolean; permissions?: string[] };
const onTheBoard = (list: Listed[]) => list.find((p) => p.key === PROJECT_KEY);

const OAUTH_STATE: Record<Who, string> = { member: "gate-state-member", owner: "gate-state-owner" };
const PERSONA_ID: Record<Who, mongoose.Types.ObjectId> = { member: MEMBER_ID, owner: OWNER_ID };
const REPOSITORY = "https://github.com/e2e/owner-gate";

const oauthStates = async () => {
  await inDb((db) =>
    db.collection("pmoauthstates").insertMany(
      (["member", "owner"] as const).map((who) => ({
        state: OAUTH_STATE[who],
        project: PROJECT_ID,
        serverName: PROBE_SERVER,
        codeVerifier: "gate-verifier",
        initiatedBy: PERSONA_ID[who],
        createdAt: new Date(),
      }))
    )
  );
};

const workersOff = () => onProject({ "worker.enabled": false, repositoryUrl: REPOSITORY });

async function personaMachines() {
  await seedMachine(REPOSITORY, { owner: MEMBER_ID });
  await seedMachine(REPOSITORY, { owner: OWNER_ID });
}

const machineOf = (who: Who) =>
  inDb(async (db) => {
    const machine = await db.collection("workers").findOne({ name: `laptop-${PERSONA_ID[who]}` });
    return String(machine!._id);
  });

async function enrolmentFor(request: APIRequestContext, who: Who): Promise<string> {
  const started = await request.post("/api/workers/enrolment/device", {
    headers: { ...SAME_ORIGIN, "x-cp-protocol": "1" },
    data: { name: `gate-${who}`, host: `gate-${who}.local` },
  });
  expect(started.status(), await started.text()).toBe(201);
  return (await started.json()).userCode;
}

const NO = /^false$/;
const YES = /^true$/;

const VIEW_IDS = {
  shared: new mongoose.Types.ObjectId("e2e0000000000000000f0b01"),
  member: new mongoose.Types.ObjectId("e2e0000000000000000f0b02"),
  owner: new mongoose.Types.ObjectId("e2e0000000000000000f0b03"),
};

/** One shared view the instance admin made, and a personal one for each persona */
async function savedViews() {
  const view = (_id: mongoose.Types.ObjectId, name: string, owner: mongoose.Types.ObjectId, shared: boolean) => ({
    _id,
    name,
    owner,
    shared,
    filters: {},
    search: "",
    sortField: "manual",
    sortDir: "asc",
    viewMode: "board",
    groupBy: "",
    sprintScope: "all",
    hiddenColumns: [],
  });
  await onProject({
    savedViews: [
      view(VIEW_IDS.shared, "Shared by the admin", ADMIN_ID, true),
      view(VIEW_IDS.member, "The member's", MEMBER_ID, false),
      view(VIEW_IDS.owner, "The owner's", OWNER_ID, false),
    ],
  });
}

const RUN_STARTED = new Date();

const runOnSomebodyElsesMachine = () =>
  inDb(async (db) => {
    await db.collection("workers").updateOne({ _id: WORKER_ID }, { $set: { owner: ADMIN_ID, capabilities: ["stop-run"] } });
    await db.collection("tasks").updateOne(
      { _id: SIBLING_TASK_ID },
      { $set: { assignee: null, execution: { runId: "gate-run", workerId: String(WORKER_ID), attempts: 1, startedAt: RUN_STARTED } } }
    );
  });

const outdatedMachine = async () => {
  const remote = "https://github.com/e2e-org/gate-rules";
  await onProject({ repositoryUrl: remote, repositories: [], githubRepo: "", gitlabRepo: "", "worker.enabled": true });
  await inDb((db) =>
    db.collection("workers").updateOne({ _id: WORKER_ID }, { $set: { owner: OWNER_ID, capabilities: [], repos: [{ remote, path: "/e2e/gate-rules" }], lastSeenAt: new Date() } })
  );
};

const INLINE_RECIPES: Record<string, InlineRecipe> = {
  "GET /api/projects/[projectId]/views": {
    // Whether the reader may change a shared view somebody else made is what the grant decides
    setup: savedViews,
    send: get,
    read: field((views: { shared: boolean; canEdit: boolean }[]) => views.find((v) => v.shared)?.canEdit),
    member: { status: 200, body: NO },
    owner: { status: 200, body: YES },
  },
  "POST /api/projects/[projectId]/views": {
    // Only the board's owner shares a view with the board
    send: withBody("post", { name: "Gate probe", shared: true }),
    member: { status: 403, body: /Your role on this board does not let you share a view with the project/ },
    owner: { status: 201, body: /"shared":true/ },
  },
  "PUT /api/projects/[projectId]/views": {
    // Each persona shares a view of its own; only the owner may
    setup: savedViews,
    send: (request, path, who) =>
      request.put(path, { headers: SAME_ORIGIN, data: { viewId: String(VIEW_IDS[who]), shared: true } }),
    member: { status: 403, body: /Your role on this board does not let you share a view with the project/ },
    owner: { status: 200, body: /"shared":true/ },
  },
  "DELETE /api/projects/[projectId]/views": {
    // A shared view somebody else made is the board owner's to remove, and nobody else's
    setup: savedViews,
    send: (request, path) =>
      request.delete(path, { headers: SAME_ORIGIN, data: { viewId: String(VIEW_IDS.shared) } }),
    member: { status: 403, body: /You cannot change this view/ },
    owner: { status: 200, body: /"ok":true/ },
  },
  "GET /api/pm/oauth/callback": {
    // Each persona completes a flow it started itself, so only the grant tells the two apart
    setup: oauthStates,
    send: (request, path, who) => request.get(`${path}?state=${OAUTH_STATE[who]}`, { maxRedirects: 0 }),
    read: async (response) => response.headers()["location"] ?? "",
    member: { status: 302, body: /mcp_oauth=error%3Awrong_user$/ },
    owner: { status: 302, body: /mcp_oauth=error%3Amissing_code$/ },
  },
  "GET /api/onboarding/agent-setup": {
    // A board that names no repository is set up only by whoever may name one (BP-1155)
    setup: () => onProject({ repositoryUrl: "", githubRepo: "", gitlabRepo: "", "worker.enabled": true }),
    send: (request, path) => request.get(`${path}?project=${PROJECT_KEY}`),
    read: field((setup: { offered: boolean }) => setup.offered),
    member: { status: 200, body: NO },
    owner: { status: 200, body: YES },
  },
  "GET /api/projects": {
    send: get,
    read: field((list: Listed[]) => onTheBoard(list)?.canAdmin),
    member: { status: 200, body: NO },
    owner: { status: 200, body: YES },
  },
  "GET /api/projects/[projectId]": {
    // canAdmin, then whether the permissions it lists hold administration and work (BP-1179)
    send: get,
    read: field((project: Listed) => [
      project.canAdmin,
      project.permissions?.includes("member.manage"),
      project.permissions?.includes("task.create"),
    ]),
    member: { status: 200, body: /^\[false,false,true\]$/ },
    owner: { status: 200, body: /^\[true,true,true\]$/ },
  },
  "PUT /api/projects/[projectId]": {
    // An empty body asks for the board's settings, which the member lacks
    send: withBody("put", {}),
    read: field((project: Listed) => project.canAdmin),
    member: { status: 403, body: /^\{"error":"Your role on this board does not let you change these settings","permissions":\["project\.settings"\]\}$/ },
    owner: { status: 200, body: YES },
  },
  "PUT /api/projects/[projectId] #2": {
    // The second inline check: the answer names the permissions the reader holds; an integration field is what asks for integration.manage
    send: withBody("put", { deploymentEnvironment: "production" }),
    read: field((project: Listed) => project.permissions?.includes("integration.manage")),
    member: { status: 403, body: /^\{"error":"Your role on this board does not let you change these settings","permissions":\["integration\.manage"\]\}$/ },
    owner: { status: 200, body: YES },
  },
  "GET /api/projects/[projectId]/board-rules": {
    // Whether the machines that serve the board are too old is said only to whoever may write a rule (BP-1277)
    setup: outdatedMachine,
    send: get,
    read: field((answer: { outdatedWorkers: string | null }) => answer.outdatedWorkers),
    member: { status: 200, body: /^null$/ },
    owner: { status: 200, body: /^"all"$/ },
  },
  "PUT /api/projects/[projectId]/agent": {
    send: withBody("put", { agentId: "" }),
    member: { status: 403, body: /Your role on this board does not let you change its default agent/ },
    owner: { status: 200, body: /"ok":true/ },
  },
  "PATCH /api/projects/[projectId]/custom-fields/[fieldId]": {
    // Dropping a saved option is the one PATCH a member may not make
    setup: () => seedCustomFields(),
    send: withBody("patch", { options: [FIELDS.difficulty.options[0]] }),
    member: { status: 403, body: /Your role on this board does not let you remove an option a field already has/ },
    owner: { status: 200, body: new RegExp(`^\\[(?!.*"${FIELDS.difficulty.options[1].id}").*"${FIELDS.difficulty.options[0].id}"`) },
  },
  // BP-1278: on somebody else's machine and somebody else's task, only whoever manages the board's workers stops a run
  "GET /api/projects/[projectId]/tasks/[taskId]": {
    setup: runOnSomebodyElsesMachine,
    send: get,
    read: field((task: { execution?: { stop?: { allowed: boolean } } }) => task.execution?.stop?.allowed),
    member: { status: 200, body: NO },
    owner: { status: 200, body: YES },
  },
  "POST /api/projects/[projectId]/tasks/[taskId]/stop": {
    setup: runOnSomebodyElsesMachine,
    send: withBody("post", { startedAt: RUN_STARTED.toISOString() }),
    member: { status: 403, body: /Only the assignee, the machine's owner/ },
    owner: { status: 200, body: /"stopping":true/ },
  },
  "DELETE /api/projects/[projectId]/tasks/[taskId]": {
    // Deleting somebody else's task is the board owner's; a member archives instead
    send: (request, path) => request.delete(path, { headers: SAME_ORIGIN }),
    member: { status: 403, body: /does not let you delete this task/ },
    owner: { status: 200, body: /Task deleted/ },
  },
  // BP-1034: the setup guide is shown to the board's owner, and a member is answered with nothing
  "GET /api/projects/[projectId]/setup-guide": {
    send: get,
    read: field((guide: { show: boolean }) => guide.show),
    member: { status: 200, body: NO },
    owner: { status: 200, body: YES },
  },
  "PUT /api/projects/[projectId]/setup-guide": {
    send: withBody("put", {}),
    member: { status: 403, body: /Forbidden/ },
    owner: { status: 200, body: /"ok":true/ },
  },
  "GET /api/projects/[projectId]/runs": {
    // Both read the history; why each run ended is for whoever manages the board's workers (BP-1279)
    setup: seedRuns,
    send: get,
    read: field((runs: { detail?: string }[]) => [runs.length, runs.filter((run) => run.detail).length]),
    member: { status: 200, body: /^\[2,0\]$/ },
    owner: { status: 200, body: /^\[2,2\]$/ },
  },
  "GET /api/projects/[projectId]/handover": {
    send: get,
    read: field((readiness: Listed) => readiness.permissions?.includes("project.settings") ?? false),
    member: { status: 200, body: NO },
    owner: { status: 200, body: YES },
  },
  "POST /api/agents": {
    // Only an agent for a project is the project's owner's to add
    send: withBody("post", { name: "Gate probe", projectId: String(PROJECT_ID) }),
    member: { status: 403, body: /Your role on this board does not let you add an agent to it/ },
    owner: { status: 201, body: new RegExp(`"scope":"project","projectId":"${PROJECT_ID}"`) },
  },
  "PUT /api/agents/[agentId]": {
    setup: seedAgents,
    send: withBody("put", { name: "Renamed by the owner gate" }),
    member: { status: 403, body: /Not yours to change/ },
    owner: { status: 200, body: /"name":"Renamed by the owner gate"/ },
  },
  "DELETE /api/agents/[agentId]": {
    setup: seedAgents,
    send: (request, path) => request.delete(path, { headers: SAME_ORIGIN }),
    member: { status: 403, body: /Not yours to delete/ },
    owner: { status: 200, body: /"ok":true/ },
  },
  "GET /api/workers/enrolment/device/[userCode]": {
    send: async (request, path, who) => request.get(path.replace("[userCode]", await enrolmentFor(request, who))),
    read: field((enrolment: { projects: Listed[] }) => onTheBoard(enrolment.projects)?.canEnable),
    member: { status: 200, body: NO },
    owner: { status: 200, body: YES },
  },
  "POST /api/workers/enrolment/device/[userCode]/approve": {
    // Both confirm their own machine; only the owner's confirmation switches the board's workers on
    setup: workersOff,
    send: async (request, path, who) =>
      request.post(path.replace("[userCode]", await enrolmentFor(request, who)), {
        headers: SAME_ORIGIN,
        data: { projectId: String(PROJECT_ID) },
      }),
    read: field((approved: { workersEnabled: boolean }) => approved.workersEnabled),
    member: { status: 200, body: NO },
    owner: { status: 200, body: YES },
  },
  "GET /api/workers/[workerId]/projects": {
    setup: personaMachines,
    send: async (request, path, who) => request.get(path.replace("[workerId]", await machineOf(who))),
    read: field((screen: { catalogue: Listed[] }) => onTheBoard(screen.catalogue)?.canEnable),
    member: { status: 200, body: NO },
    owner: { status: 200, body: YES },
  },
  "PUT /api/workers/[workerId]/projects": {
    setup: async () => {
      await workersOff();
      await personaMachines();
    },
    send: async (request, path, who) =>
      request.put(path.replace("[workerId]", await machineOf(who)), {
        headers: SAME_ORIGIN,
        data: { projects: [String(PROJECT_ID)] },
      }),
    read: field((picked: { projects: string[]; leftDisabled: string[] }) => [picked.projects, picked.leftDisabled]),
    member: { status: 200, body: new RegExp(`^\\[\\["${PROJECT_ID}"\\],\\["${PROJECT_KEY}"\\]\\]$`) },
    owner: { status: 200, body: new RegExp(`^\\[\\["${PROJECT_ID}"\\],\\[\\]\\]$`) },
  },
};

const INLINE = scanInlineOwnerChecks();

function concreteInline(path: string): string {
  return path
    .replace("[projectId]", PROJECT_KEY)
    .replace("[fieldId]", String(FIELDS.difficulty._id))
    .replace("[agentId]", String(PROJECT_AGENT_ID))
    .replace("[taskId]", String(SIBLING_TASK_ID));
}

test("the scan found the inline owner checks, and every one of them has a recipe", () => {
  expect(INLINE.length, "the inline scan found nothing — every case below would be vacuous").toBeGreaterThanOrEqual(14);
  const scanned = INLINE.map((c) => c.key);
  expect(
    INLINE.filter((c) => !INLINE_RECIPES[c.key]).map((c) => `${c.key} (line ${c.line})`),
    "inline owner checks with no recipe here"
  ).toEqual([]);
  expect(Object.keys(INLINE_RECIPES).filter((key) => !scanned.includes(key)), "recipes for checks no longer inline").toEqual([]);
  expect(
    Object.entries(INLINE_RECIPES)
      .filter(([, r]) => r.member.status === r.owner.status && r.member.body.source === r.owner.body.source)
      .map(([key]) => key),
    "recipes that cannot tell the owner from the member"
  ).toEqual([]);
});

for (const site of INLINE) {
  test(`${site.key}: the board owner is answered as one, a plain member is not`, async ({ browser, baseURL }) => {
    const recipe = INLINE_RECIPES[site.key];
    expect(recipe, `no request recipe for ${site.key} (line ${site.line}) — add one to INLINE_RECIPES`).toBeDefined();
    await recipe.setup?.();

    const path = concreteInline(site.path);
    const read = recipe.read ?? ((response: APIResponse) => response.text());
    const member = await signedIn(browser, baseURL, "member");
    const owner = await signedIn(browser, baseURL, "owner");
    try {
      for (const [who, context] of [["member", member], ["owner", owner]] as const) {
        const response = await recipe.send(context.request, path, who);
        const body = await read(response);
        expect(response.status(), `${who}: ${body}`).toBe(recipe[who].status);
        expect(body, who).toMatch(recipe[who].body);
      }
    } finally {
      await member.close();
      await owner.close();
    }
  });
}
