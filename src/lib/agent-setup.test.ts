import { describe, expect, it } from "vitest";
import { agentSetupComplete, agentSetupPrompt, agentSetupSteps, type AgentSetupFacts } from "./agent-setup";

const NOTHING: AgentSetupFacts = {
  mcpConnected: false,
  project: null,
  agentName: null,
  machine: "none",
  runsOn: false,
  firstTask: null,
};

const EVERYTHING: AgentSetupFacts = {
  mcpConnected: true,
  project: { key: "PAY", name: "Payments API", repositoryUrl: "https://github.com/acme/api" },
  agentName: "Default",
  machine: "live",
  runsOn: true,
  firstTask: { key: "PAY-1", title: "Add a Running locally section" },
};

const states = (facts: AgentSetupFacts) => agentSetupSteps(facts).map((s) => `${s.key}:${s.state}`);

describe("agentSetupPrompt", () => {
  it("names this organisation's MCP server and connect command, and nothing hard-coded to another", () => {
    const prompt = agentSetupPrompt("https://acme.board-planner.com", "1.14.0");
    expect(prompt).toContain("https://acme.board-planner.com/api/mcp");
    expect(prompt).toContain("--connect 'https://acme.board-planner.com'");
    expect(prompt).not.toContain("app.board-planner.com");
  });

  it("is one prompt that also installs the skill and asks before saving the gates", () => {
    const prompt = agentSetupPrompt("https://x.example.com", "1.14.0");
    expect(prompt).toMatch(/Install the Board Planner skill/);
    expect(prompt).toMatch(/ask me which to keep/);
  });

  it("takes the skill from this release, not from whatever main holds", () => {
    const prompt = agentSetupPrompt("https://x.example.com", "1.14.0");
    expect(prompt).toContain("/tree/v1.14.0/plugins/board-planner/skills/board-planner");
    expect(prompt).not.toContain("/tree/main/");
  });

  it("leaves trusting the Homebrew tap to the person", () => {
    const prompt = agentSetupPrompt("https://x.example.com", "1.14.0");
    expect(prompt).toMatch(/Trusting a third-party Homebrew tap is my decision, so show me this command and ask me to run it/);
    expect(prompt.indexOf("brew tap rafalpodles/tap")).toBeLessThan(prompt.indexOf("brew trust"));
  });
});

describe("agentSetupSteps", () => {
  it("waits on the first row only, before anything happened", () => {
    expect(states(NOTHING)).toEqual(["agent:waiting", "board:todo", "gates:todo", "machine:todo", "task:todo"]);
  });

  it("moves the wait to the first undone row", () => {
    expect(states({ ...NOTHING, mcpConnected: true, project: EVERYTHING.project })).toEqual([
      "agent:done",
      "board:done",
      "gates:waiting",
      "machine:todo",
      "task:todo",
    ]);
  });

  it("does not count a live machine on a board whose runs are off", () => {
    const steps = agentSetupSteps({ ...EVERYTHING, runsOn: false });
    const machine = steps.find((s) => s.key === "machine");
    expect(machine?.state).toBe("waiting");
    expect(machine?.detail).toMatch(/runs are off/);
    expect(agentSetupComplete(steps)).toBe(false);
  });

  it("says why a connected machine is not live yet", () => {
    const machine = agentSetupSteps({ ...EVERYTHING, machine: "unbound" }).find((s) => s.key === "machine");
    expect(machine?.detail).toMatch(/refused its checkout/);
  });

  it("is complete only when every row is read as done", () => {
    expect(agentSetupComplete(agentSetupSteps(EVERYTHING))).toBe(true);
    expect(agentSetupComplete(agentSetupSteps({ ...EVERYTHING, firstTask: null }))).toBe(false);
  });
});

describe("agentSetupPrompt for a board that already exists (BP-1155)", () => {
  const board = { key: "PAY", name: "Payments" };

  it("connects to that board and this Mac, and creates nothing else", () => {
    const prompt = agentSetupPrompt("https://acme.board-planner.com", "1.14.0", { board });
    expect(prompt).toContain("Set up Board Planner's board PAY");
    expect(prompt).toContain("giving it the board PAY (Payments)");
    expect(prompt).toContain("choose the board PAY and approve");
    expect(prompt).toContain("/tree/v1.14.0/plugins/board-planner/skills/board-planner");
    expect(prompt).not.toMatch(/create_project|create_agent|list_agent_blocks|create_task/);
  });

  it("asks for a first task only for a board that has none", () => {
    expect(agentSetupPrompt("https://x.example.com", "1.14.0", { board, firstTask: true })).toMatch(/first task to PAY with create_task/);
  });

  it("numbers its steps without gaps", () => {
    const numbers = agentSetupPrompt("https://x.example.com", "1.14.0", { board, machineConnected: true })
      .split("\n")
      .map((line) => /^(\d+)\. /.exec(line)?.[1])
      .filter(Boolean);
    expect(numbers).toEqual(["1", "2", "3", "4"]);
  });
});

describe("agentSetupPrompt with a machine already connected (BP-1155)", () => {
  it("installs nothing and enrols nothing, for a new board too", () => {
    const prompt = agentSetupPrompt("https://x.example.com", "1.14.0", { machineConnected: true });
    expect(prompt).not.toMatch(/brew|--connect/);
    expect(prompt).toContain("I add the new board to it in Board Planner myself");
    expect(prompt).toMatch(/create_project/);
  });
});

describe("agentSetupSteps for a board that already exists (BP-1155)", () => {
  const BOARD: AgentSetupFacts = { ...NOTHING, variant: "board", project: EVERYTHING.project, agentName: "Default" };

  it("has no board or gates rows, and a task row only when one is wanted", () => {
    expect(states(BOARD)).toEqual(["agent:waiting", "machine:todo"]);
    expect(states({ ...BOARD, wantsFirstTask: true })).toEqual(["agent:waiting", "machine:todo", "task:todo"]);
  });

  it("is complete with the agent connected and the machine live, when no task is wanted", () => {
    expect(agentSetupComplete(agentSetupSteps({ ...BOARD, mcpConnected: true, machine: "live", runsOn: true }))).toBe(true);
  });

  it("points at the connected machine's boards when it does not serve this one yet", () => {
    const machine = agentSetupSteps({ ...BOARD, mcpConnected: true, connectedMachine: { id: "w1", name: "alex-mac" } }).find(
      (s) => s.key === "machine"
    );
    expect(machine).toMatchObject({ state: "waiting", href: "/settings/workers/w1/projects" });
    expect(machine?.detail).toContain("PAY");
    expect(machine?.detail).toContain("alex-mac");
  });

  it("waits for the enrolment's approval when there is no machine at all", () => {
    const machine = agentSetupSteps({ ...BOARD, mcpConnected: true }).find((s) => s.key === "machine");
    expect(machine?.href).toBeUndefined();
    expect(machine?.detail).toMatch(/approve it/);
  });
});

describe("a board with no repository or with runs off (BP-1155)", () => {
  it("has the agent name the repository first, numbered with the rest", () => {
    const prompt = agentSetupPrompt("https://x.example.com", "1.14.0", { board: { key: "PAY", name: "Payments", needsRepository: true } });
    expect(prompt).toMatch(/\n3\. PAY names no repository yet: update_project on PAY with repositoryUrl set to this repository's remote address/);
    expect(prompt).toMatch(/\n4\. Connect this Mac/);
  });

  it("has the person save the repository when the board's workers are on (BP-1186)", () => {
    const prompt = agentSetupPrompt("https://x.example.com", "1.14.0", { board: { key: "PAY", name: "Payments", needsRepository: true, repositoryByPerson: true } });
    expect(prompt).toMatch(/\n3\. PAY names no repository yet, and its workers are on, so a connection cannot set one\..*wait while I save it in PAY's Project settings → Integrations/);
    expect(prompt).not.toContain("update_project");
  });

  it("points the machine row at the board's Workers settings while runs are off", () => {
    const machine = agentSetupSteps({ ...NOTHING, variant: "board", project: EVERYTHING.project, mcpConnected: true, machine: "live", runsOn: false }).find(
      (s) => s.key === "machine"
    );
    expect(machine).toMatchObject({ state: "waiting", href: `/projects/${EVERYTHING.project!.key}/settings?section=workers` });
  });
});

describe("a live machine that cannot do the work of the agent Run uses (BP-1249)", () => {
  type Obstacle = NonNullable<AgentSetupFacts["obstacle"]>;
  const BARE: Obstacle = { gap: "machine-refuses-gates", agentName: "Default", missing: [], lacks: [], lacksTogether: false, reason: "" };
  const machineOf = (obstacle: Partial<Obstacle>, over: Partial<AgentSetupFacts> = {}) =>
    agentSetupSteps({ ...EVERYTHING, maySetCommands: true, obstacle: { ...BARE, ...obstacle }, ...over }).find((s) => s.key === "machine")!;
  const WORKERS = "/projects/PAY/settings?section=workers";

  it.each<[string, Partial<Obstacle>, string, string | undefined]>([
    [
      "refuses the gates and gives no reason",
      {},
      "The agent \"Default\" has a build or test gate, and your machines take no task with one from this board. Fix their checkouts, or set this board's own commands in Project settings → Workers.",
      WORKERS,
    ],
    [
      "has no checkout of some repositories",
      { gap: "machine-missing-repository", missing: ["site", "docs"] },
      "This board runs a task in all of its repositories at once, and your machine has no checkout of site or docs. Clone them on that machine, next to the others.",
      undefined,
    ],
    [
      "runs a worker too old for the board",
      { gap: "machine-needs-update" },
      "Your machine has this board's checkouts, but its worker is too old to run this board's tasks: it lists several repositories or names its own gate commands. Update the worker on that machine.",
      undefined,
    ],
    [
      "has one of the two tools the agent needs",
      { gap: "machine-lacks-cli", lacks: ["claude", "codex"], lacksTogether: true },
      "The agent \"Default\" runs on Claude Code and Codex, and none of your machines runs both. Sign in to the one it lacks on one of them (claude auth login, codex login) and restart its worker, or choose another agent.",
      undefined,
    ],
    [
      "lacks a tool where the other refuses the gates",
      { gap: "machines-split", lacks: ["codex"], reason: "no build script" },
      "The agent \"Default\" runs on Codex and has a build or test gate, and none of your machines can do both. Where Codex can run, this board's checkout refuses those gates: no build script. Fix that, or set this board's own commands in Project settings → Workers, or sign in to Codex on another machine (codex login) and restart its worker.",
      WORKERS,
    ],
  ])("stays open and says what to do when it %s", (_name, obstacle, detail, href) => {
    const machine = machineOf(obstacle);
    expect(machine.state).toBe("waiting");
    expect(machine.detail).toBe(detail);
    expect(machine.href).toBe(href);
    expect(machine.linkText).toBe(href && "Project settings → Workers");
  });

  it("says so even while an earlier row is the one being waited on", () => {
    const machine = machineOf({ reason: "no build script" }, { mcpConnected: false });
    expect(machine.state).toBe("todo");
    expect(machine.detail).toContain("no build script");
  });

  it("names runs being off first, and a machine that is not live by its own state", () => {
    expect(machineOf({}, { runsOn: false }).detail).toMatch(/runs are off/);
    expect(machineOf({}, { machine: "paused" }).detail).toMatch(/is paused/);
  });
});
