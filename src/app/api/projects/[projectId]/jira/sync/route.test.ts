import { describe, it, expect, vi, beforeEach } from "vitest";

const getAuthUser = vi.fn();
const check = vi.fn();
const syncProjectWithJira = vi.fn();
const jiraSyncState = vi.fn(async () => ({ syncedAt: null }));
const plan = vi.hoisted(() => ({ value: "pro" as "free" | "pro" }));

vi.mock("@/lib/board-version", () => ({ raiseBoardVersion: vi.fn() }));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getAuthUser }));
vi.mock("@/lib/grants", () => ({ check }));
vi.mock("@/lib/organisation", () => ({
  getOrganisation: async () => ({ _id: "t1", entitlements: { plan: plan.value, features: [] } }),
}));
vi.mock("@/ee/connectors/jira/sync", () => ({ syncProjectWithJira, jiraSyncState }));

const { GET, POST } = await import("./route");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");

const PROJECT_ID = "507f1f77bcf86cd799439011";
const sync = () =>
  POST(new Request(`http://localhost/api/projects/${PROJECT_ID}/jira/sync`, { method: "POST" }), {
    params: Promise.resolve({ projectId: PROJECT_ID }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  plan.value = "pro";
  getAuthUser.mockResolvedValue({ _id: "u1", role: "member" });
  check.mockResolvedValue(true);
  syncProjectWithJira.mockResolvedValue(Response.json({ synced: true }));
});

describe("POST /api/projects/[projectId]/jira/sync", () => {
  it("syncs the project on a Pro instance", async () => {
    const res = await sync();

    expect(res.status).toBe(200);
    expect(syncProjectWithJira).toHaveBeenCalledWith(scopedToDefaultOrganisation(), PROJECT_ID);
  });

  it("answers 402 on a free instance, without syncing", async () => {
    plan.value = "free";

    const res = await sync();

    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ feature: "integrations.jira", plan: "free" });
    expect(syncProjectWithJira).not.toHaveBeenCalled();
  });

  it("still answers a person who does not own the board with 403 before any plan question", async () => {
    plan.value = "free";
    check.mockResolvedValue(false);

    const res = await sync();

    expect(res.status).toBe(403);
    expect(syncProjectWithJira).not.toHaveBeenCalled();
  });
});

describe("GET /api/projects/[projectId]/jira/sync", () => {
  const state = () => GET(new Request(`http://localhost/api/projects/${PROJECT_ID}/jira/sync`), { params: Promise.resolve({ projectId: PROJECT_ID }) });

  it("answers the state of the sync, behind the same permission and plan", async () => {
    expect(await (await state()).json()).toEqual({ syncedAt: null });

    plan.value = "free";
    expect((await state()).status).toBe(402);
    check.mockResolvedValue(false);
    expect((await state()).status).toBe(403);
    expect(jiraSyncState).toHaveBeenCalledTimes(1);
  });
});
