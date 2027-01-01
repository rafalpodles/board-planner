import { describe, it, expect, vi, beforeEach } from "vitest";

const getAuthUser = vi.fn();
const check = vi.fn();
const jiraStatusChoices = vi.fn();
const plan = vi.hoisted(() => ({ value: "pro" as "free" | "pro" }));

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getAuthUser }));
vi.mock("@/lib/grants", () => ({ check }));
vi.mock("@/lib/organisation", () => ({
  getOrganisation: async () => ({ _id: "t1", entitlements: { plan: plan.value, features: [] } }),
}));
vi.mock("@/ee/connectors/jira/sync", () => ({ jiraStatusChoices }));

const { GET } = await import("./route");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");

const PROJECT_ID = "507f1f77bcf86cd799439011";
const read = () =>
  GET(new Request(`http://localhost/api/projects/${PROJECT_ID}/jira/statuses`), {
    params: Promise.resolve({ projectId: PROJECT_ID }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  plan.value = "pro";
  getAuthUser.mockResolvedValue({ _id: "u1", role: "member" });
  check.mockResolvedValue(true);
  jiraStatusChoices.mockResolvedValue(Response.json({ statuses: [] }));
});

describe("GET /api/projects/[projectId]/jira/statuses", () => {
  it("lists the statuses on a Pro instance", async () => {
    const res = await read();

    expect(res.status).toBe(200);
    expect(jiraStatusChoices).toHaveBeenCalledWith(scopedToDefaultOrganisation(), PROJECT_ID);
  });

  it("answers 402 on a free instance, without asking Jira", async () => {
    plan.value = "free";

    const res = await read();

    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ feature: "integrations.jira", plan: "free" });
    expect(jiraStatusChoices).not.toHaveBeenCalled();
  });

  it("still answers a person who does not own the board with 403 before any plan question", async () => {
    plan.value = "free";
    check.mockResolvedValue(false);

    const res = await read();

    expect(res.status).toBe(403);
    expect(jiraStatusChoices).not.toHaveBeenCalled();
  });
});
