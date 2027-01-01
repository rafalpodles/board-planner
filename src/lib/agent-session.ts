import { randomUUID } from "node:crypto";
import { sha256 } from "./oauth";

export const MCP_SESSION_HEADER = "mcp-session-id";
export const AGENT_SESSION_HEADER = "x-bp-agent-session";

const SESSION_HASH = /^[0-9a-f]{64}$/;

export const mcpSessionHash = (request: Request): string | undefined => {
  const raw = request.headers.get(MCP_SESSION_HEADER);
  return raw ? sha256(raw) : undefined;
};

/**
 * Tells one agent session of a person's credential from another: person + OAuth client or API token
 * + a hash of the MCP session id. It is coordination, not security. Whoever holds the credential can
 * claim any session of that credential, so never let it grant or refuse access; it can never name a
 * session of another person or credential. `credential` must outlive a token refresh, so an OAuth
 * token is named by its client, not by its row.
 */
export function agentSessionOf(request: Request, holder: { user: unknown; credential: string }): string | undefined {
  const claimed = request.headers.get(AGENT_SESSION_HEADER) ?? "";
  if (!SESSION_HASH.test(claimed)) return undefined;
  return sha256(JSON.stringify([String(holder.user), holder.credential, claimed]));
}

const isInitialize = (message: unknown): boolean => (message as { method?: unknown } | null)?.method === "initialize";

async function opensSession(request: Request): Promise<boolean> {
  if (request.method !== "POST" || request.headers.get(MCP_SESSION_HEADER)) return false;
  const body: unknown = await request.clone().json().catch(() => null);
  return Array.isArray(body) ? body.some(isInitialize) : isInitialize(body);
}

// The library's own session ids need the transport that answered `initialize`; ours is made anew for every request
export function withMintedSession(handler: (request: Request) => Promise<Response>) {
  return async (request: Request): Promise<Response> => {
    const opens = await opensSession(request);
    const response = await handler(request);
    if (opens && response.ok) response.headers.set(MCP_SESSION_HEADER, randomUUID());
    return response;
  };
}
