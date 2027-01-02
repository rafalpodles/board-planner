import { isAdministration } from "@/lib/permissions";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DEFAULT_ORGANISATION_ID } from "@/lib/organisation-field";

const getAuthUser = vi.fn();
const check = vi.fn();
const projectLean = vi.fn();
const projectFindOne = vi.fn();
const workerFind = vi.fn();
const workerLean = vi.fn();
const firstTask = vi.fn();
const agentLean = vi.fn();
const ownAgent = vi.fn();
const gatedAgents = vi.fn();
const taskExists = vi.fn();
const grantCount = vi.fn();
const sprintExists = vi.fn();
const oauthExists = vi.fn();
const userLean = vi.fn();
const userUpdate = vi.fn();
const settingsLean = vi.fn();
const getOrganisation = vi.fn();
const modelKeyAvailability = vi.fn();

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  getAuthUser,
  RateLimitError: class RateLimitError extends Error {},
}));
vi.mock("@/lib/grants", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/grants")>();
  return { ...actual, check, accessibleProjectIds: vi.fn() };
});
vi.mock("@/lib/organisation", () => ({ getOrganisation }));
vi.mock("@/lib/model-keys", () => ({ modelKeyAvailability }));
vi.mock("@/models/project", () => ({
  Project: { findOne: (...a: unknown[]) => (projectFindOne(...a), { lean: projectLean }) },
}));
vi.mock("@/models/worker", () => ({
  Worker: { find: (...a: unknown[]) => (workerFind(...a), { lean: workerLean }) },
}));
vi.mock("@/models/task", () => ({ Task: { exists: taskExists, findOne: () => ({ sort: () => ({ lean: firstTask }) }) } }));
vi.mock("@/models/agent", () => ({
  Agent: {
    findOne: (filter: { $or?: unknown }) => ({ lean: filter.$or ? ownAgent : agentLean }),
    find: () => ({ lean: gatedAgents }),
  },
}));
vi.mock("@/models/agentBlock", () => ({ AgentBlock: { find: (filter: { kind?: string }) => ({ lean: async () => (filter.kind === "step" ? [] : [{ key: "gate" }]) }) } }));
vi.mock("@/models/grant", () => ({ Grant: { countDocuments: grantCount } }));
vi.mock("@/models/sprint", () => ({ Sprint: { exists: sprintExists } }));
vi.mock("@/models/oauthToken", () => ({ OAuthToken: { exists: oauthExists } }));
vi.mock("@/models/settings", () => ({ Settings: { findOne: () => ({ lean: settingsLean }) } }));
vi.mock("@/models/user", () => ({
  User: { findOne: () => ({ lean: userLean }), updateOne: userUpdate },
}));

const { GET, PUT } = await import("./route");

const PROJECT = "69a52e3b399b27d3cbb2c5a5";
const params = Promise.resolve({ projectId: PROJECT });
const READER = "507f1f77bcf86cd799439011";

beforeEach(() => {
  vi.clearAllMocks();
  getAuthUser.mockResolvedValue({ _id: READER, role: "member" });
  check.mockImplementation(async () => true);
  projectLean.mockResolvedValue({ _id: PROJECT, repositoryUrl: "", worker: { enabled: false } });
  workerLean.mockResolvedValue([]);
  firstTask.mockResolvedValue(null);
  agentLean.mockResolvedValue(null);
  ownAgent.mockResolvedValue(null);
  gatedAgents.mockResolvedValue([]);
  taskExists.mockResolvedValue(null);
  grantCount.mockResolvedValue(1);
  sprintExists.mockResolvedValue(null);
  oauthExists.mockResolvedValue(null);
  userLean.mockResolvedValue({ dismissedSetupGuides: [] });
  settingsLean.mockResolvedValue(null);
  getOrganisation.mockResolvedValue({ entitlements: { plan: "free" } });
  modelKeyAvailability.mockResolvedValue({ available: false, needsPlan: false, unreadable: false, locked: false });
});

async function read(query = "") {
  const res = await GET(new Request(`http://x/${query}`), { params });
  return { status: res.status, body: await res.json() };
}

const doneOf = (body: { steps: { id: string; done: boolean }[] }) =>
  Object.fromEntries(body.steps.map((s) => [s.id, s.done]));

describe("GET setup guide", () => {
  it("answers nothing, and reads nothing, for somebody who may not change the board", async () => {
    check.mockImplementation(async (_db: unknown, _user: unknown, _project: string, need: string) => !isAdministration(need));

    const { status, body } = await read();

    expect(status).toBe(200);
    expect(body).toEqual({ show: false, steps: [] });
    expect(projectLean).not.toHaveBeenCalled();
    expect(grantCount).not.toHaveBeenCalled();
    expect(workerFind).not.toHaveBeenCalled();
    expect(settingsLean).not.toHaveBeenCalled();
  });

  it("derives each step from what exists and asks only about the reader's own machines and connections", async () => {
    taskExists.mockResolvedValue({ _id: "t" });
    grantCount.mockResolvedValue(2);
    sprintExists.mockResolvedValue({ _id: "s" });
    oauthExists.mockResolvedValue({ _id: "o" });
    projectLean.mockResolvedValue({
      _id: PROJECT,
      repositoryUrl: "",
      worker: { enabled: false },
      webhooks: [{ url: "https://x" }],
      notificationChannels: [],
      pm: { enabled: true },
    });

    const { body } = await read();

    expect(body.show).toBe(true);
    expect(doneOf(body)).toMatchObject({
      tasks: true,
      team: true,
      sprint: true,
      mcp: true,
      webhook: true,
      channel: false,
      repository: false,
      runs: false,
      machine: false,
    });
    expect(workerFind.mock.calls[0][0]).toEqual({ owner: READER, organisation: DEFAULT_ORGANISATION_ID });
    const asked = oauthExists.mock.calls[0][0];
    expect(asked).toMatchObject({ user: READER, organisation: DEFAULT_ORGANISATION_ID });
    expect(asked.refreshExpiresAt.$gt).toBeInstanceOf(Date);
  });

  it("is not done for a reader with no live connection, though they may hold an API token", async () => {
    oauthExists.mockResolvedValue(null);

    expect(doneOf((await read()).body).mcp).toBe(false);
  });

  it("leaves the organisation's steps out for somebody who is not an instance admin", async () => {
    const { body } = await read();

    expect(body.steps.map((s: { id: string }) => s.id)).not.toEqual(expect.arrayContaining(["sso"]));
    expect(settingsLean).not.toHaveBeenCalled();
    expect(getOrganisation).not.toHaveBeenCalled();
  });

  it("adds the AI key for an instance admin, and leaves sso and the plan out where nothing is hosted", async () => {
    getAuthUser.mockResolvedValue({ _id: READER, role: "admin" });
    settingsLean.mockResolvedValue({ sso: { issuer: "https://idp" } });
    modelKeyAvailability.mockResolvedValue({ available: true, needsPlan: false, unreadable: false, locked: false });
    projectLean.mockResolvedValue({ _id: PROJECT, repositoryUrl: "", worker: { enabled: false }, pm: { enabled: true } });

    const { body } = await read();

    expect(doneOf(body)).toMatchObject({ aiKey: true, pm: true });
    const ids = body.steps.map((s: { id: string }) => s.id);
    expect(ids).not.toContain("sso");
    expect(ids).not.toContain("plan");
  });

  describe("with SETUP_GUIDE=off", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("answers nothing to an instance admin who owns the board, and reads nothing", async () => {
      vi.stubEnv("SETUP_GUIDE", "off");
      getAuthUser.mockResolvedValue({ _id: READER, role: "admin" });

      const { status, body } = await read();

      expect(status).toBe(200);
      expect(body).toEqual({ show: false, steps: [] });
      expect(check).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), PROJECT, "admin");
      expect(userLean).not.toHaveBeenCalled();
      expect(projectLean).not.toHaveBeenCalled();
    });

    it("still records Hide guide, so turning it back on keeps what people hid", async () => {
      vi.stubEnv("SETUP_GUIDE", "off");

      const res = await PUT(new Request("http://x", { method: "PUT" }), { params });

      expect(res.status).toBe(200);
      expect(userUpdate).toHaveBeenCalledTimes(1);
    });
  });

  it("is hidden for a person who hid it, and reads nothing of the board for it", async () => {
    userLean.mockResolvedValue({ dismissedSetupGuides: [PROJECT] });

    const { body } = await read();

    expect(body).toEqual({ show: false, steps: [] });
    expect(projectLean).not.toHaveBeenCalled();
    expect(workerFind).not.toHaveBeenCalled();
    expect(grantCount).not.toHaveBeenCalled();
  });

  it("counts the AI key as set when the server or the plan supplies one, not only the organisation's own", async () => {
    getAuthUser.mockResolvedValue({ _id: READER, role: "admin" });
    modelKeyAvailability.mockResolvedValue({ available: true, needsPlan: false, unreadable: false, locked: false });

    expect(doneOf((await read()).body).aiKey).toBe(true);
  });

  it("counts an own key it cannot read as set, rather than asking for one again", async () => {
    getAuthUser.mockResolvedValue({ _id: READER, role: "admin" });
    modelKeyAvailability.mockResolvedValue({ available: false, needsPlan: false, unreadable: true, locked: false });

    expect(doneOf((await read()).body).aiKey).toBe(true);
  });

  it("does not look for a model key for somebody who is not an instance admin", async () => {
    await read();

    expect(modelKeyAvailability).not.toHaveBeenCalled();
  });

  // BP-1249: the same judgement as the "Set up with your coding agent" checklist
  describe("with a live machine whose checkout refuses the build gate", () => {
    const AGENT = "69a52e3b399b27d3cbb2c5a6";
    const OWN = "69a52e3b399b27d3cbb2c5a9";
    const mac = (over = {}) => ({
      _id: "69a52e3b399b27d3cbb2c5a8",
      enabled: true,
      lastSeenAt: new Date(),
      capabilities: ["gate-commands", "agent-claude", "agent-codex"],
      repos: [{ remote: "https://github.com/acme/orbit", path: "/Users/ada/orbit" }],
      gatesRefused: [{ project: PROJECT, reason: "no package-lock.json" }],
      ...over,
    });
    const machineStep = async (query = "") => (await read(query)).body.steps.find((s: { id: string }) => s.id === "machine");

    beforeEach(() => {
      projectLean.mockResolvedValue({ _id: PROJECT, repositoryUrl: "https://github.com/acme/orbit", worker: { enabled: true, agent: AGENT } });
      workerLean.mockResolvedValue([mac()]);
      agentLean.mockResolvedValue({ _id: AGENT, name: "Default" });
      gatedAgents.mockResolvedValue([{ _id: AGENT }]);
    });

    it("leaves the machine step open, and done once one machine can", async () => {
      expect(await machineStep()).toMatchObject({ done: false, fallsShort: true });
      workerLean.mockResolvedValue([mac(), mac({ gatesRefused: [] })]);
      const ready = await machineStep();
      expect(ready.done).toBe(true);
      expect(ready).not.toHaveProperty("fallsShort");
    });

    // The checklist's `since`: the first task counts only while that screen offers to run it
    it("judges the agent the first task names while the checklist offers Run on it, and the default's otherwise", async () => {
      const made = new Date(Date.now() - 60_000);
      taskExists.mockImplementation(async (filter: { createdAt?: { $lt: Date } }) =>
        !filter.createdAt || made < filter.createdAt.$lt ? { _id: "t" } : null
      );
      firstTask.mockResolvedValue({ _id: "t", taskNumber: 1, status: "planned", agent: OWN });
      ownAgent.mockResolvedValue({ _id: OWN, name: "No gates" });

      expect((await machineStep(`?since=${new Date(made.getTime() - 60_000).toISOString()}`)).done).toBe(true);
      expect((await machineStep()).done).toBe(false);
      expect((await machineStep("?since=nonsense")).done).toBe(false);
    });

    it("takes the first task of a board newer than that, whatever date it was imported with", async () => {
      projectLean.mockResolvedValue({
        _id: PROJECT,
        repositoryUrl: "https://github.com/acme/orbit",
        worker: { enabled: true, agent: AGENT },
        createdAt: new Date(),
      });
      taskExists.mockResolvedValue({ _id: "t" });
      firstTask.mockResolvedValue({ _id: "t", taskNumber: 1, status: "planned", agent: OWN });
      ownAgent.mockResolvedValue({ _id: OWN, name: "No gates" });
      expect((await machineStep(`?since=${new Date(Date.now() - 60_000).toISOString()}`)).done).toBe(true);
      expect(projectFindOne.mock.calls.some(([, fields]) => String(fields).split(" ").includes("createdAt"))).toBe(true);
    });

    it("is done with no agent to judge, as before", async () => {
      agentLean.mockResolvedValue(null);
      expect((await machineStep()).done).toBe(true);
    });
  });

  it("answers 404 for a board that is gone", async () => {
    projectLean.mockResolvedValue(null);

    expect((await read()).status).toBe(404);
  });
});

describe("PUT setup guide", () => {
  const hide = () => PUT(new Request("http://x", { method: "PUT" }), { params });

  it("records the board against the reader, bounded", async () => {
    const res = await hide();

    expect(res.status).toBe(200);
    expect(userUpdate).toHaveBeenCalledTimes(1);
    const [filter, update] = userUpdate.mock.calls[0];
    // The filter keeps two quick PUTs, as StrictMode makes, from pushing the board twice
    expect(filter).toEqual({ _id: READER, dismissedSetupGuides: { $ne: PROJECT }, organisation: DEFAULT_ORGANISATION_ID });
    expect(update).toEqual({ $push: { dismissedSetupGuides: { $each: [PROJECT], $slice: -200 } } });
  });

  it("refuses, and records nothing, for somebody who is shown no guide", async () => {
    check.mockImplementation(async (_db: unknown, _user: unknown, _project: string, need: string) => !isAdministration(need));

    const res = await hide();

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Forbidden" });
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it("does not record it twice", async () => {
    userLean.mockResolvedValue({ dismissedSetupGuides: [PROJECT] });

    expect((await hide()).status).toBe(200);
    expect(userUpdate).not.toHaveBeenCalled();
  });
});
