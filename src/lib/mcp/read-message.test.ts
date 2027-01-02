import { describe, it, expect, vi } from "vitest";
import { withReadMessage } from "./read-message";

const MESSAGE = { jsonrpc: "2.0", id: 1, method: "tools/list", params: { name: "zażółć" } };
const URL = "http://localhost/api/mcp?via=test";

describe("withReadMessage", () => {
  it("hands on a request that differs from the one sent in nothing, with the message it read", async () => {
    const client = new AbortController();
    const sent = new Request(URL, {
      method: "POST",
      headers: { "content-type": "application/json", "mcp-session-id": "s1", "x-other": "kept" },
      body: JSON.stringify(MESSAGE),
      signal: client.signal,
    });
    sent.auth = { token: "t", clientId: "ann", scopes: [] };
    const handler = vi.fn(async (request: Request, message?: unknown) => {
      expect(message).toEqual(MESSAGE);
      return new Response(await request.text());
    });

    const response = await withReadMessage(handler)(sent);

    expect(await response.text()).toBe(JSON.stringify(MESSAGE));
    const got = handler.mock.calls[0][0];
    expect(got.method).toBe("POST");
    expect(got.url).toBe(URL);
    expect([...got.headers]).toEqual([...sent.headers]);
    expect(got.auth).toBe(sent.auth);
    expect(got.signal.aborted).toBe(false);
    client.abort();
    expect(got.signal.aborted).toBe(true);
  });

  it("hands on a request of another method untouched", async () => {
    const handler = vi.fn(async () => new Response());

    for (const method of ["GET", "DELETE"]) {
      const sent = new Request(URL, { method });
      await withReadMessage(handler)(sent);
      expect(handler).toHaveBeenLastCalledWith(sent);
    }
  });

  it("does not add a content type to a request that came without one", async () => {
    const sent = new Request(URL, { method: "POST", body: new TextEncoder().encode("{}") });

    const response = await withReadMessage(async (request) => Response.json(request.headers.has("content-type")))(sent);

    expect(await response.json()).toBe(false);
  });
});
