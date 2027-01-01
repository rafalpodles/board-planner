import { describe, it, expect, vi, beforeEach } from "vitest";

const getAuthUser = vi.fn();
const originFor = vi.fn();
const projectFindOne = vi.fn();
const projectLean = vi.fn();
const oauthExists = vi.fn();
const agentLean = vi.fn();
const ownAgent = vi.fn();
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
vi.mock("@/lib/machine-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/machine-limit")>()),
  claimingMachineIds: async () => null,
}));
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
const agentFind = vi.fn();
const blockFind = vi.fn();
vi.mock("@/models/agent", () => ({
  Agent: {
    findOne: (filter: { $or?: unknown }) => ({ lean: () => (filter.$or ? ownAgent(filter) : agentLean()) }),
    find: (...a: unknown[]) => ({ lean: async () => agentFind(...a) }),
  },
}));
vi.mock("@/models/agentBlock", () => ({ AgentBlock: { find: (...a: unknown[]) => ({ lean: async () => blockFind(...a) }) } }));
vi.mock("@/models/task", () => ({ Task: { findOne: () => ({ sort: () => ({ lean: taskLean }) }), exists: taskExists } }));
const workerFind = vi.fn();
vi.mock("@/models/worker", () => ({
  Worker: { find: (...a: unknown[]) => (workerFind(...a), { sort: () => ({ lean: workerLean }) }) },
}));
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
  ownAgent.mockImplementation(async (filter: { _id: unknown }) => ({ _id: filter._id, name: "Named on the task" }));
  agentFind.mockReturnValue([]);
  blockFind.mockReturnValue([]);
  taskLean.mockResolvedValue(null);
  workerLean.mockResolvedValue([]);
  agentRunExists.mockResolvedValue(null);
  taskExists.mockResolvedValue(null);
  projectById.mockResolvedValue(null);
  resolveProjectId.mockImplementation(async (_db: unknown, id: string) => (id === PROJECT || id === "PAY" ? PROJECT : null));
  check.mockImplementation(async (_db: unknown, _user: unknown, _project: unknown, need: string) => need === "project.read");
  permissionsIn.mockResolvedValue(OWNER);
});

const liveMac = (remote: string, over: Record<string, unknown> = {}) => ({
  _id: WORKER,
  name: "alex-mac",
  enabled: true,
  lastSeenAt: new Date(),
  capabilities: ["gate-commands", "multi-repository", "agent-claude", "agent-codex"],
  repos: [{ remote, path: "/Users/alex/repo" }],
  ...over,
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
    workerLean.mockResolvedValue([liveMac("https://github.com/acme/api")]);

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
    expect(machine.state).toBe("done");

    workerLean.mockResolvedValue([]);
    expect((await read()).body.run).toBeNull();
  });

  it("takes the first task of a board made since, even one imported with an older date", async () => {
    projectLean.mockResolvedValue({ _id: PROJECT, key: "PAY", name: "P", repositoryUrl: "https://github.com/a/b", worker: {}, createdAt: new Date() });
    taskExists.mockResolvedValue({ _id: TASK });
    taskLean.mockResolvedValue({ _id: TASK, taskNumber: 1, title: "t", status: "planned" });
    const { body } = await read("?since=2026-11-12T10:00:00.000Z");
    expect(body.steps.find((s: { key: string }) => s.key === "task").state).toBe("done");
    expect(projectFindOne.mock.calls[0][1].split(" ")).toContain("createdAt");
    expect(body.projectId).toBe(String(PROJECT));
  });

  it("offers no Run while the board names no default agent", async () => {
    projectLean.mockResolvedValue({ _id: PROJECT, key: "PAY", name: "P", repositoryUrl: "https://github.com/a/b", worker: { enabled: true } });
    workerLean.mockResolvedValue([liveMac("https://github.com/a/b")]);
    taskLean.mockResolvedValue({ _id: TASK, taskNumber: 1, title: "t", status: "planned" });
    const { body } = await read();
    expect(body.run).toBeNull();
    expect(body.needsAgent).toMatchObject({ taskNumber: 1 });
  });

  it("runs the first task with the agent it names, unless that one is somebody else's own", async () => {
    const chosen = "6a00000000000000000000aa";
    projectLean.mockResolvedValue({ _id: PROJECT, key: "PAY", name: "P", repositoryUrl: "https://github.com/a/b", worker: { enabled: true, agent: AGENT } });
    agentLean.mockResolvedValue({ _id: AGENT, name: "Default" });
    workerLean.mockResolvedValue([liveMac("https://github.com/a/b")]);
    taskLean.mockResolvedValue({ _id: TASK, taskNumber: 1, title: "t", status: "planned", agent: chosen });
    expect((await read()).body.run.agentId).toBe(chosen);

    ownAgent.mockResolvedValue(null);
    expect((await read()).body.run.agentId).toBe(AGENT);
    const [filter] = ownAgent.mock.calls[0];
    expect(filter.$or[0]).toEqual({ scope: { $ne: "user" } });
    expect(String(filter.$or[1].owner)).toBe(USER);
  });

  it("offers no Run for a first task that already moved past approval", async () => {
    projectLean.mockResolvedValue({ _id: PROJECT, key: "PAY", name: "P", repositoryUrl: "https://github.com/a/b", worker: { enabled: true, agent: AGENT } });
    workerLean.mockResolvedValue([liveMac("https://github.com/a/b")]);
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
    projectLean.mockResolvedValue({ _id: PROJECT, key: "PAY", name: "P", repositoryUrl: "https://github.com/a/b", worker: { enabled: true, agent: AGENT } });
    workerLean.mockResolvedValue([liveMac("https://github.com/a/b")]);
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
        workerLean.mockResolvedValue([liveMac(BOARD.repositoryUrl)]);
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

    // BP-1249: the row ticked for a machine that would be offered none of the board's work
    describe("whose connected machine cannot do the work of the agent Run uses", () => {
      const OWN = "6a00000000000000000000aa";
      const REFUSES = { gatesRefused: [{ project: PROJECT, reason: "no package-lock.json" }] };
      const CLAUDE_ONLY = { capabilities: ["gate-commands", "multi-repository", "agent-claude"] };
      const mac = (over = {}) => liveMac(BOARD.repositoryUrl, over);

      // Which agents have a build gate, and which run on Codex
      function agents({ gated = [] as string[], onCodex = [] as string[] }) {
        blockFind.mockImplementation((filter: { kind?: string; $or?: { provider?: unknown }[] }) =>
          filter.kind === "gate" ? [{ key: "gate" }] : filter.$or?.some((c) => c.provider === "codex") ? [{ key: "codex-step" }] : []
        );
        agentFind.mockImplementation((filter: unknown) =>
          (JSON.stringify(filter).includes('"codex-step"') ? onCodex : gated).map((_id) => ({ _id }))
        );
      }

      const screen = async () => {
        const { body } = await read("?project=PAY");
        return { machine: body.steps.find((s: { key: string }) => s.key === "machine"), run: body.run };
      };

      beforeEach(() => {
        projectById.mockResolvedValue(BOARD);
        oauthExists.mockResolvedValue({ _id: "t" });
        agentLean.mockResolvedValue({ _id: AGENT, name: "Default" });
        taskLean.mockResolvedValue({ _id: TASK, taskNumber: 1, title: "README section", status: "planned" });
        agents({ gated: [AGENT] });
      });

      it("reads what the judgement needs of each machine", async () => {
        await screen();
        expect(workerFind.mock.calls[0][1].split(" ")).toEqual(expect.arrayContaining(["_id", "name", "capabilities", "gatesRefused"]));
      });

      it("leaves the row open for a refusing checkout, points to the board's own commands, and offers no Run", async () => {
        workerLean.mockResolvedValue([mac(REFUSES)]);
        const { machine, run } = await screen();
        expect(machine).toEqual({
          key: "machine",
          state: "waiting",
          detail:
            "The agent \"Default\" has a build or test gate, and your machines take no task with one from this board: no package-lock.json. Fix that, or set this board's own commands in Project settings → Workers.",
          href: "/projects/PAY/settings?section=workers",
          linkText: "Project settings → Workers",
        });
        expect(run).toBeNull();

        workerLean.mockResolvedValue([mac()]);
        const ready = await screen();
        expect(ready.machine.state).toBe("done");
        expect(ready.run).not.toBeNull();
      });

      it("names who sets the commands to somebody who may not, and links nowhere they cannot go", async () => {
        permissionsIn.mockResolvedValue(MEMBER);
        workerLean.mockResolvedValue([mac(REFUSES)]);
        const { machine } = await screen();
        expect(machine.detail).toContain("ask the board's owner to set its own commands");
        expect(machine).not.toHaveProperty("href");
      });

      it("names the coding tool the machine lacks, and offers no Run", async () => {
        agents({ onCodex: [AGENT] });
        workerLean.mockResolvedValue([mac(CLAUDE_ONLY)]);
        const { machine, run } = await screen();
        expect(machine).toMatchObject({
          state: "waiting",
          detail:
            "The agent \"Default\" runs on Codex, and none of your machines can run it. Sign in on one of them (codex login) and restart its worker, or choose another agent.",
        });
        expect(run).toBeNull();
      });

      it("is content with one capable machine among several", async () => {
        workerLean.mockResolvedValue([mac(REFUSES), mac({ _id: "69a52e3b399b27d3cbb2c5b8" })]);
        const { machine, run } = await screen();
        expect(machine.state).toBe("done");
        expect(run).not.toBeNull();
      });

      it("judges the agent the first task names, not the board's default, in both directions", async () => {
        workerLean.mockResolvedValue([mac(REFUSES)]);
        const naming = { _id: TASK, taskNumber: 1, title: "t", status: "planned", agent: OWN };

        taskLean.mockResolvedValue(naming);
        const ready = await screen();
        expect(ready.machine.state).toBe("done");
        expect(ready.run.agentId).toBe(OWN);

        agents({ gated: [OWN] });
        const held = await screen();
        expect(held.machine.detail).toContain("The agent \"Named on the task\" has a build or test gate");
        expect(held.run).toBeNull();
      });

      // No Run there, so whatever the oldest task names is none of this person's business
      it("judges the board's default on a board that already had tasks, in both directions", async () => {
        taskExists.mockResolvedValue({ _id: TASK });
        taskLean.mockResolvedValue({ _id: TASK, taskNumber: 1, title: "t", status: "planned", agent: OWN });

        agents({ onCodex: [OWN] });
        workerLean.mockResolvedValue([mac(CLAUDE_ONLY)]);
        expect((await screen()).machine.state).toBe("done");

        agents({ gated: [AGENT] });
        workerLean.mockResolvedValue([mac(REFUSES)]);
        expect((await screen()).machine).toMatchObject({ state: "waiting", detail: expect.stringContaining('The agent "Default"') });
      });

      it("leaves the row open for a live worker too old for the board's own commands beside a newer one that is offline", async () => {
        projectById.mockResolvedValue({
          ...BOARD,
          worker: { ...BOARD.worker, policy: { testCommand: "pytest" }, policyOverrides: ["testCommand"] },
        });
        workerLean.mockResolvedValue([mac({ capabilities: ["agent-claude", "agent-codex"] }), mac({ lastSeenAt: new Date(0) })]);
        const { machine, run } = await screen();
        expect(machine).toMatchObject({ state: "waiting", detail: expect.stringContaining("its worker is too old") });
        expect(run).toBeNull();
      });

      it("keeps judging the task's agent while it runs, and the default's once it is done", async () => {
        workerLean.mockResolvedValue([mac(REFUSES)]);
        const task = { _id: TASK, taskNumber: 1, title: "t", status: "in_progress", agent: OWN, execution: { runId: "r" } };
        taskLean.mockResolvedValue(task);
        expect((await screen()).machine.state).toBe("done");
        taskLean.mockResolvedValue({ ...task, status: "done", execution: {} });
        expect((await screen()).machine.state).toBe("waiting");
      });

      it("keeps a worker too old to report refusals green", async () => {
        workerLean.mockResolvedValue([mac({ gatesRefused: undefined })]);
        expect((await screen()).machine.state).toBe("done");
      });

      it("behaves as before with no agent to judge, and asks nothing about agents", async () => {
        projectById.mockResolvedValue({ ...BOARD, worker: { enabled: true } });
        workerLean.mockResolvedValue([mac({ ...REFUSES, ...CLAUDE_ONLY })]);
        expect((await screen()).machine.state).toBe("done");
        expect(blockFind).not.toHaveBeenCalled();
        expect(agentFind).not.toHaveBeenCalled();
      });

      // The screen asks every three seconds
      it("asks the same few questions however many machines there are", async () => {
        // The worst mix: each tool is missing somewhere, and half the checkouts refuse
        blockFind.mockReturnValue([{ key: "any" }]);
        agentFind.mockReturnValue([{ _id: AGENT }]);
        const codexOnly = { ...REFUSES, capabilities: ["gate-commands", "multi-repository", "agent-codex"] };
        const counts = [];
        for (const pairs of [1, 20]) {
          blockFind.mockClear();
          agentFind.mockClear();
          workerLean.mockResolvedValue(Array.from({ length: pairs }, () => [mac(codexOnly), mac(CLAUDE_ONLY)]).flat());
          await screen();
          counts.push(blockFind.mock.calls.length + agentFind.mock.calls.length);
        }
        expect(counts).toEqual([10, 10]);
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
