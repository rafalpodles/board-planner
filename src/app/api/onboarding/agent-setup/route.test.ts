import { describe, it, expect, vi, beforeEach } from "vitest";

const getAuthUser = vi.fn();
const originFor = vi.fn();
const projectFindOne = vi.fn();
const projectLean = vi.fn();
const oauthExists = vi.fn();
const agentLean = vi.fn();
const agentExists = vi.fn();
const taskLean = vi.fn();
const workerLean = vi.fn();
const agentRunExists = vi.fn();
const taskExists = vi.fn();
const projectById = vi.fn();
const resolveProjectId = vi.fn();

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getAuthUser, RateLimitError: class RateLimitError extends Error {} }));
vi.mock("@/lib/organisation-host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/organisation-host")>()),
  originFor,
}));
vi.mock("@/lib/middleware", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/middleware")>()),
  resolveProjectId,
}));
vi.mock("@/lib/machine-limit", () => ({ claimingMachineIds: async () => null }));
const check = vi.fn();
const permissionsIn = vi.fn();
vi.mock("@/lib/grants", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/grants")>()), check, permissionsIn }));
const MEMBER = ["project.read", "run.manage"];
const OWNER = [...MEMBER, "integration.manage", "worker.manage"];
vi.mock("@/models/project", () => ({
  Project: {
    findOne: (...a: unknown[]) => (projectFindOne(...a), { sort: () => ({ lean: projectLean }), lean: projectById }),
  },
}));
vi.mock("@/models/oauthToken", () => ({ OAuthToken: { exists: oauthExists } }));
vi.mock("@/models/agent", () => ({ Agent: { findOne: () => ({ lean: agentLean }), exists: agentExists } }));
vi.mock("@/models/task", () => ({ Task: { findOne: () => ({ sort: () => ({ lean: taskLean }) }), exists: taskExists } }));
vi.mock("@/models/worker", () => ({ Worker: { find: () => ({ sort: () => ({ lean: workerLean }) }) } }));
vi.mock("@/models/agentRun", () => ({ AgentRun: { exists: agentRunExists } }));

const { GET } = await import("./route");

const USER = "507f1f77bcf86cd799439011";
const PROJECT = "69a52e3b399b27d3cbb2c5a5";
const AGENT = "69a52e3b399b27d3cbb2c5a6";
const TASK = "69a52e3b399b27d3cbb2c5a7";
const WORKER = "69a52e3b399b27d3cbb2c5a8";

beforeEach(() => {
  vi.clearAllMocks();
  getAuthUser.mockResolvedValue({ _id: USER, role: "admin", username: "alex" });
  originFor.mockResolvedValue("https://acme.board-planner.com");
  oauthExists.mockResolvedValue(null);
  projectLean.mockResolvedValue(null);
  agentLean.mockResolvedValue(null);
  agentExists.mockImplementation(async (filter: { _id: unknown }) => ({ _id: filter._id }));
  taskLean.mockResolvedValue(null);
  workerLean.mockResolvedValue([]);
  agentRunExists.mockResolvedValue(null);
  taskExists.mockResolvedValue(null);
  projectById.mockResolvedValue(null);
  resolveProjectId.mockImplementation(async (_db: unknown, id: string) => (id === PROJECT || id === "PAY" ? PROJECT : null));
  check.mockImplementation(async (_db: unknown, _user: unknown, _project: unknown, need: string) => need === "project.read");
  permissionsIn.mockResolvedValue(OWNER);
});

async function read(query = "") {
  const res = await GET(new Request(`http://x/api/onboarding/agent-setup${query}`), { params: Promise.resolve({}) });
  return { status: res.status, body: await res.json() };
}

describe("GET /api/onboarding/agent-setup", () => {
  it("builds the prompt for this organisation's own address", async () => {
    const { status, body } = await read();
    expect(status).toBe(200);
    expect(body.prompt).toContain("https://acme.board-planner.com/api/mcp");
    expect(body.run).toBeNull();
  });

  it("refuses to hand out a prompt with no address in it", async () => {
    originFor.mockResolvedValue(null);
    expect((await read()).status).toBe(500);
  });

  it("only counts a board this person created since the screen opened", async () => {
    const since = "2026-11-12T10:00:00.000Z";
    const { body } = await read(`?since=${since}`);
    expect(body.since).toBe(since);
    const filter = projectFindOne.mock.calls[0][0];
    expect(String(filter.createdBy)).toBe(USER);
    expect(filter.createdAt.$gte.toISOString()).toBe(since);
  });

  it("starts counting now when since is missing, malformed or in the future", async () => {
    for (const query of ["", "?since=nonsense", "?since=2999-01-01T00:00:00Z"]) {
      const before = Date.now();
      const { body } = await read(query);
      expect(new Date(body.since).getTime()).toBeGreaterThanOrEqual(before);
    }
  });

  it("offers Run with the board's default agent, its first task and its approved column", async () => {
    oauthExists.mockResolvedValue({ _id: "t" });
    projectLean.mockResolvedValue({
      _id: PROJECT,
      key: "PAY",
      name: "Payments API",
      repositoryUrl: "https://github.com/acme/api",
      worker: { enabled: true, agent: AGENT },
    });
    agentLean.mockResolvedValue({ _id: AGENT, name: "Default" });
    taskLean.mockResolvedValue({ _id: TASK, taskNumber: 1, title: "README section", status: "planned" });

    const { body } = await read();
    expect(body.run).toEqual({
      projectId: PROJECT,
      projectKey: "PAY",
      taskId: TASK,
      taskNumber: 1,
      agentId: AGENT,
      status: "todo",
    });
    const machine = body.steps.find((s: { key: string }) => s.key === "machine");
    expect(machine.state).toBe("waiting");
  });

  it("offers no Run while the board names no default agent", async () => {
    projectLean.mockResolvedValue({ _id: PROJECT, key: "PAY", name: "P", repositoryUrl: "https://github.com/a/b", worker: {} });
    taskLean.mockResolvedValue({ _id: TASK, taskNumber: 1, title: "t", status: "planned" });
    const { body } = await read();
    expect(body.run).toBeNull();
    expect(body.needsAgent).toMatchObject({ taskNumber: 1 });
  });

  it("runs the first task with the agent it names, unless that one is somebody else's own", async () => {
    const chosen = "6a00000000000000000000aa";
    projectLean.mockResolvedValue({ _id: PROJECT, key: "PAY", name: "P", repositoryUrl: "https://github.com/a/b", worker: { agent: AGENT } });
    agentLean.mockResolvedValue({ _id: AGENT, name: "Default" });
    taskLean.mockResolvedValue({ _id: TASK, taskNumber: 1, title: "t", status: "planned", agent: chosen });
    expect((await read()).body.run.agentId).toBe(chosen);

    agentExists.mockResolvedValue(null);
    expect((await read()).body.run.agentId).toBe(AGENT);
    const [filter] = agentExists.mock.calls[0];
    expect(filter.$or[0]).toEqual({ scope: { $ne: "user" } });
    expect(String(filter.$or[1].owner)).toBe(USER);
  });

  it("offers no Run for a first task that already moved past approval", async () => {
    projectLean.mockResolvedValue({ _id: PROJECT, key: "PAY", name: "P", repositoryUrl: "https://github.com/a/b", worker: { agent: AGENT } });
    agentLean.mockResolvedValue({ _id: AGENT, name: "Default" });
    taskLean.mockResolvedValue({ _id: TASK, taskNumber: 1, title: "t", status: "done" });
    expect((await read()).body.run).toBeNull();
  });

  it("does not show a board its creator can no longer reach", async () => {
    projectLean.mockResolvedValue({ _id: PROJECT, key: "PAY", name: "Secret", repositoryUrl: "https://github.com/a/b", worker: {} });
    check.mockResolvedValue(false);
    const { body } = await read("?since=2020-01-01T00:00:00Z");
    expect(JSON.stringify(body.steps)).not.toContain("Secret");
  });

  it("refuses a machine credential: this is a person's screen", async () => {
    getAuthUser.mockResolvedValue({ _id: USER, role: "admin", username: "alex", viaMachineCredential: true });
    expect((await read()).status).toBe(403);
  });

  it("offers no Run for a first task a machine is already running", async () => {
    projectLean.mockResolvedValue({ _id: PROJECT, key: "PAY", name: "P", repositoryUrl: "https://github.com/a/b", worker: { agent: AGENT } });
    agentLacksNothing();
    taskLean.mockResolvedValue({ _id: TASK, taskNumber: 1, title: "t", status: "todo", execution: { runId: "run-1" } });
    expect((await read()).body.run).toBeNull();
  });

  it("counts the agent as connected once its board exists, whatever credential it used", async () => {
    projectLean.mockResolvedValue({ _id: PROJECT, key: "PAY", name: "P", repositoryUrl: "https://github.com/a/b", worker: {} });
    const { body } = await read();
    expect(body.steps.find((s: { key: string }) => s.key === "agent").state).toBe("done");
  });

  it("does not take an MCP connection made before the screen opened for this agent's", async () => {
    await read("?since=2026-11-12T10:00:00.000Z");
    expect(oauthExists.mock.calls[0][0].createdAt.$gte.toISOString()).toBe("2026-11-12T10:00:00.000Z");
  });

  it("is offered to an instance admin, and to nobody else, while no machine of theirs has finished a run", async () => {
    expect((await read()).body.offered).toBe(true);
    getAuthUser.mockResolvedValue({ _id: USER, role: "member", username: "alex" });
    expect((await read()).body.offered).toBe(false);
  });

  it("stops being offered once a machine this person owns has finished a run", async () => {
    workerLean.mockResolvedValue([{ _id: WORKER, name: "alex-mac", enabled: true, lastSeenAt: new Date(), repos: [] }]);
    agentRunExists.mockResolvedValue({ _id: "r" });
    expect((await read()).body.offered).toBe(false);
    expect(agentRunExists.mock.calls[0][0].worker.$in.map(String)).toEqual([WORKER]);
  });

  it("leaves the install and the enrolment out of the prompt when this person already has a connected machine", async () => {
    workerLean.mockResolvedValue([{ _id: WORKER, name: "alex-mac", enabled: true, lastSeenAt: new Date(), createdAt: new Date("2026-01-01"), repos: [] }]);
    projectLean.mockResolvedValue({ _id: PROJECT, key: "PAY", name: "P", repositoryUrl: "https://github.com/a/b", worker: { agent: AGENT } });
    agentLacksNothing();
    const { body } = await read();
    expect(body.machineConnected).toBe(true);
    expect(body.prompt).not.toContain("brew install");
    expect(body.prompt).not.toContain("--connect");
    expect(body.prompt).toMatch(/already connected/);
    const machine = body.steps.find((s: { key: string }) => s.key === "machine");
    expect(machine).toMatchObject({ state: "waiting", href: `/settings/workers/${WORKER}/projects` });
  });

  it("still installs and enrols when the only machine this person owns has stopped reporting", async () => {
    workerLean.mockResolvedValue([{ _id: WORKER, name: "old-mac", enabled: true, lastSeenAt: new Date("2020-01-01"), repos: [] }]);
    expect((await read()).body.prompt).toContain("--connect");
  });

  describe("for a board that already exists", () => {
    const BOARD = { _id: PROJECT, key: "PAY", name: "Payments", repositoryUrl: "https://github.com/acme/pay", worker: { enabled: true, agent: AGENT } };

    it("answers 404 for a board this person cannot read, without saying whether it exists", async () => {
      projectById.mockResolvedValue(BOARD);
      permissionsIn.mockResolvedValue([]);
      const unreadable = await read(`?project=${PROJECT}`);
      const missing = await read("?project=NOPE");
      expect(unreadable.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(unreadable.body).toEqual(missing.body);
    });

    it("asks for the skill, MCP and this Mac, and creates no board", async () => {
      projectById.mockResolvedValue(BOARD);
      const { body } = await read("?project=PAY");
      expect(body.variant).toBe("board");
      expect(body.projectKey).toBe("PAY");
      expect(body.prompt).toContain("the board PAY");
      expect(body.prompt).not.toContain("create_project");
      expect(body.prompt).not.toContain("list_agent_blocks");
      expect(body.steps.map((s: { key: string }) => s.key)).toEqual(["agent", "machine", "task"]);
    });

    it("asks for no first task on a board that already had one", async () => {
      projectById.mockResolvedValue(BOARD);
      taskExists.mockResolvedValue({ _id: TASK });
      const { body } = await read("?project=PAY");
      expect(body.steps.map((s: { key: string }) => s.key)).toEqual(["agent", "machine"]);
      expect(body.needsAgent).toBeNull();
      expect(body.prompt).not.toContain("create_task");
      expect(body.run).toBeNull();
    });

    it("counts an MCP connection this person already had, if it reaches this board", async () => {
      projectById.mockResolvedValue(BOARD);
      oauthExists.mockResolvedValue({ _id: "t" });
      const { body } = await read("?project=PAY&since=2026-11-12T10:00:00.000Z");
      const filter = oauthExists.mock.calls[0][0];
      expect(filter.createdAt).toBeUndefined();
      expect(filter.$or).toEqual([{ allowedProjects: { $exists: false } }, { allowedProjects: { $size: 0 } }, { allowedProjects: PROJECT }]);
      expect(body.steps[0]).toMatchObject({ key: "agent", state: "done" });
    });

    it("is offered only to someone who may accept agent runs on it", async () => {
      projectById.mockResolvedValue(BOARD);
      permissionsIn.mockResolvedValue(MEMBER);
      expect((await read("?project=PAY")).body.offered).toBe(true);
      permissionsIn.mockResolvedValue(["project.read"]);
      expect((await read("?project=PAY")).body.offered).toBe(false);
    });

    it("asks the agent to name the repository of a board that has none, and offers it only to who may", async () => {
      projectById.mockResolvedValue({ ...BOARD, repositoryUrl: "", worker: { ...BOARD.worker, enabled: false } });
      const { body } = await read("?project=PAY");
      expect(body.prompt).toMatch(/PAY names no repository yet: update_project on PAY with repositoryUrl/);
      expect(body.offered).toBe(true);
      projectById.mockResolvedValue({ ...BOARD, repositoryUrl: "" });
      permissionsIn.mockResolvedValue(MEMBER);
      const member = (await read("?project=PAY")).body;
      expect(member.offered).toBe(false);
      expect(member.prompt).not.toContain("names no repository");
    });

    // A connection may not set the repository while workers are on (BP-1186), so the person saves it
    it("asks the person to save the repository of a board whose workers are on", async () => {
      projectById.mockResolvedValue({ ...BOARD, repositoryUrl: "" });
      const { body } = await read("?project=PAY");
      expect(body.prompt).toMatch(/PAY names no repository yet, and its workers are on.*Project settings → Integrations/);
      expect(body.prompt).not.toMatch(/update_project on PAY with repositoryUrl/);
    });

    it("is not offered where runs are off and this person cannot turn them on", async () => {
      projectById.mockResolvedValue({ ...BOARD, worker: { enabled: false, agent: AGENT } });
      expect((await read("?project=PAY")).body.offered).toBe(true);
      permissionsIn.mockResolvedValue(MEMBER);
      expect((await read("?project=PAY")).body.offered).toBe(false);
      permissionsIn.mockResolvedValue(OWNER);
      projectById.mockResolvedValue({ ...BOARD, worker: { enabled: true, lockedByInstance: true, agent: AGENT } });
      expect((await read("?project=PAY")).body.offered).toBe(false);
    });

    // BP-1191: with no Run and no reason, the screen said the waiting task was no longer waiting
    describe("whose first task waits with no default agent on the board", () => {
      const WAITING = { _id: TASK, taskNumber: 1, title: "README section", status: "planned" };
      beforeEach(() => {
        projectById.mockResolvedValue({ ...BOARD, worker: { enabled: true } });
        taskLean.mockResolvedValue(WAITING);
      });

      it("names the missing agent, and whether this person may set the default", async () => {
        const { body } = await read("?project=PAY");
        expect(body.run).toBeNull();
        expect(body.needsAgent).toEqual({ taskNumber: 1, maySetDefault: true });
        permissionsIn.mockResolvedValue(MEMBER);
        expect((await read("?project=PAY")).body.needsAgent).toEqual({ taskNumber: 1, maySetDefault: false });
      });

      it("offers Run on the agent the task itself names", async () => {
        taskLean.mockResolvedValue({ ...WAITING, agent: AGENT });
        const { body } = await read("?project=PAY");
        expect(body.run).toMatchObject({ taskId: TASK, agentId: AGENT, status: "todo" });
        expect(body.needsAgent).toBeNull();
      });

      it("names nothing missing once the task has moved on, or while a machine runs it", async () => {
        taskLean.mockResolvedValue({ ...WAITING, status: "done" });
        expect((await read("?project=PAY")).body.needsAgent).toBeNull();
        taskLean.mockResolvedValue({ ...WAITING, status: "todo", execution: { runId: "run-1" } });
        expect((await read("?project=PAY")).body.needsAgent).toBeNull();
      });

      it("names nothing missing on a board with a default agent", async () => {
        projectById.mockResolvedValue(BOARD);
        agentLacksNothing();
        const { body } = await read("?project=PAY");
        expect(body.run).not.toBeNull();
        expect(body.needsAgent).toBeNull();
      });
    });

    it("does not count a switched-off machine as connected", async () => {
      projectById.mockResolvedValue(BOARD);
      workerLean.mockResolvedValue([{ _id: WORKER, name: "alex-mac", enabled: false, lastSeenAt: new Date(), createdAt: new Date("2026-01-01"), repos: [] }]);
      expect((await read("?project=PAY")).body.prompt).toContain("--connect");
    });
  });
});

function agentLacksNothing() {
  agentLean.mockResolvedValue({ _id: AGENT, name: "Default" });
}
