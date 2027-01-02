import { test, expect, type APIRequestContext } from "@playwright/test";
import { MCP_HEADERS, rpcMessage } from "./mcp";
import { API_TOKEN, MEMBER_API_TOKEN, PROJECT_NAME, seed } from "./seed";

/**
 * BP-1280: the server names each agent session when it opens and takes the name back on later calls,
 * without depending on it: a client that sends none, or one this server never gave out, works the same.
 */

test.beforeEach(seed);

async function rpc(request: APIRequestContext, method: string, params: object, session?: string, token = API_TOKEN) {
  const response = await request.post("/api/mcp", {
    headers: { ...MCP_HEADERS, Authorization: `Bearer ${token}`, ...(session ? { "mcp-session-id": session } : {}) },
    data: { jsonrpc: "2.0", id: 1, method, params },
  });
  const text = await response.text();
  expect(response.status(), text).toBe(200);
  return { session: response.headers()["mcp-session-id"], text, message: rpcMessage(text) };
}

const open = (request: APIRequestContext) =>
  rpc(request, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
const listProjects = (request: APIRequestContext, session?: string) =>
  rpc(request, "tools/call", { name: "list_projects", arguments: {} }, session);

test("each opening gets a session id of its own, and calls carrying it work and never repeat it", async ({ request }) => {
  const [one, two] = [await open(request), await open(request)];
  expect(one.session).toMatch(/^[0-9a-f-]{36}$/);
  expect(two.session).toMatch(/^[0-9a-f-]{36}$/);
  expect(two.session).not.toBe(one.session);

  for (const { session } of [one, two]) {
    const call = await listProjects(request, session);
    expect(call.text).toContain(PROJECT_NAME);
    expect(call.text).not.toContain(session);
    expect(call.session).toBeUndefined();
  }
});

test("a client that sends no session id, or one from before a restart, is served as before", async ({ request }) => {
  for (const session of [undefined, "00000000-0000-4000-8000-000000000000"]) {
    const call = await listProjects(request, session);
    expect(call.text).toContain(PROJECT_NAME);
    expect(call.session).toBeUndefined();
  }
});

test("a body that is not JSON, or is over the limit, is answered instead of left waiting (BP-1299)", async ({ request }) => {
  const send = (data: Buffer) =>
    request.post("/api/mcp", { headers: { ...MCP_HEADERS, Authorization: `Bearer ${API_TOKEN}` }, data, timeout: 20_000 });

  for (const body of ["{not json", " "]) {
    const broken = await send(Buffer.from(body));
    expect(broken.status()).toBe(400);
    expect(await broken.json()).toEqual({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error: Invalid JSON" }, id: null });
  }

  const oversized = await send(Buffer.alloc(5 * 1024 * 1024, " "));
  expect(oversized.status()).toBe(413);
  expect((await oversized.json()).error.message).toContain("must not exceed 4194304 bytes");

  expect((await listProjects(request)).text).toContain(PROJECT_NAME);
});

test("a session id is no credential: without a token it opens nothing, and with another person's it changes nothing", async ({ request }) => {
  const { session } = await open(request);

  const bare = await request.post("/api/mcp", {
    headers: { ...MCP_HEADERS, "mcp-session-id": session },
    data: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  });
  expect(bare.status()).toBe(401);

  const whoami = await rpc(request, "tools/call", { name: "whoami", arguments: {} }, session, MEMBER_API_TOKEN);
  const own = await rpc(request, "tools/call", { name: "whoami", arguments: {} }, undefined, MEMBER_API_TOKEN);
  expect(whoami.message).toEqual(own.message);
});
