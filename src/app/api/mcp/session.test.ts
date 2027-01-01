import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The real route, library, tools, REST client and credential check; only the database rows and the network hop are stand-ins
const rows = vi.hoisted(() => ({ tokens: [] as Record<string, unknown>[] }));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("bcryptjs", () => ({ default: { compare: async (token: string, hash: string) => hash === `hash of ${token}`, hashSync: () => "absent" } }));
vi.mock("@/models/organisation", () => ({ Organisation: {} }));
vi.mock("@/models/session", () => ({ Session: {} }));
vi.mock("@/models/oauthToken", () => ({ OAuthToken: {} }));
vi.mock("@/models/oauthClient", () => ({ OAuthClient: {} }));
vi.mock("@/models/apiToken", () => ({
  ApiToken: {
    find: ({ prefix }: { prefix: string }) => ({ lean: async () => rows.tokens.filter((row) => row.prefix === prefix) }),
    updateOne: async () => null,
  },
}));
vi.mock("@/models/user", async () => {
  const { DEFAULT_ORGANISATION_ID } = await import("@/lib/organisation-field");
  return { User: { findOne: async ({ _id }: { _id: string }) => ({ _id, username: _id, role: "member", organisation: DEFAULT_ORGANISATION_ID }) } };
});

const load = async () => ({ ...(await import("./route")), ...(await import("@/lib/auth")) });
let server = await load();

const ORIGIN = "https://board.example.com";
const LAPTOP = `cp_${"1".repeat(64)}`;
const OTHER = `cp_${"2".repeat(64)}`;

type RestCall = { headers: Headers; session: string | undefined };
const rest: RestCall[] = [];

beforeEach(async () => {
  const { DEFAULT_ORGANISATION_ID } = await import("@/lib/organisation-field");
  vi.stubEnv("PUBLIC_ORIGIN", ORIGIN);
  vi.stubEnv("ORGANISATION_DOMAIN", "");
  rest.length = 0;
  rows.tokens = [LAPTOP, OTHER].map((token) => ({
    _id: `row-${token[3]}`, user: "ann", organisation: DEFAULT_ORGANISATION_ID, prefix: token.slice(0, 11), tokenHash: `hash of ${token}`, allowedProjects: [],
  }));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const request = new Request(url, init);
    rest.push({ headers: request.headers, session: (await server.getAuthUser(request))?.agentSession });
    return Response.json([]);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function send(message: Record<string, unknown>, { token = LAPTOP, session }: { token?: string; session?: string } = {}) {
  return server.POST(
    new Request(`${ORIGIN}/api/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    })
  );
}

async function open(token = LAPTOP): Promise<string> {
  const response = await send(
    { id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
    { token }
  );
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("boardplanner");
  const session = response.headers.get("mcp-session-id");
  expect(session).toBeTruthy();
  expect((await send({ method: "notifications/initialized" }, { token, session: session! })).status).toBe(202);
  return session!;
}

async function callTool(options: { token?: string; session?: string }): Promise<RestCall> {
  const before = rest.length;
  const response = await send({ id: 2, method: "tools/call", params: { name: "list_projects", arguments: {} } }, options);
  const body = await response.text();
  expect(response.status, body).toBe(200);
  expect(body).not.toContain("isError");
  expect(rest.length).toBe(before + 1);
  if (options.session) expect(body + JSON.stringify([...response.headers])).not.toContain(options.session);
  return rest.at(-1)!;
}

describe("agent sessions over /api/mcp (BP-1280)", () => {
  it("tells two sessions on one token apart, each the same on every call", async () => {
    const [one, two] = [await open(), await open()];

    const first = (await callTool({ session: one })).session;
    const second = (await callTool({ session: two })).session;

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toMatch(/^[0-9a-f]{64}$/);
    expect(second).not.toBe(first);
    expect((await callTool({ session: one })).session).toBe(first);
  });

  it("serves a client that sends no session id as before, with no session", async () => {
    const call = await callTool({});

    expect(call.session).toBeUndefined();
    expect(call.headers.has("x-bp-agent-session")).toBe(false);
  });

  it("knows a session again after the server restarts, having kept nothing", async () => {
    const session = await open();
    const before = (await callTool({ session })).session;

    vi.resetModules();
    server = await load();

    expect((await callTool({ session })).session).toBe(before);
  });

  it("sends the REST side a hash, never the session id", async () => {
    const session = await open();
    const { headers } = await callTool({ session });

    expect(headers.get("x-bp-agent-session")).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify([...headers])).not.toContain(session);
  });

  it("gives another token that sends the same session id a session of its own", async () => {
    const session = await open();

    expect((await callTool({ session, token: OTHER })).session).not.toBe((await callTool({ session })).session);
  });

  // A revision without sessions would leave every client nameless: answering it has to be a decision, not a library update
  it("does not answer the sessionless protocol revision a newer client asks for first", async () => {
    const response = await server.POST(
      new Request(`${ORIGIN}/api/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${LAPTOP}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "server/discover", params: {} }),
      })
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toContain("Unsupported protocol version: 2026-07-28");
    expect(response.headers.has("mcp-session-id")).toBe(false);
  });
});
