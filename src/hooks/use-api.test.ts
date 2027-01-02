// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { useApi } from "./use-api";

const onUnauthorized = vi.fn();
const noteApiStatus = vi.fn();
const noteRequestLimit = vi.fn();
const noteSuspended = vi.fn();
vi.mock("./use-auth", () => ({ useAuth: () => ({ onUnauthorized, noteApiStatus, noteRequestLimit, noteSuspended }) }));

function response(status: number, statusText: string, body?: unknown, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: new Headers(headers),
    json: () => (body === undefined ? Promise.reject(new Error("no body")) : Promise.resolve(body)),
  } as Response;
}

beforeEach(() => {
  onUnauthorized.mockClear();
  noteApiStatus.mockClear();
  noteRequestLimit.mockClear();
  noteSuspended.mockClear();
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useApi request error extraction", () => {
  it("throws the server's error message for a non-2xx response with a parseable body", async () => {
    vi.mocked(fetch).mockResolvedValue(
      response(409, "Conflict", { error: "A board must keep at least one owner" })
    );
    const { result } = renderHook(() => useApi());

    await expect(result.current.get("/api/x")).rejects.toThrow(
      "A board must keep at least one owner"
    );
  });

  it("falls back to statusText when the body cannot be parsed", async () => {
    vi.mocked(fetch).mockResolvedValue(response(500, "Internal Server Error"));
    const { result } = renderHook(() => useApi());

    await expect(result.current.get("/api/x")).rejects.toThrow("Internal Server Error");
  });
});

describe("useApi and a 429", () => {
  it("passes on how long the server asks to be left alone (BP-1284)", async () => {
    vi.mocked(fetch).mockResolvedValue(response(429, "Too Many Requests", { error: "Too many" }, { "Retry-After": "35" }));
    const { result } = renderHook(() => useApi());

    await expect(result.current.get("/api/x")).rejects.toMatchObject({ status: 429, retryAfter: 35 });
  });
});

describe("useApi dead session", () => {
  it("reports a 401 to the auth context so the guard can redirect", async () => {
    vi.mocked(fetch).mockResolvedValue(response(401, "Unauthorized", { error: "Unauthorized" }));
    const { result } = renderHook(() => useApi());

    await expect(result.current.get("/api/x")).rejects.toThrow("Unauthorized");
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("reports a 401 from upload and from stream", async () => {
    vi.mocked(fetch).mockResolvedValue(response(401, "Unauthorized", { error: "Unauthorized" }));
    const { result } = renderHook(() => useApi());

    await expect(result.current.upload("/api/uploads", new FormData())).rejects.toThrow(
      "Unauthorized"
    );
    await result.current.stream("/api/pm/chat", {});

    expect(onUnauthorized).toHaveBeenCalledTimes(2);
  });

  it("leaves the session alone on a 403 provenance refusal", async () => {
    vi.mocked(fetch).mockResolvedValue(response(403, "Forbidden", { error: "Forbidden" }));
    const { result } = renderHook(() => useApi());

    await expect(result.current.post("/api/x", {})).rejects.toThrow("Forbidden");
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});

// The one code path that can clear a live session, and until now nothing pinned it to 401 alone:
// widening it to `|| res.status >= 500` left all 2403 tests green, which is BP-362 re-shipped
describe("useApi during an outage", () => {
  const outage = () =>
    response(503, "Service Unavailable", {
      error: "The database is unreachable. This is not a problem with your session.",
    });

  it("does not clear the session on a 503 from get", async () => {
    vi.mocked(fetch).mockResolvedValue(outage());
    const { result } = renderHook(() => useApi());

    await expect(result.current.get("/api/x")).rejects.toThrow(/database is unreachable/i);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("does not clear the session on a 503 from upload", async () => {
    vi.mocked(fetch).mockResolvedValue(outage());
    const { result } = renderHook(() => useApi());

    await expect(result.current.upload("/api/uploads", new FormData())).rejects.toThrow();
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("does not clear the session on a 503 from stream", async () => {
    vi.mocked(fetch).mockResolvedValue(outage());
    const { result } = renderHook(() => useApi());

    await result.current.stream("/api/pm/chat", {});
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("does not clear the session on a 500 either", async () => {
    vi.mocked(fetch).mockResolvedValue(response(500, "Internal Server Error"));
    const { result } = renderHook(() => useApi());

    await expect(result.current.get("/api/x")).rejects.toThrow();
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  // Somebody already signed in is never re-asked who they are, so this is the only way the shell
  // learns the instance is in trouble instead of each screen reporting its own failure
  it("reports every status to the auth context, so the shell can say what is happening", async () => {
    vi.mocked(fetch).mockResolvedValue(outage());
    const { result } = renderHook(() => useApi());

    await expect(result.current.get("/api/x")).rejects.toThrow();
    expect(noteApiStatus).toHaveBeenCalledWith(503, { relayed: false });

    vi.mocked(fetch).mockResolvedValue(response(200, "OK", { ok: true }));
    await result.current.get("/api/x");
    expect(noteApiStatus).toHaveBeenLastCalledWith(200, { relayed: false });
  });

  // BP-607. The caller that knows its endpoint is reporting a third party says so, and the shell
  // is told the difference; an ordinary POST to the same helper is unchanged.
  it("marks a relayed endpoint's answer, so a mail server's refusal is not read as an outage", async () => {
    vi.mocked(fetch).mockResolvedValue(response(502, "Bad Gateway", { error: "550 refused" }));
    const { result } = renderHook(() => useApi());

    await expect(result.current.post("/api/admin/email", {}, { relayed: true })).rejects.toThrow();
    expect(noteApiStatus).toHaveBeenCalledWith(502, { relayed: true });

    await expect(result.current.post("/api/projects", {})).rejects.toThrow();
    expect(noteApiStatus).toHaveBeenLastCalledWith(502, { relayed: false });
  });

  // BP-1176. A GET can speak for a third party too: a task's GitLab activity answers 502 for GitLab.
  it("marks a relayed GET the same way", async () => {
    vi.mocked(fetch).mockResolvedValue(response(502, "Bad Gateway", { error: "GitLab answered 401" }));
    const { result } = renderHook(() => useApi());

    await expect(result.current.get("/api/projects/p/tasks/t/gitlab-activity", { relayed: true })).rejects.toThrow();
    expect(noteApiStatus).toHaveBeenCalledWith(502, { relayed: true });

    await expect(result.current.get("/api/projects")).rejects.toThrow();
    expect(noteApiStatus).toHaveBeenLastCalledWith(502, { relayed: false });
  });

  // The endpoint is marked, the status is not: the middleware answers 503 from this same route
  // when the database is unreachable, and that is this instance's own voice.
  it("keeps a relayed endpoint's 503 as an outage, because that one is ours", async () => {
    vi.mocked(fetch).mockResolvedValue(outage());
    const { result } = renderHook(() => useApi());

    await expect(result.current.post("/api/admin/email", {}, { relayed: true })).rejects.toThrow();
    expect(noteApiStatus).toHaveBeenCalledWith(503, { relayed: false });
  });

  it("reports the status from upload and stream too", async () => {
    vi.mocked(fetch).mockResolvedValue(outage());
    const { result } = renderHook(() => useApi());

    await expect(result.current.upload("/api/uploads", new FormData())).rejects.toThrow();
    await result.current.stream("/api/pm/chat", {});

    expect(noteApiStatus.mock.calls).toEqual([[503, undefined], [503, undefined]]);
  });
});

describe("useApi organisation limit (BP-894)", () => {
  it("tells the shell when the organisation's requests for the minute are spent, from every kind of call", async () => {
    vi.mocked(fetch).mockResolvedValue(
      response(429, "Too Many Requests", { error: "This organisation has made more than 6000 requests in a minute." }, {
        "retry-after": "42",
        "x-organisation-limit": "organisation",
      })
    );
    const { result } = renderHook(() => useApi());

    await expect(result.current.get("/api/x")).rejects.toThrow("This organisation has made more than 6000 requests");
    await expect(result.current.upload("/api/uploads", new FormData())).rejects.toThrow();
    await result.current.stream("/api/pm/chat", {});

    expect(noteRequestLimit.mock.calls).toEqual([
      ["organisation", 42],
      ["organisation", 42],
      ["organisation", 42],
    ]);
  });

  it("leaves it alone for a 429 that is one person's throttle", async () => {
    vi.mocked(fetch).mockResolvedValue(response(429, "Too Many Requests", { error: "Too many invitations." }, { "retry-after": "900" }));
    const { result } = renderHook(() => useApi());

    await expect(result.current.get("/api/x")).rejects.toThrow("Too many invitations.");
    expect(noteRequestLimit).not.toHaveBeenCalled();
  });

  it("tells the shell when one account's share is spent", async () => {
    vi.mocked(fetch).mockResolvedValue(
      response(429, "Too Many Requests", { error: "You have made more than 3000 requests in a minute." }, {
        "retry-after": "7",
        "x-organisation-limit": "principal",
      })
    );
    const { result } = renderHook(() => useApi());

    await expect(result.current.get("/api/x")).rejects.toThrow("You have made more than 3000 requests");
    expect(noteRequestLimit).toHaveBeenCalledWith("principal", 7);
  });
});

describe("useApi suspended organisation (BP-893)", () => {
  it("tells the shell the organisation is suspended instead of reporting an outage, from an already open page", async () => {
    vi.mocked(fetch).mockResolvedValue(
      response(503, "Service Unavailable", { error: "This organisation is suspended.", suspended: true }, { "x-organisation-suspended": "1" })
    );
    const { result } = renderHook(() => useApi());

    await expect(result.current.get("/api/x")).rejects.toThrow("This organisation is suspended.");
    expect(noteSuspended).toHaveBeenCalledTimes(1);
    expect(noteApiStatus).not.toHaveBeenCalled();
  });

  it("still reports an ordinary 503 as an outage", async () => {
    vi.mocked(fetch).mockResolvedValue(response(503, "Service Unavailable", { error: "The database is unreachable." }));
    const { result } = renderHook(() => useApi());

    await expect(result.current.get("/api/x")).rejects.toThrow();
    expect(noteSuspended).not.toHaveBeenCalled();
    expect(noteApiStatus).toHaveBeenCalledWith(503, { relayed: false });
  });
});

describe("useApi asking only for what changed", () => {
  it("hands over the answer's tag, and sends it back when asked to", async () => {
    vi.mocked(fetch).mockResolvedValue(response(200, "OK", [1], { etag: 'W/"a"' }));
    const { result } = renderHook(() => useApi());
    const onTag = vi.fn();

    await expect(result.current.get("/api/x", { onTag })).resolves.toEqual([1]);
    expect(onTag).toHaveBeenCalledWith('W/"a"');
    expect(vi.mocked(fetch).mock.calls[0][1]?.headers).not.toHaveProperty("If-None-Match");

    await result.current.get("/api/x", { ifNoneMatch: 'W/"a"' });
    expect(vi.mocked(fetch).mock.calls[1][1]?.headers).toMatchObject({ "If-None-Match": 'W/"a"' });
  });

  it("answers null for a 304, which has no body to read and is no failure", async () => {
    vi.mocked(fetch).mockResolvedValue(response(304, "Not Modified"));
    const { result } = renderHook(() => useApi());

    await expect(result.current.get("/api/x", { ifNoneMatch: 'W/"a"' })).resolves.toBeNull();
    expect(noteApiStatus).toHaveBeenCalledWith(304, expect.anything());
  });

  it("asks for the time of the read only when told to, and hands it over with a 304 too", async () => {
    const { result } = renderHook(() => useApi());
    const onReadAt = vi.fn();
    const at = "2027-01-02T10:00:00.000Z";

    vi.mocked(fetch).mockResolvedValueOnce(response(200, "OK", [1], { "x-read-at": at }));
    await result.current.get("/api/x", { onReadAt });
    vi.mocked(fetch).mockResolvedValueOnce(response(304, "Not Modified", undefined, { "x-read-at": at }));
    await result.current.get("/api/x", { onReadAt });
    vi.mocked(fetch).mockResolvedValueOnce(response(200, "OK", [1]));
    await result.current.get("/api/x", { onReadAt });
    vi.mocked(fetch).mockResolvedValueOnce(response(200, "OK", [1]));
    await result.current.get("/api/x");

    expect(onReadAt.mock.calls).toEqual([[at], [at], [null]]);
    const asked = vi.mocked(fetch).mock.calls.map(([, init]) => (init!.headers as Record<string, string>)["x-read-at"]);
    expect(asked).toEqual(["1", "1", "1", undefined]);
  });
});
