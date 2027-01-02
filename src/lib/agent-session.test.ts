import { describe, it, expect } from "vitest";
import { AGENT_SESSION_HEADER, MCP_SESSION_HEADER, agentSessionOf, mcpSessionHash, withMintedSession } from "./agent-session";

const HASH = "a".repeat(64);
const holder = { user: "u1", credential: "oauth:client-1" };
const claiming = (value?: string) => new Request("http://localhost/api/x", { headers: value === undefined ? {} : { [AGENT_SESSION_HEADER]: value } });

describe("agentSessionOf", () => {
  it("tells two sessions of one credential apart, and names the same one the same way every time", () => {
    const first = agentSessionOf(claiming(HASH), holder);

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(agentSessionOf(claiming(HASH), holder)).toBe(first);
    expect(agentSessionOf(claiming("b".repeat(64)), holder)).not.toBe(first);
  });

  it("is bound to the person and to the credential, so the same claim under another is another session", () => {
    const identities = [
      holder,
      { ...holder, user: "u2" },
      { ...holder, credential: "oauth:client-2" },
      { ...holder, credential: "token:client-1" },
    ].map((who) => agentSessionOf(claiming(HASH), who));

    expect(new Set(identities).size).toBe(4);
  });

  it("is nothing without a claim, or with one that is not a hash, such as a raw session id", () => {
    for (const value of [undefined, "", "3f0c0f0e-7f0a-4a52-9c0e-0a5f0c1b2d3e", HASH.toUpperCase(), `${HASH}0`]) {
      expect(agentSessionOf(claiming(value), holder), String(value)).toBeUndefined();
    }
  });
});

describe("mcpSessionHash", () => {
  it("hands on a hash of the session id, never the id", () => {
    const sent = (id: string) => mcpSessionHash(new Request("http://localhost/api/mcp", { headers: { [MCP_SESSION_HEADER]: id } }));

    expect(sent("raw-id")).toMatch(/^[0-9a-f]{64}$/);
    expect(sent("raw-id")).toBe(sent("raw-id"));
    expect(sent("raw-id")).not.toBe(sent("raw-ie"));
    expect(mcpSessionHash(new Request("http://localhost/api/mcp"))).toBeUndefined();
  });
});

describe("withMintedSession", () => {
  const post = (body: string, headers: Record<string, string> = {}) =>
    new Request("http://localhost/api/mcp", { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
  const INITIALIZE = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" });
  const sessionFrom = async (request: Request, status = 200) =>
    (await withMintedSession(async (req) => new Response(await req.text(), { status }))(request)).headers.get(MCP_SESSION_HEADER);

  it("leaves the body for the handler to read", async () => {
    const response = await withMintedSession(async (req) => new Response(await req.text()))(post(INITIALIZE));

    expect(await response.text()).toBe(INITIALIZE);
  });

  it("names a session when one opens, batched or not, and a different one each time", async () => {
    const ids = [await sessionFrom(post(INITIALIZE)), await sessionFrom(post(INITIALIZE)), await sessionFrom(post(`[${INITIALIZE}]`))];

    expect(ids.every((id) => id && id.length >= 32)).toBe(true);
    expect(new Set(ids).size).toBe(3);
  });

  it("names a session for a client that sends an empty id, which is no id to mcpSessionHash either", async () => {
    const empty = post(INITIALIZE, { [MCP_SESSION_HEADER]: "" });

    expect(mcpSessionHash(empty)).toBeUndefined();
    expect(await sessionFrom(empty)).toBeTruthy();
  });

  it("names none on any other message, on a refused opening, on a body that is not JSON, or to a client that already has one", async () => {
    expect(await sessionFrom(post('{"jsonrpc":"2.0","id":1,"method":"tools/list"}'))).toBeNull();
    expect(await sessionFrom(post(INITIALIZE), 400)).toBeNull();
    for (const body of ["not json", "null", "[null]", "7"]) expect(await sessionFrom(post(body)), body).toBeNull();
    expect(await sessionFrom(post(INITIALIZE, { [MCP_SESSION_HEADER]: "held" }))).toBeNull();
  });
});
