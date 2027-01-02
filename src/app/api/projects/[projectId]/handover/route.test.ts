import { PERMISSIONS, isAdministration } from "@/lib/permissions";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { DEFAULT_ORGANISATION_ID } from "@/lib/organisation-field";

const getAuthUser = vi.fn();
const check = vi.fn();
const projectLean = vi.fn();
const workerFind = vi.fn();
const workerLean = vi.fn();

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  getAuthUser,
  RateLimitError: class RateLimitError extends Error {},
}));
vi.mock("@/lib/grants", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/grants")>();
  return {
    ...actual,
    check,
    accessibleProjectIds: vi.fn(),
    permissionsIn: async (...args: unknown[]) => {
      const held = await Promise.all(PERMISSIONS.map((permission) => check(...args.slice(0, 3), permission)));
      return PERMISSIONS.filter((_, i) => held[i]);
    },
  };
});
// Honours the projection it is given, so a field the route forgets to select is absent here too
function projected(doc: Record<string, unknown> | null, projection: string) {
  if (!doc) return null;
  const keep = new Set(["_id", ...projection.split(/\s+/).filter(Boolean)]);
  return Object.fromEntries(Object.entries(doc).filter(([k]) => keep.has(k)));
}
vi.mock("@/models/project", () => ({
  Project: {
    findOne: (_filter: { _id: string }, projection: string) => ({
      lean: async () => projected(await projectLean(), projection),
    }),
  },
}));
const grantFind = vi.fn();
const userFind = vi.fn();
vi.mock("@/models/grant", () => ({
  Grant: { find: (...a: unknown[]) => (grantFind(...a), { select: () => ({ lean: async () => [{ subject: OWNER }] }) }) },
}));
vi.mock("@/models/user", () => ({
  User: {
    find: (...a: unknown[]) => (
      userFind(...a),
      { sort: () => ({ lean: async () => [{ _id: OWNER, username: "ada", fullName: "Ada Lovelace" }] }) }
    ),
  },
}));
vi.mock("@/models/worker", () => ({
  Worker: { find: (...a: unknown[]) => (workerFind(...a), { lean: workerLean }) },
}));
vi.mock("@/models/task", () => ({ Task: {} }));
const blockFind = vi.fn();
const blockLean = vi.fn();
const agentFind = vi.fn();
const agentLean = vi.fn();
vi.mock("@/models/agentBlock", () => ({
  AgentBlock: { find: (...a: unknown[]) => (blockFind(...a), { lean: () => blockLean(...a) }) },
}));
vi.mock("@/models/agent", () => ({
  Agent: { find: (...a: unknown[]) => (agentFind(...a), { lean: agentLean }) },
}));

const { GET } = await import("./route");

const PROJECT = "69a52e3b399b27d3cbb2c5a5";
const params = Promise.resolve({ projectId: PROJECT });
const READER = "507f1f77bcf86cd799439011";
const OWNER = "507f1f77bcf86cd799439012";

beforeEach(() => {
  vi.clearAllMocks();
  getAuthUser.mockResolvedValue({ _id: READER, role: "member" });
  check.mockImplementation(async (_db: unknown, _user: unknown, _project: string, need: string) => !isAdministration(need));
  projectLean.mockResolvedValue({ _id: PROJECT, repositoryUrl: "https://github.com/acme/orbit" });
  workerLean.mockResolvedValue([]);
  blockLean.mockResolvedValue([]);
  agentLean.mockResolvedValue([]);
});

async function read() {
  const res = await GET(new Request("http://x"), { params });
  return { status: res.status, body: await res.json() };
}

/**
 * BP-727. What a member's task screen may learn about the board and about machines. The privacy
 * boundary is the worker query: it is the reader's own machines, never the assignee's.
 */
describe("GET handover readiness", () => {
  it("asks only about the reader's own machines", async () => {
    await read();

    expect(workerFind.mock.calls[0][0]).toEqual({ owner: READER, organisation: DEFAULT_ORGANISATION_ID });
  });

  // BP-763: who holds a role on the board is not a member's business, so nobody is named at all
  it("names none of the board's owners, and does not look them up", async () => {
    const { status, body } = await read();

    expect(status).toBe(200);
    expect(body).not.toHaveProperty("owners");
    expect(JSON.stringify(body)).not.toMatch(/Ada|ada|Lovelace/);
    expect(grantFind).not.toHaveBeenCalled();
    expect(userFind).not.toHaveBeenCalled();
  });

  it("answers the board's own readiness, fresh, so a focus re-read sees a change made elsewhere", async () => {
    projectLean.mockResolvedValue({
      _id: PROJECT,
      repositoryUrl: "https://github.com/acme/orbit",
      worker: { enabled: true, lockedByInstance: true, policy: { secret: "x" } },
      columns: [
        { id: "todo", label: "To do", color: "#000", role: "approved", order: 0 },
        { id: "done", label: "Done", color: "#000", role: "done", order: 1 },
      ],
    });

    const { body } = await read();

    expect(body).toMatchObject({
      repositoryUrl: "https://github.com/acme/orbit",
      workerEnabled: true,
      lockedByInstance: true,
      columns: [{ role: "approved" }, { role: "done" }],
    });
    expect(JSON.stringify(body)).not.toContain("secret");
  });

  it("answers runs switched off and no lock for a board with neither", async () => {
    projectLean.mockResolvedValue({ _id: PROJECT, worker: { enabled: false } });

    expect((await read()).body).toMatchObject({ workerEnabled: false, lockedByInstance: false });
  });

  it.each([
    [true, true],
    [false, false],
  ])("names what the reader may change on the board (admin need: %s)", async (admin, expected) => {
    check.mockImplementation(async (_db: unknown, _u: unknown, _p: string, need: string) => !isAdministration(need) || admin);

    expect((await read()).body.permissions.includes("worker.manage")).toBe(expected);
  });

  it("answers a coarse machine state and nothing about the machine itself", async () => {
    workerLean.mockResolvedValue([
      {
        enabled: true,
        lastSeenAt: new Date(),
        repos: [{ remote: "git@github.com:acme/orbit.git", path: "/Users/ada/orbit" }],
      },
    ]);

    const { body } = await read();

    expect(body.machine).toBe("live");
    expect(JSON.stringify(body)).not.toContain("/Users/ada");
  });

  // A board migrated from before repositoryUrl names its repository only in githubRepo
  it("matches a legacy board that names its repository only in githubRepo", async () => {
    projectLean.mockResolvedValue({
      _id: PROJECT,
      name: "not selected",
      githubRepo: "acme/orbit",
    });
    workerLean.mockResolvedValue([
      {
        enabled: true,
        lastSeenAt: new Date(),
        repos: [{ remote: "git@github.com:acme/orbit.git", path: "/Users/ada/orbit" }],
      },
    ]);

    expect((await read()).body.machine).toBe("live");
  });

  // The control for the projection: the same board with the field left out of the select
  it("reads nothing the projection does not select", async () => {
    projectLean.mockResolvedValue({ _id: PROJECT, gitlabHost: "acme/orbit" });
    workerLean.mockResolvedValue([
      {
        enabled: true,
        lastSeenAt: new Date(),
        repos: [{ remote: "git@github.com:acme/orbit.git", path: "/Users/ada/orbit" }],
      },
    ]);

    expect((await read()).body.machine).toBe("none");
  });

  it("answers failing for a failed sandbox check, and nothing of its detail", async () => {
    workerLean.mockResolvedValue([
      {
        enabled: true,
        lastSeenAt: new Date(),
        repos: [{ remote: "git@github.com:acme/orbit.git", path: "/Users/ada/orbit" }],
        preflight: { ok: false, checks: [{ name: "sandbox", ok: false, detail: "/private/path" }] },
      },
    ]);

    const { body } = await read();

    expect(body.machine).toBe("failing");
    expect(JSON.stringify(body)).not.toContain("/private/path");
  });

  // BP-777. The reader's own machine, so the reason is theirs to read — and only this board's.
  it("answers unbound, with this board's reason, for a machine that refuses its checkout", async () => {
    workerLean.mockResolvedValue([
      {
        enabled: true,
        lastSeenAt: new Date(),
        repos: [{ remote: "git@github.com:acme/orbit.git", path: "/private/tmp/orbit" }],
        bindingError: `6ab2986860cb176ff84c4fc4: elsewhere; ${PROJECT}: /private/tmp/orbit is under the sensitive directory /private/tmp`,
      },
    ]);

    const { body } = await read();

    expect(body.machine).toBe("unbound");
    expect(body.bindingError).toBe("/private/tmp/orbit is under the sensitive directory /private/tmp");
  });

  it("answers no binding error for a machine that is live here", async () => {
    workerLean.mockResolvedValue([
      {
        enabled: true,
        lastSeenAt: new Date(),
        repos: [{ remote: "git@github.com:acme/orbit.git", path: "/Users/ada/orbit" }],
        bindingError: "6ab2986860cb176ff84c4fc4: /x is not approved on this machine",
      },
    ]);

    expect((await read()).body).toMatchObject({ machine: "live", bindingError: "" });
  });

  it("selects what pause, preflight and the plan's machine limit are read from", async () => {
    await read();

    expect(workerFind.mock.calls[0][1].split(" ").sort()).toEqual(
      [
        "enabled",
        "owner",
        "lastSeenAt",
        "repos",
        "capabilities",
        "preflight",
        "command",
        "commandIssuedAt",
        "commandAckedAt",
        "bindingError",
        "gatesRefused",
        "halt",
      ].sort()
    );
  });

  // BP-762. A pause made at the machine reached the board only as "waiting for your machine"
  it("answers paused, by the machine, for a machine that says it was paused there", async () => {
    workerLean.mockResolvedValue([
      {
        enabled: true,
        lastSeenAt: new Date(),
        repos: [{ remote: "git@github.com:acme/orbit.git", path: "/Users/ada/orbit" }],
        command: "",
        halt: { paused: true, by: "machine", command: "pause", reportedAt: new Date() },
      },
    ]);

    expect((await read()).body).toMatchObject({ machine: "paused", haltedBy: "machine" });
  });

  it("answers disabled, with nobody named as halting it, for a machine switched off", async () => {
    workerLean.mockResolvedValue([
      {
        enabled: false,
        lastSeenAt: new Date(Date.now() - 60 * 60 * 1000),
        repos: [{ remote: "git@github.com:acme/orbit.git", path: "/Users/ada/orbit" }],
      },
    ]);

    expect((await read()).body).toMatchObject({ machine: "disabled", haltedBy: null });
  });

  it("answers none when the reader has no machine", async () => {
    expect((await read()).body.machine).toBe("none");
  });

  it("refuses a reader who cannot reach the board, and reads nothing", async () => {
    check.mockResolvedValue(false);

    expect((await read()).status).toBe(403);
    expect(workerFind).not.toHaveBeenCalled();
  });

  it("answers 404 for a board that is gone", async () => {
    projectLean.mockResolvedValue(null);

    expect((await read()).status).toBe(404);
  });
});

// BP-1070. For a board that lists several repositories the reader is told what their own machine
// lacks. Only the reader's machines are judged, and no path or machine name leaves the route.
describe("GET handover readiness on a board that lists several repositories", () => {
  const repositories = [
    { _id: "507f1f77bcf86cd799439021", url: "https://github.com/acme/app", name: "app" },
    { _id: "507f1f77bcf86cd799439022", url: "https://github.com/acme/site", name: "" },
  ];
  const machine = (repos: string[], capabilities: string[] = ["multi-repository"]) => ({
    enabled: true,
    lastSeenAt: new Date(),
    capabilities,
    repos: repos.map((remote) => ({ remote, path: `/Users/ada/${remote.split("/").pop()}` })),
  });

  beforeEach(() => {
    projectLean.mockResolvedValue({ _id: PROJECT, repositoryUrl: repositories[0].url, repositories });
  });

  it("names the repositories the machine has no checkout of, by name and else by address", async () => {
    workerLean.mockResolvedValue([machine(["git@github.com:acme/app.git"])]);

    const { body } = await read();

    expect(body.machineMissing).toEqual(["https://github.com/acme/site"]);
    expect(body).not.toHaveProperty("machineNeedsUpdate");
    expect(JSON.stringify(body)).not.toContain("/Users/ada");
  });

  it("says the worker is too old when the machine has every checkout but cannot run several", async () => {
    workerLean.mockResolvedValue([machine(["git@github.com:acme/app.git", "git@github.com:acme/site.git"], [])]);

    const { body } = await read();

    expect(body.machineNeedsUpdate).toBe(true);
    expect(body).not.toHaveProperty("machineMissing");
  });

  it("says nothing of it for a machine that has all and can run them", async () => {
    workerLean.mockResolvedValue([machine(["git@github.com:acme/app.git", "git@github.com:acme/site.git"])]);

    const { body } = await read();

    expect(body).not.toHaveProperty("machineMissing");
    expect(body).not.toHaveProperty("machineNeedsUpdate");
  });

  it("judges the machine that lacks least", async () => {
    workerLean.mockResolvedValue([machine([]), machine(["git@github.com:acme/app.git"])]);

    expect((await read()).body.machineMissing).toEqual(["https://github.com/acme/site"]);
  });

  // The claim would refuse the laptop, so the screen must not call the board ready because of it
  it("does not let an online machine with one checkout hide the machine that holds both", async () => {
    const both = ["git@github.com:acme/app.git", "git@github.com:acme/site.git"];
    workerLean.mockResolvedValue([
      machine(["git@github.com:acme/app.git"]),
      { ...machine(both), lastSeenAt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    ]);

    const { body } = await read();

    expect(body.machine).toBe("stale");
    expect(body).not.toHaveProperty("machineMissing");
    expect(body).not.toHaveProperty("machineNeedsUpdate");
  });

  it("names a switched-off machine that holds both as switched off, not as lacking a repository", async () => {
    workerLean.mockResolvedValue([
      machine([]),
      { ...machine(["git@github.com:acme/app.git", "git@github.com:acme/site.git"]), enabled: false },
    ]);

    const { body } = await read();

    expect(body.machine).toBe("disabled");
    expect(body).not.toHaveProperty("machineMissing");
  });

  it("says the worker is too old while the machine that holds both is the one that is online", async () => {
    workerLean.mockResolvedValue([
      machine(["git@github.com:acme/app.git"]),
      machine(["git@github.com:acme/app.git", "git@github.com:acme/site.git"], []),
    ]);

    const { body } = await read();

    expect(body.machine).toBe("live");
    expect(body.machineNeedsUpdate).toBe(true);
    expect(body).not.toHaveProperty("machineMissing");
  });

  it("is silent for a board that lists one repository", async () => {
    projectLean.mockResolvedValue({ _id: PROJECT, repositoryUrl: repositories[0].url, repositories: [repositories[0]] });
    workerLean.mockResolvedValue([machine([])]);

    const { body } = await read();

    expect(body).not.toHaveProperty("machineMissing");
    expect(body).not.toHaveProperty("machineNeedsUpdate");
  });
});

// BP-1094. A task whose agent runs on a coding CLI none of the reader's machines can run is never
// claimed, and the screen can only say so if this names the agents out of reach.
describe("GET handover readiness for agents the reader's machines cannot run", () => {
  const live = (capabilities: string[], seen = new Date()) => ({
    _id: "507f1f77bcf86cd799439031",
    enabled: true,
    lastSeenAt: seen,
    capabilities,
    repos: [{ remote: "git@github.com:acme/orbit.git", path: "/Users/ada/orbit" }],
  });
  const ON_CODEX = "507f1f77bcf86cd799439041";

  beforeEach(() => {
    blockLean.mockImplementation(async (filter: { $or?: { provider?: unknown }[] }) =>
      filter.$or?.[0].provider === "codex" ? [{ key: "review-on-codex" }] : []
    );
    agentLean.mockResolvedValue([{ _id: ON_CODEX }]);
  });

  it("names an agent that runs on Codex when the reader's machine runs only Claude Code", async () => {
    workerLean.mockResolvedValue([live(["gate-commands", "agent-claude"])]);

    const { body } = await read();

    expect(body.machine).toBe("live");
    expect(body.agentsOutOfReach).toEqual([{ agent: ON_CODEX, lacks: ["codex"] }]);
    expect(JSON.stringify(agentFind.mock.calls[0][0])).toContain(`{"scope":"user","owner":"${READER}"}`);
    expect(JSON.stringify(agentFind.mock.calls[0][0])).toContain(`{"scope":"project","project":"${PROJECT}"}`);
  });

  it("says nothing when the machine can run Codex too, and does not look", async () => {
    workerLean.mockResolvedValue([live(["gate-commands", "plan-step", "agent-claude", "agent-codex"])]);

    const { body } = await read();

    expect(body).not.toHaveProperty("agentsOutOfReach");
    expect(blockFind).not.toHaveBeenCalled();
  });

  it("judges only machines that would take work now: a stale one has its own reason", async () => {
    workerLean.mockResolvedValue([live(["agent-claude"], new Date(Date.now() - 24 * 3600_000))]);

    const { body } = await read();

    expect(body.machine).toBe("stale");
    expect(body).not.toHaveProperty("agentsOutOfReach");
    expect(blockFind).not.toHaveBeenCalled();
  });

  it("says nothing when the reader has no machine at all", async () => {
    const { body } = await read();

    expect(body.machine).toBe("none");
    expect(body).not.toHaveProperty("agentsOutOfReach");
  });
});

// BP-1165. A live machine whose checkout of this board cannot run the build and test gates takes the
// board's other tasks, so the screen has to say which agents it steps over and why.
describe("GET handover readiness for agents whose gates the reader's checkouts refuse", () => {
  const BUILDS = "507f1f77bcf86cd799439051";
  const live = (gatesRefused: { project: string; reason: string }[], seen = new Date()) => ({
    _id: "507f1f77bcf86cd799439031",
    enabled: true,
    lastSeenAt: seen,
    capabilities: ["gate-commands", "agent-claude"],
    repos: [{ remote: "git@github.com:acme/orbit.git", path: "/Users/ada/orbit" }],
    gatesRefused,
  });

  beforeEach(() => {
    blockLean.mockImplementation(async (filter: { kind?: unknown }) => (filter.kind === "gate" ? [{ key: "gate-build" }] : []));
    agentLean.mockResolvedValue([{ _id: BUILDS }]);
  });

  it("names the agents with a build gate and the machine's reason", async () => {
    workerLean.mockResolvedValue([live([{ project: PROJECT, reason: "no package-lock.json" }])]);

    const { body } = await read();

    expect(body.machine).toBe("live");
    expect(body.gatesOutOfReach).toEqual({ agents: [BUILDS], reason: "no package-lock.json" });
  });

  it("says nothing when the machine's checkout of this board runs them", async () => {
    workerLean.mockResolvedValue([live([{ project: "69a52e3b399b27d3cbb2c5a6", reason: "no package-lock.json" }])]);

    const { body } = await read();

    expect(body).not.toHaveProperty("gatesOutOfReach");
  });

  // BP-1192
  it("names an agent one machine refuses for its gate and the other for its CLI", async () => {
    blockLean.mockImplementation(async (filter: { kind?: unknown; $or?: { provider?: unknown }[] }) =>
      filter.kind === "gate" ? [{ key: "gate-build" }] : filter.$or?.[0].provider === "codex" ? [{ key: "on-codex" }] : []
    );
    const refusing = { ...live([{ project: PROJECT, reason: "no package-lock.json" }]), capabilities: ["agent-claude", "agent-codex"] };
    const claudeOnly = { ...live([]), _id: "507f1f77bcf86cd799439032" };
    workerLean.mockResolvedValue([refusing, claudeOnly]);

    const { body } = await read();

    expect(body.splitOutOfReach).toEqual([{ agent: BUILDS, lacks: ["codex"], reason: "no package-lock.json" }]);
    expect(body).not.toHaveProperty("gatesOutOfReach");
    expect(body).not.toHaveProperty("agentsOutOfReach");

    workerLean.mockResolvedValue([refusing, { ...claudeOnly, capabilities: refusing.capabilities }]);
    expect((await read()).body).not.toHaveProperty("splitOutOfReach");
  });

  it("judges only machines that would take work now", async () => {
    workerLean.mockResolvedValue([live([{ project: PROJECT, reason: "no package-lock.json" }], new Date(Date.now() - 24 * 3600_000))]);

    const { body } = await read();

    expect(body.machine).toBe("stale");
    expect(body).not.toHaveProperty("gatesOutOfReach");
  });
});

// BP-1276. A worker that does not know the Plan step is never offered an agent with one
describe("GET handover readiness for agents with a Plan step", () => {
  const PLANS = "507f1f77bcf86cd799439071";
  const CODES = "507f1f77bcf86cd799439072";
  const KNOWS = ["gate-commands", "plan-step", "agent-claude"];
  const OLD = ["gate-commands", "agent-claude", "agent-codex"];
  const live = (capabilities: string[], over: Record<string, unknown> = {}) => ({
    _id: "507f1f77bcf86cd799439031",
    enabled: true,
    lastSeenAt: new Date(),
    capabilities,
    repos: [{ remote: "git@github.com:acme/orbit.git", path: "/Users/ada/orbit" }],
    ...over,
  });
  /** The planning agent, and with `onCodex` the same one and another that run on Codex */
  const withBlocks = (onCodex: boolean) => {
    blockLean.mockImplementation(async (filter: { capability?: string; kind?: string; $or?: { provider?: unknown }[] }) =>
      filter.capability === "plan" ? [{ key: "plans" }] : onCodex && filter.$or?.[0].provider === "codex" ? [{ key: "codex" }] : []
    );
    agentLean.mockImplementation(async () =>
      JSON.stringify(agentFind.mock.calls.at(-1)![0]).includes('"plans"') ? [{ _id: PLANS }] : [{ _id: PLANS }, { _id: CODES }]
    );
  };

  it("names them while every live machine's worker is too old", async () => {
    withBlocks(false);
    workerLean.mockResolvedValue([live(OLD), live(KNOWS, { lastSeenAt: new Date(0) })]);
    expect((await read()).body).toMatchObject({ machine: "live", plansOutOfReach: [PLANS] });
  });

  it("says nothing once one live machine knows the step", async () => {
    withBlocks(false);
    workerLean.mockResolvedValue([live(OLD), live(KNOWS)]);
    expect((await read()).body).not.toHaveProperty("plansOutOfReach");
  });

  it("judges what else such an agent needs by the machines that know the step alone", async () => {
    withBlocks(true);
    workerLean.mockResolvedValue([live(OLD), live(KNOWS)]);

    const { body } = await read();

    expect(body.agentsOutOfReach).toEqual([{ agent: PLANS, lacks: ["codex"] }]);
    expect(body).not.toHaveProperty("plansOutOfReach");
  });
});

// BP-1249. The judgement is shared with the setup screens, so the whole answer is pinned, field by field
describe("GET handover readiness, the whole answer", () => {
  const GATED = "507f1f77bcf86cd799439061";
  const APP = "git@github.com:acme/app.git";
  const SITE = "git@github.com:acme/site.git";
  const SEVERAL = {
    repositoryUrl: "https://github.com/acme/app",
    repositories: [
      { _id: "507f1f77bcf86cd799439021", url: "https://github.com/acme/app", name: "app" },
      { _id: "507f1f77bcf86cd799439022", url: "https://github.com/acme/site", name: "site" },
    ],
  };
  const ONE = { repositoryUrl: "https://github.com/acme/app" };
  const OWN_COMMANDS = { worker: { enabled: true, policy: { testCommand: "pytest" }, policyOverrides: ["testCommand"] } };
  const REFUSES = [{ project: PROJECT, reason: "no package-lock.json" }];
  const machine = (over: Record<string, unknown> = {}) => ({
    _id: "507f1f77bcf86cd799439031",
    enabled: true,
    lastSeenAt: new Date(),
    capabilities: ["gate-commands", "multi-repository", "agent-claude", "agent-codex"],
    repos: [APP, SITE].map((remote) => ({ remote, path: "/Users/ada/x" })),
    ...over,
  });
  const only = (...remotes: string[]) => remotes.map((remote) => ({ remote, path: "/Users/ada/x" }));
  const base = { workerEnabled: true, lockedByInstance: false, machine: "live", bindingError: "", haltedBy: null };

  beforeEach(() => {
    blockLean.mockImplementation(async (filter: { kind?: unknown; $or?: { provider?: unknown }[] }) =>
      filter.kind === "gate" ? [{ key: "gate-build" }] : filter.$or?.[0].provider === "codex" ? [{ key: "on-codex" }] : []
    );
    agentLean.mockResolvedValue([{ _id: GATED }]);
  });

  it.each([
    ["a machine that can do everything", ONE, [machine()], {}],
    ["a worker that names no capability and reports no refusal", ONE, [machine({ capabilities: undefined })], { agentsOutOfReach: [{ agent: GATED, lacks: ["codex"] }] }],
    ["a checkout that refuses the gates", ONE, [machine({ gatesRefused: REFUSES })], { gatesOutOfReach: { agents: [GATED], reason: "no package-lock.json" } }],
    ["one refusing checkout beside a capable one", ONE, [machine({ gatesRefused: REFUSES }), machine()], {}],
    ["a board with its own commands and a worker too old for them", { ...ONE, ...OWN_COMMANDS }, [machine({ capabilities: ["agent-claude", "agent-codex"] })], { machineNeedsUpdate: true }],
    ["a board with its own commands and no machine", { ...ONE, ...OWN_COMMANDS }, [], { machine: "none", machineNeedsUpdate: true }],
    ["a board with its own commands and one worker new enough", { ...ONE, ...OWN_COMMANDS }, [machine({ capabilities: ["agent-claude", "agent-codex"] }), machine()], {}],
    // BP-1249: the newer worker used to speak for the older one, offline as it was
    ["a board with its own commands, a live worker too old for them and a newer one offline", { ...ONE, ...OWN_COMMANDS }, [machine({ capabilities: ["agent-claude", "agent-codex"] }), machine({ lastSeenAt: new Date(0) })], { machineNeedsUpdate: true }],
    ["a board with its own commands, where only the worker too old for them has Codex", { ...ONE, ...OWN_COMMANDS }, [machine({ capabilities: ["agent-claude", "agent-codex"] }), machine({ capabilities: ["gate-commands", "agent-claude"] })], { agentsOutOfReach: [{ agent: GATED, lacks: ["codex"] }] }],
    ["a board with its own commands and only an older worker, asleep, beside a paused newer one", { ...ONE, ...OWN_COMMANDS }, [machine({ capabilities: [], lastSeenAt: new Date(0) }), machine({ enabled: false })], { machine: "stale" }],
    ["several repositories and own commands, each machine lacking one thing", { ...SEVERAL, ...OWN_COMMANDS }, [machine({ capabilities: ["multi-repository", "agent-claude", "agent-codex"] }), machine({ repos: only(APP) })], { machineNeedsUpdate: true }],
    ["several repositories, one checkout missing", SEVERAL, [machine({ repos: only(APP) })], { machineMissing: ["site"] }],
    ["several repositories and a worker that runs one", SEVERAL, [machine({ capabilities: ["agent-claude", "agent-codex"] })], { machineNeedsUpdate: true }],
    ["several repositories, the whole machine asleep", SEVERAL, [machine({ repos: only(APP) }), machine({ lastSeenAt: new Date(0) })], { machine: "stale" }],
    ["several repositories and no machine", SEVERAL, [], { machine: "none" }],
    ["a stale machine that refuses the gates", ONE, [machine({ gatesRefused: REFUSES, lastSeenAt: new Date(0) })], { machine: "stale" }],
  ])("for %s", async (_name, project, machines, expected) => {
    projectLean.mockResolvedValue({ _id: PROJECT, worker: { enabled: true }, ...project });
    workerLean.mockResolvedValue(machines);

    const { permissions, columns, repositoryUrl, ...rest } = (await read()).body;

    expect(permissions.length).toBeGreaterThan(0);
    expect(columns.length).toBeGreaterThan(0);
    expect(repositoryUrl).toBe("https://github.com/acme/app");
    expect(rest).toEqual({ ...base, ...expected });
  });
});
