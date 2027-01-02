import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Types } from "mongoose";

const { identity, logProjectAudit, findById, findOneAndUpdate, originFor, permissions } = vi.hoisted(() => ({
  identity: { viaMachineCredential: false },
  logProjectAudit: vi.fn(),
  findById: vi.fn(),
  findOneAndUpdate: vi.fn(),
  originFor: vi.fn(),
  permissions: [] as string[],
}));
const ORGANISATION = new Types.ObjectId("0000000000000000000000a1");
const BOARD = new Types.ObjectId("0000000000000000000000c3");

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/projectAudit", () => ({ logProjectAudit }));
vi.mock("@/lib/organisation-host", () => ({ originFor }));
vi.mock("@/lib/middleware", () => ({
  withProjectPermission: (permission: string, handler: (request: Request, context: unknown) => Promise<Response>) => {
    permissions.push(permission);
    return (request: Request) =>
      handler(request, {
        user: { _id: "u1", ...identity },
        db: { organisation: ORGANISATION, Project: { findById, findOneAndUpdate } },
        params: Promise.resolve({ projectId: String(BOARD) }),
      });
  },
}));

const { GET, POST, DELETE } = await import("./route");
const { decryptSecret, encryptSecret } = await import("@/lib/encryption");

const ADDRESS = `https://acme.example/api/projects/${BOARD}/github/webhook`;
const call = async (handler: unknown) => {
  const response = await (handler as (request: Request) => Promise<Response>)(new Request("https://x/api"));
  return { status: response.status, body: await response.json(), cache: response.headers.get("cache-control") };
};
const stored = () => findOneAndUpdate.mock.calls.at(-1)![1].$set.githubWebhook;
const holding = (githubWebhook: object | null) => {
  const found = { lean: async () => ({ _id: BOARD, githubWebhook }) };
  findById.mockReturnValue(found);
  findOneAndUpdate.mockReturnValue(found);
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("ENCRYPTION_KEY", "11".repeat(32));
  identity.viaMachineCredential = false;
  originFor.mockResolvedValue("https://acme.example");
  holding(null);
});
afterEach(() => vi.unstubAllEnvs());

describe("the project's GitHub webhook secret (BP-1256)", () => {
  it("is for whoever manages integrations", () => {
    expect(permissions).toEqual(["integration.manage", "integration.manage", "integration.manage"]);
  });

  it("is made here, stored sealed and answered once, uncached", async () => {
    const { status, body, cache } = await call(POST);

    expect(status).toBe(200);
    expect(cache).toBe("no-store");
    expect(body).toMatchObject({ address: ADDRESS, configured: true, lastDelivery: null, secret: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(stored().secret).toMatch(/^enc:v3:/);
    expect(decryptSecret(stored().secret, ORGANISATION)).toBe(body.secret);
    expect(logProjectAudit).toHaveBeenCalledExactlyOnceWith(expect.anything(), BOARD, "u1", "github_webhook_secret_created");
  });

  it("is never answered again", async () => {
    const at = new Date("2027-01-02T10:00:00Z");
    holding({ secret: encryptSecret("right", ORGANISATION), createdAt: at, lastDelivery: { at, event: "ping", result: "ping", detail: "" } });
    const { body } = await call(GET);
    expect(body).toEqual({
      address: ADDRESS, configured: true, unreadable: false, syncs: true, createdAt: at.toISOString(),
      lastDelivery: { at: at.toISOString(), event: "ping", result: "ping", detail: "" },
    });
  });

  it("is said to be unreadable when it no longer opens", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    holding({ secret: "enc:v3:sealed", createdAt: new Date(), lastDelivery: null });
    expect((await call(GET)).body).toMatchObject({ configured: true, unreadable: true });
  });

  it("says whether this instance syncs in the background", async () => {
    vi.stubEnv("GITHUB_SYNC_TICK_MS", "0");
    expect((await call(GET)).body.syncs).toBe(false);
  });

  it("calls a reread nobody finished a failed one, after it can no longer be running", async () => {
    const reading = (age: number) =>
      holding({ secret: "enc:v3:sealed", createdAt: new Date(), lastDelivery: { at: new Date(Date.now() - age), event: "status", result: "reading", detail: "" } });
    reading(60_000);
    expect((await call(GET)).body.lastDelivery.result).toBe("reading");
    reading(6 * 60_000);
    expect((await call(GET)).body.lastDelivery.result).toBe("failed");
  });

  it("is replaced by another one, which starts with no delivery", async () => {
    holding({ secret: "enc:v3:old", createdAt: new Date(), lastDelivery: { at: new Date(), event: "ping", result: "ping", detail: "" } });
    const first = await call(POST);
    const second = await call(POST);
    expect(first.body.secret).not.toBe(second.body.secret);
    expect(stored().lastDelivery).toBeNull();
    expect(Object.keys(findOneAndUpdate.mock.calls.at(-1)![1].$set), "the pause GitHub asked for stays").toEqual(["githubWebhook"]);
    expect(logProjectAudit.mock.calls.map((c) => c[3])).toEqual(["github_webhook_secret_replaced", "github_webhook_secret_replaced"]);
  });

  it("is removed whole", async () => {
    holding({ secret: "enc:v3:old", createdAt: new Date() });
    expect((await call(DELETE)).body).toMatchObject({ configured: false, lastDelivery: null });
    expect(stored()).toBeNull();
    expect(logProjectAudit.mock.calls.map((c) => c[3])).toEqual(["github_webhook_secret_removed"]);

    holding(null);
    await call(DELETE);
    expect(logProjectAudit).toHaveBeenCalledTimes(1);
  });

  it("is neither made nor removed with a token", async () => {
    identity.viaMachineCredential = true;
    for (const handler of [POST, DELETE]) expect((await call(handler)).status).toBe(403);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("is not made on a server that could only store it in the clear", async () => {
    vi.stubEnv("ENCRYPTION_KEY", "");
    const { status, body } = await call(POST);
    expect(status).toBe(503);
    expect(body.error).toContain("ENCRYPTION_KEY");
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("has no address on an instance that does not know its own", async () => {
    originFor.mockResolvedValue(null);
    expect((await call(GET)).body.address).toBeNull();
  });

  it("answers 404 for a board that is gone", async () => {
    findById.mockReturnValue({ lean: async () => null });
    findOneAndUpdate.mockReturnValue({ lean: async () => null });
    for (const handler of [GET, POST, DELETE]) expect((await call(handler)).status).toBe(404);
  });
});
