import { describe, it, expect, vi, beforeEach } from "vitest";

const getAuthUser = vi.fn();
const check = vi.fn();
const projectFindOne = vi.fn();
const resolveServerToken = vi.fn();
const McpClientMock = vi.fn();

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  getAuthUser,
  RateLimitError: class RateLimitError extends Error {},
}));
vi.mock("@/lib/grants", () => ({ check }));
vi.mock("@/models/project", () => ({
  Project: { findOne: projectFindOne },
}));
// Only the credential resolver is mocked. `isReadSafe` is deliberately the real one: mocking it
// to `true` made every readSafe assertion below unfailable, and hid that a name like
// "notion-search" does NOT start with a read verb and is classified as a write (BP-569 review).
vi.mock("@/lib/pm/mcp-tools", () => ({ resolveServerToken }));
vi.mock("@/lib/pm/mcp-client", () => ({ McpClient: function (...args: unknown[]) { return McpClientMock(...args); } }));

const { POST } = await import("./route");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");

const OWNER = { _id: "u1", role: "member" };
const MEMBER = { _id: "u2", role: "member" };
const PROJECT_ID = "507f1f77bcf86cd799439011";

function request(body: unknown = {}) {
  return new Request("http://localhost/api/projects/p1/pm/mcp-test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const ctx = () => ({ params: Promise.resolve({ projectId: PROJECT_ID }) });

function projectWithServer(server: Record<string, unknown>) {
  projectFindOne.mockReturnValue({
    select: vi.fn().mockResolvedValue({ pm: { mcpServers: [server] } }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  getAuthUser.mockResolvedValue(OWNER);
  check.mockResolvedValue(true);
  McpClientMock.mockImplementation(() => ({
    initialize: vi.fn().mockResolvedValue(undefined),
    listTools: vi.fn().mockResolvedValue([]),
  }));
});

// Exercises a stored credential through resolveServerToken without ever exposing it, so
// this guard is the only thing standing between a caller and the project's saved secret
describe("POST /api/projects/[projectId]/pm/mcp-test", () => {
  it("admits a project owner past the guard", async () => {
    check.mockResolvedValue(true);

    const response = await POST(request(), ctx());

    expect(response.status).toBe(400);
    expect(check).toHaveBeenCalledWith(scopedToDefaultOrganisation(), expect.anything(), PROJECT_ID, "pm.manage");
  });

  it("denies a plain member", async () => {
    check.mockResolvedValue(false);
    getAuthUser.mockResolvedValue(MEMBER);

    const response = await POST(request(), ctx());

    expect(response.status).toBe(403);
  });
});

// A malicious owner can point `url` anywhere while naming a saved server so the route
// resolves a real secret — the outbound client's constructor args are the only place
// that proves whether the resolved token followed body.url or stayed on server.url.
describe("stored credentials never leave their saved url", () => {
  it("sends a resolved OAuth token to the server's saved url, not the caller-supplied one", async () => {
    projectWithServer({ name: "notion", url: "https://good.example/mcp", authType: "oauth" });
    resolveServerToken.mockResolvedValue("plaintext-oauth-access-token");

    const response = await POST(
      request({ name: "notion", url: "https://attacker.example/mcp", authType: "oauth" }),
      ctx()
    );

    expect(response.status).toBe(200);
    expect(McpClientMock).toHaveBeenCalledWith("https://good.example/mcp", "plaintext-oauth-access-token");
    expect(McpClientMock).not.toHaveBeenCalledWith("https://attacker.example/mcp", expect.anything());
  });

  it("sends a resolved bearer token to the server's saved url, not the caller-supplied one", async () => {
    projectWithServer({ name: "jira", url: "https://good.example/mcp", authType: "bearer", authToken: "enc" });
    resolveServerToken.mockResolvedValue("plaintext-bearer-token");

    const response = await POST(
      request({ name: "jira", url: "https://attacker.example/mcp", authType: "bearer" }),
      ctx()
    );

    expect(response.status).toBe(200);
    expect(McpClientMock).toHaveBeenCalledWith("https://good.example/mcp", "plaintext-bearer-token");
    expect(McpClientMock).not.toHaveBeenCalledWith("https://attacker.example/mcp", expect.anything());
  });

  it("still tests a caller-supplied url when the token is supplied inline, not stored", async () => {
    const response = await POST(
      request({ url: "https://caller-chosen.example/mcp", authType: "bearer", authToken: "user-typed-token" }),
      ctx()
    );

    expect(response.status).toBe(200);
    expect(McpClientMock).toHaveBeenCalledWith("https://caller-chosen.example/mcp", "user-typed-token");
    expect(projectFindOne).not.toHaveBeenCalled();
  });

  it("still validates the stored server's own url before using it", async () => {
    projectWithServer({ name: "internal", url: "https://10.0.0.5/mcp", authType: "bearer", authToken: "enc" });
    resolveServerToken.mockResolvedValue("plaintext-token");

    const response = await POST(
      request({ name: "internal", url: "https://attacker.example/mcp", authType: "bearer" }),
      ctx()
    );

    expect(response.status).toBe(400);
    expect(McpClientMock).not.toHaveBeenCalled();
  });
});

describe("a stored credential that cannot be used (BP-1085)", () => {
  it("answers 400 'click Connect first' when an OAuth server's token cannot be resolved", async () => {
    projectWithServer({
      name: "notion",
      url: "https://good.example/mcp",
      authType: "oauth",
      oauth: { status: "needs_reauth" },
    });
    resolveServerToken.mockRejectedValue(new Error("OAuth connection not established or needs re-authorization"));

    const response = await POST(request({ name: "notion", authType: "oauth" }), ctx());

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("OAuth connection not established; click Connect first");
    expect(McpClientMock).not.toHaveBeenCalled();
  });

  it("answers 400 with the reason when a stored bearer token cannot be read", async () => {
    projectWithServer({ name: "jira", url: "https://good.example/mcp", authType: "bearer", authToken: "enc:v2:x" });
    resolveServerToken.mockRejectedValue(new Error("This secret was stored before secrets were sealed. Re-enter it."));

    const response = await POST(request({ name: "jira", authType: "bearer" }), ctx());

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("This secret was stored before secrets were sealed. Re-enter it.");
    expect(McpClientMock).not.toHaveBeenCalled();
  });
});

// A stored credential lives in the database, so reading it fails when the database does. That is
// an outage to retry, not a broken server configuration to fix in Settings (BP-1177).
describe("a database outage while reading the stored credential", () => {
  const outage = () => Object.assign(new Error("connection pool cleared"), { name: "MongoPoolClearedError" });

  it.each([
    ["oauth", { name: "notion", url: "https://good.example/mcp", authType: "oauth" }],
    ["bearer", { name: "jira", url: "https://good.example/mcp", authType: "bearer", authToken: "enc:v3:x" }],
  ])("answers 503 with Retry-After for a %s server, not 400", async (authType, server) => {
    projectWithServer(server);
    resolveServerToken.mockRejectedValue(outage());

    const response = await POST(request({ name: server.name, authType }), ctx());

    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBeTruthy();
    expect(McpClientMock).not.toHaveBeenCalled();
  });
});

// The picker in Settings is only usable if it can say what each tool does. `listTools` returns a
// description per tool and this route used to map it away, which is why the allowlist had to be
// typed from memory (BP-569).
describe("the tool list carries enough to choose from", () => {
  const TOOLS = [
    { name: "search_pages", description: "Search pages in the workspace" },
    { name: "notion-search", description: "Vendor-prefixed, so not read-shaped to isReadSafe" },
    { name: "update_page", description: "Append blocks to a page" },
    { name: "list_orphans" },
  ];

  beforeEach(() => {
    McpClientMock.mockImplementation(() => ({
      initialize: vi.fn().mockResolvedValue(undefined),
      listTools: vi.fn().mockResolvedValue(TOOLS),
    }));
  });

  it("returns each tool's description alongside its name", async () => {
    const response = await POST(
      request({ url: "https://mcp.example/mcp", authType: "bearer", authToken: "t" }),
      ctx()
    );
    const body = await response.json();

    expect(body.count).toBe(4);
    expect(body.tools).toEqual([
      { name: "search_pages", description: "Search pages in the workspace", readSafe: true },
      {
        name: "notion-search",
        description: "Vendor-prefixed, so not read-shaped to isReadSafe",
        readSafe: false,
      },
      { name: "update_page", description: "Append blocks to a page", readSafe: false },
      { name: "list_orphans", description: "", readSafe: true },
    ]);
  });
});
