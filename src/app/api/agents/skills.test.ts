import { beforeEach, describe, expect, it, vi } from "vitest";

const { getAuthUser, check, create, findOne, chosen } = vi.hoisted(() => ({
  getAuthUser: vi.fn(),
  check: vi.fn(),
  create: vi.fn(),
  findOne: vi.fn(),
  chosen: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getAuthUser, RateLimitError: class extends Error {} }));
vi.mock("@/lib/grants", () => ({ check, accessibleProjectIds: vi.fn() }));
vi.mock("@/models/agent", () => ({ Agent: { create, findOne } }));
vi.mock("@/models/agentBlock", () => ({ AgentBlock: { find: () => ({ sort: () => ({ lean: async () => [] }) }) } }));
vi.mock("@/lib/agent-skills", () => ({ chosenSkills: (_db: unknown, raw: unknown) => chosen(raw) }));

const { POST } = await import("./route");
const { PUT } = await import("./[agentId]/route");

const AGENT = "69a52e3b399b27d3cbb2c5a5";
const [OLD, NEW] = ["6aa5093477594ac4be8677ea", "6aa5093477594ac4be8677eb"];
const ANNA = { _id: "u1", username: "anna", role: "member" };

let stored: Record<string, unknown>;
const save = vi.fn();

// Read once to be changed and once, populated, to be answered
const query = () => Object.assign(Promise.resolve(stored), { populate: () => ({ lean: async () => stored }) });
const request = (method: string, body: unknown) => new Request("http://localhost/api/agents", { method, body: JSON.stringify(body) });
const put = async (body: unknown) => {
  const response = await PUT(request("PUT", body), { params: Promise.resolve({ agentId: AGENT }) });
  return [response.status, await response.json()];
};

beforeEach(() => {
  vi.clearAllMocks();
  getAuthUser.mockResolvedValue(ANNA);
  check.mockResolvedValue(false);
  stored = { _id: AGENT, name: "Mine", description: "", scope: "user", owner: "u1", project: null, composition: {}, skills: [OLD], builtIn: false, save };
  findOne.mockImplementation(query);
  create.mockImplementation(async (doc: object) => (stored = { ...doc, _id: AGENT }));
  chosen.mockImplementation(async (ids: string[]) => ({ ids }));
});

describe("the skills of an agent", () => {
  it.each([
    ["its owner", ANNA],
    ["its owner's token, as its gates and steps", { ...ANNA, viaMachineCredential: true }],
  ])("are chosen by %s", async (_who, user) => {
    getAuthUser.mockResolvedValue(user);
    expect(await put({ skills: [NEW] })).toMatchObject([200, { skills: [NEW] }]);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("are not chosen by somebody who may not edit the agent", async () => {
    stored.owner = "u2";
    expect((await put({ skills: [NEW] }))[0]).toBe(403);
    expect([chosen.mock.calls, save.mock.calls]).toEqual([[], []]);
  });

  it("stay when a save does not name them, and go when it names none", async () => {
    expect(await put({ name: "Renamed" })).toMatchObject([200, { name: "Renamed", skills: [OLD] }]);
    expect(await put({ skills: [] })).toMatchObject([200, { skills: [] }]);
  });

  it("refuse the whole save with their reason", async () => {
    chosen.mockResolvedValue({ error: "A skill is chosen twice" });
    expect(await put({ name: "Renamed", skills: [NEW, NEW] })).toEqual([400, { error: "A skill is chosen twice" }]);
    expect(save).not.toHaveBeenCalled();
  });

  it("can come with a new agent, and are none without", async () => {
    const made = async (body: object) => (await POST(request("POST", { name: "New", ...body }), { params: Promise.resolve({}) })).status;
    expect(await made({ skills: [NEW] })).toBe(201);
    expect(await made({})).toBe(201);
    expect(create.mock.calls.map(([doc]) => doc.skills)).toEqual([[NEW], []]);
    chosen.mockResolvedValue({ error: "no" });
    expect(await made({ skills: [NEW] })).toBe(400);
    expect(create).toHaveBeenCalledTimes(2);
  });
});
