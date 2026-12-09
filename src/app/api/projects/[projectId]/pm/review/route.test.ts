import { describe, it, expect, vi, beforeEach } from "vitest";

const findOne = vi.fn();
const startBoardReview = vi.fn();
const after = vi.fn();
let user: Record<string, unknown> = {};

// The gateway's counters are its own tests' business (src/lib/ai-gateway): these only need the door to open
const checkBudget = vi.hoisted(() => vi.fn(async () => ({ refusal: null as unknown, counter: "month" })));
vi.mock("@/lib/ai-gateway/budget", () => ({ counterKindOf: async () => "month", checkBudget }));
const getOrganisation = vi.hoisted(() => vi.fn(async () => ({ aiLockedAt: null as Date | null, aiLockedReason: "" })));
vi.mock("@/lib/organisation", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/organisation")>()), getOrganisation }));
vi.mock("@/lib/ai-gateway/usage", () => ({ recordUsage: vi.fn() }));
// The project's own model, or the default: reading the organisation's setting is a database call these tests do not make
vi.mock("@/lib/pm/availability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pm/availability")>()),
  resolvePmModel: async (_db: unknown, model?: string) => model || "openai/gpt-6-luna",
}));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after }));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/models/project", () => ({ Project: { findOne } }));
vi.mock("@/lib/pm/pm-user", () => ({ getPmUser: async () => ({ _id: "pm-user" }) }));
vi.mock("@/lib/pm/scheduler", () => ({ startBoardReview }));
const resolveModelKey = vi.hoisted(() => vi.fn());
vi.mock("@/lib/model-keys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/model-keys")>()),
  resolveModelKey,
}));
vi.mock("@/lib/middleware", () => ({
  withProjectPermission:
    (_permission: string, handler: (req: Request, ctx: unknown) => Promise<Response>) =>
    (req: Request, ctx: object) =>
      handler(req, { ...ctx, user, db: scopedToDefaultOrganisation() }),
}));

const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const { POST } = await import("./route");

const run = () =>
  POST(new Request("https://app.example.com/x", { method: "POST" }), { params: Promise.resolve({ projectId: "p1" }) } as never);

beforeEach(() => {
  vi.clearAllMocks();
  user = { _id: "owner", viaMachineCredential: false };
  findOne.mockReturnValue({ lean: async () => ({ _id: "p1", key: "BP", pm: { enabled: true } }) });
  startBoardReview.mockResolvedValue({ status: "started", done: Promise.resolve() });
  resolveModelKey.mockResolvedValue({ ok: true, key: "k", source: "own" });
});

// BP-471
describe("POST /api/projects/:projectId/pm/review", () => {
  it("answers before the review finishes, and hands the review itself to after()", async () => {
    // Never settles: a route that waited for the review would never answer
    const done = new Promise<void>(() => {});
    startBoardReview.mockResolvedValue({ status: "started", done });

    const res = await run();

    expect(res.status).toBe(202);
    expect(startBoardReview).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", "BP", { enabled: true }, "pm-user");
    expect(after).toHaveBeenCalledTimes(1);
    // What after() keeps alive is the review, not some other promise
    expect(after.mock.calls[0][0]()).toBe(done);
  });

  // BP-1001: the owner who pressed the button is told, rather than a 202 and a line in the server's log
  it("refuses with 403, naming the model, when the platform's key does not run the project's model", async () => {
    resolveModelKey.mockResolvedValue({ ok: true, key: "k", source: "managed" });
    findOne.mockReturnValue({ lean: async () => ({ _id: "p1", key: "BP", pm: { enabled: true, model: "moonshotai/kimi-k2.6" } }) });

    const res = await run();

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ reason: "model_not_managed", model: "moonshotai/kimi-k2.6", error: expect.stringMatching(/^The model moonshotai\/kimi-k2\.6 is not available/) });
    expect(startBoardReview).not.toHaveBeenCalled();
  });

  it("answers 404 for a project that does not exist", async () => {
    findOne.mockReturnValue({ lean: async () => null });

    expect((await run()).status).toBe(404);
    expect(startBoardReview).not.toHaveBeenCalled();
  });

  it("starts for an owner's machine credential, as the PM chat does on the same budget (BP-1150)", async () => {
    user = { _id: "owner", viaMachineCredential: true };
    startBoardReview.mockResolvedValue({ status: "started", done: Promise.resolve() });

    expect((await run()).status).toBe(202);
    expect(startBoardReview).toHaveBeenCalledTimes(1);
  });

  it("refuses without a model key, rather than spending a turn on a warning", async () => {
    resolveModelKey.mockResolvedValue({ ok: false, reason: "not_configured", plan: "free" });

    const res = await run();

    expect(res.status).toBe(503);
    expect(startBoardReview).not.toHaveBeenCalled();
  });

  it("answers 429 with the number and the renewal when the organisation has used its AI allowance, and starts nothing", async () => {
    resolveModelKey.mockResolvedValue({ ok: true, key: "k", source: "managed" });
    checkBudget.mockResolvedValueOnce({ refusal: { scope: "month", used: 15_000_000, limit: 15_000_000, resetsAt: new Date("2026-11-01T00:00:00Z") }, counter: "month" });

    const res = await run();

    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ reason: "ai_budget", scope: "month", used: 15_000_000, limit: 15_000_000, resetsAt: "2026-11-01T00:00:00.000Z" });
    expect(startBoardReview).not.toHaveBeenCalled();
  });

  it("answers 403 with the operator's words while its key is switched off for the organisation, and starts nothing", async () => {
    resolveModelKey.mockResolvedValue({ ok: true, key: "k", source: "managed" });
    getOrganisation.mockResolvedValueOnce({ aiLockedAt: new Date(), aiLockedReason: "abuse report 17" });

    const res = await run();

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ reason: "ai_locked" });
    expect(startBoardReview).not.toHaveBeenCalled();
  });

  it("says why when the PM is off or locked for the project", async () => {
    findOne.mockReturnValue({ lean: async () => ({ _id: "p1", key: "BP", pm: { enabled: true, lockedByInstance: true } }) });

    const res = await run();

    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("disabled for this project by an admin");
    expect(startBoardReview).not.toHaveBeenCalled();
  });

  it("names the cap or the running turn that stops it", async () => {
    startBoardReview.mockResolvedValue({ status: "skipped", reason: "the daily turn cap (3) is reached" });

    const res = await run();

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("The review cannot run: the daily turn cap (3) is reached.");
    expect(after).not.toHaveBeenCalled();
  });
});
