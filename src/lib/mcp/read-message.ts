import { MAX_AUTHENTICATED_JSON_BODY_BYTES, readBodyBytes } from "@/lib/request-body";

const refusal = (status: number, code: number, message: string, headers?: HeadersInit) =>
  Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status, headers });

// mcp-handler 1.1.0 never answers a body its own read of it rejects, so nothing unreadable may reach it
export function withReadMessage(handler: (request: Request, message?: unknown) => Promise<Response>) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return handler(request);

    let body: Uint8Array<ArrayBuffer>;
    let message: unknown;
    try {
      const read = await readBodyBytes(request, MAX_AUTHENTICATED_JSON_BODY_BYTES, { drainRefused: true });
      if (!read.ok) {
        const limit = `Payload Too Large: Request body must not exceed ${MAX_AUTHENTICATED_JSON_BODY_BYTES} bytes`;
        return refusal(413, -32000, limit, { Connection: "close" });
      }
      body = read.value;
      // Any other type is answered 415 by the transport, whatever its body holds
      if (request.headers.get("content-type")?.includes("application/json")) {
        message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
      }
    } catch {
      return refusal(400, -32700, "Parse error: Invalid JSON");
    }

    const fresh = new Request(request, { body });
    fresh.auth = request.auth;
    return handler(fresh, message);
  };
}
