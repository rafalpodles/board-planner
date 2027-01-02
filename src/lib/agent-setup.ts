import type { MachineState } from "@/types";
import { providerLabel, signInCommands } from "@/lib/agent-kinds";
import { orList } from "@/lib/project-readiness";
import type { MachineObstacle } from "@/lib/setup-machine";

export const skillSource = (release: string) =>
  `https://github.com/rafalpodles/board-planner/tree/v${release}/plugins/board-planner/skills/board-planner`;
export const WORKER_APP_BINARY = '"/Applications/Board Planner Worker.app/Contents/MacOS/CPMenubar"';

export function agentSetupHref(projectKey: string): string {
  return `/setup/agent?project=${encodeURIComponent(projectKey)}`;
}

/** A new board the agent creates, or one board that already exists and the person was given */
export type SetupVariant = "new" | "board";

export interface SetupBoard {
  key: string;
  name: string;
  /** The board names no repository yet, so no machine can match a checkout of it */
  needsRepository?: boolean;
  /** Its workers are on, so a connection may not set the repository: the person saves it (BP-1186) */
  repositoryByPerson?: boolean;
}

export interface AgentSetupPromptOptions {
  /** The existing board to set up for; absent, the agent creates a new one */
  board?: SetupBoard | null;
  /** This person already owns a connected machine, so nothing is installed and nothing enrolled */
  machineConnected?: boolean;
  /** For an existing board: whether it still needs a first task */
  firstTask?: boolean;
}

export function agentSetupPrompt(origin: string, release: string, options: AgentSetupPromptOptions = {}): string {
  const board = options.board ?? null;
  const steps: string[][] = [];

  steps.push([
    `Install the Board Planner skill: copy the folder at ${skillSource(release)} into your own skills folder, outside this repository so it is never committed, and follow it from here on.`,
  ]);
  steps.push([
    board
      ? `Connect the Board Planner MCP server at ${origin}/api/mcp over HTTP. I will approve the sign-in in my browser, giving it the board ${board.key} (${board.name}).`
      : `Connect the Board Planner MCP server at ${origin}/api/mcp over HTTP. I will approve the sign-in in my browser, giving it every board, because it creates a new one.`,
  ]);

  if (board?.needsRepository) {
    steps.push([
      board.repositoryByPerson
        ? `${board.key} names no repository yet, and its workers are on, so a connection cannot set one. Show me this repository's remote address, without any credentials in it, and wait while I save it in ${board.key}'s Project settings → Integrations.`
        : `${board.key} names no repository yet: update_project on ${board.key} with repositoryUrl set to this repository's remote address, without any credentials in it.`,
    ]);
  }

  if (!board) {
    steps.push([
      "Read this repository: its git remote, and the scripts in package.json, a Makefile or the CI configuration. Propose the checks a change must pass before it is pushed, choosing from the gates list_agent_blocks offers, then ask me which to keep. Save nothing before I answer. If the checks are not npm scripts, tell me their commands go in the board's Settings → Workers.",
    ]);
    steps.push([
      "Create the board: create_project with repositoryUrl set to this repository's remote address, without any credentials in it, then create_agent for that board out of list_agent_blocks (the step that writes the change, and the gates for the checks I kept), then update_project with that agent as defaultAgent.",
    ]);
  }

  const which = board ? `the board ${board.key}` : "the new board";
  if (options.machineConnected) {
    steps.push([
      `This Mac's Board Planner Worker is already connected, so install nothing and connect nothing. I add ${which} to it in Board Planner myself.`,
    ]);
  } else {
    steps.push([
      "Connect this Mac. Trusting a third-party Homebrew tap is my decision, so show me this command and ask me to run it:",
      "   brew tap rafalpodles/tap && brew trust --cask rafalpodles/tap/board-planner-worker",
      "   Once I have, run these, with a long timeout on the last one:",
      "   brew install --cask rafalpodles/tap/board-planner-worker",
      `   ${WORKER_APP_BINARY} --connect '${origin}'`,
      `   It prints a link. Tell me to open it, choose ${which} and approve. If the command is stopped while it waits, run it again.`,
    ]);
  }

  if (!board) {
    steps.push([
      "Add one small, safe first task to the new board with create_task, based on what you read, with acceptance criteria. Then tell me it is ready to run in Board Planner.",
    ]);
  } else if (options.firstTask) {
    steps.push([
      `Read this repository, then add one small, safe first task to ${board.key} with create_task, with acceptance criteria. Then tell me it is ready to run in Board Planner.`,
    ]);
  } else {
    steps.push([`Tell me when this is done: ${board.key}'s tasks can then run on this Mac.`]);
  }

  const intro = board
    ? `Set up Board Planner's board ${board.key} on this Mac, one step at a time. If a step fails, stop and tell me what failed.`
    : "Set up Board Planner for this repository, one step at a time. If a step fails, stop and tell me what failed.";
  return [intro, "", ...steps.flatMap(([first, ...rest], index) => [`${index + 1}. ${first}`, ...rest])].join("\n");
}

export type SetupStepKey = "agent" | "board" | "gates" | "machine" | "task";
export type SetupStepState = "done" | "waiting" | "todo";

export interface AgentSetupFacts {
  variant?: SetupVariant;
  mcpConnected: boolean;
  project: { key: string; name: string; repositoryUrl: string } | null;
  agentName: string | null;
  machine: MachineState;
  runsOn: boolean;
  /** Why no live machine would take the work of the agent Run hands over to, and that agent */
  obstacle?: (MachineObstacle & { agentName: string }) | null;
  /** May set the board's own commands in its Workers settings */
  maySetCommands?: boolean;
  firstTask: { key: string; title: string } | null;
  /** For an existing board: whether the checklist waits for a first task at all */
  wantsFirstTask?: boolean;
  /** A machine this person already owns and that reports in, which can be given the board */
  connectedMachine?: { id: string; name: string } | null;
}

export interface SetupStep {
  key: SetupStepKey;
  state: SetupStepState;
  detail: string;
  /** Where the person does what the row is waiting for, when that is a page of this app */
  href?: string;
  /** The words of `detail` that carry the link; absent, all of it does */
  linkText?: string;
}

type StepWait = Pick<SetupStep, "detail" | "href" | "linkText">;

const NEW_BOARD: SetupStepKey[] = ["agent", "board", "gates", "machine", "task"];

function orderFor(facts: AgentSetupFacts): SetupStepKey[] {
  if (facts.variant !== "board") return NEW_BOARD;
  return facts.wantsFirstTask ? ["agent", "machine", "task"] : ["agent", "machine"];
}

/** Each row is read from the board, never from what the agent says it did; the first undone row is the one being waited on */
export function agentSetupSteps(facts: AgentSetupFacts): SetupStep[] {
  const done: Record<SetupStepKey, string | null> = {
    agent: facts.mcpConnected ? "Connected over MCP" : null,
    board: facts.project ? `${facts.project.name} (${facts.project.key}) · ${facts.project.repositoryUrl}` : null,
    gates: facts.agentName ? `Default agent: ${facts.agentName}` : null,
    machine: facts.machine === "live" && facts.runsOn && !facts.obstacle ? "Live, and runs are on for this board" : null,
    task: facts.firstTask ? `${facts.firstTask.key} · ${facts.firstTask.title}` : null,
  };
  let waitingGiven = false;
  return orderFor(facts).map((key) => {
    const detail = done[key];
    if (detail !== null) return { key, state: "done", detail };
    // A machine that cannot do the work says so at once: it is not the earlier rows that fix it
    if (waitingGiven) return { key, state: "todo", ...(key === "machine" && facts.obstacle ? waitingOn(key, facts) : { detail: "" }) };
    waitingGiven = true;
    return { key, state: "waiting", ...waitingOn(key, facts) };
  });
}

function waitingOn(key: SetupStepKey, facts: AgentSetupFacts): StepWait {
  switch (key) {
    case "agent":
      return { detail: "Waiting for your coding agent to connect" };
    case "board":
      return { detail: "Waiting for the board" };
    case "gates":
      return { detail: "Your coding agent is asking you which checks to keep" };
    case "machine":
      if (facts.machine === "live" && !facts.runsOn) {
        return {
          detail: "This Mac is live, but runs are off for this board",
          ...(facts.project ? { href: workersSettingsHref(facts.project.key) } : {}),
        };
      }
      if (facts.machine === "live" && facts.obstacle) return obstacleDetail(facts.obstacle, facts);
      if (facts.machine === "unbound") return { detail: "This Mac is connected, but its worker refused its checkout of this repository" };
      if (facts.machine !== "none") return { detail: MACHINE_WAIT[facts.machine] };
      if (facts.connectedMachine && facts.project) {
        return {
          detail: `Add ${facts.project.key} to the boards of ${facts.connectedMachine.name}`,
          href: `/settings/workers/${facts.connectedMachine.id}/projects`,
        };
      }
      return { detail: "Waiting for this Mac: approve it when the link opens" };
    case "task":
      return { detail: "Waiting for the first task" };
  }
}

const WORKERS_SETTINGS = "Project settings → Workers";
const workersSettingsHref = (key: string) => `/projects/${encodeURIComponent(key)}/settings?section=workers`;

function obstacleDetail(obstacle: NonNullable<AgentSetupFacts["obstacle"]>, facts: AgentSetupFacts): StepWait {
  const { agentName, missing, lacks, lacksTogether, reason } = obstacle;
  const runsOn = lacks.map(providerLabel).join(" and ");
  const signIn = `(${signInCommands(lacks).join(", ")}) and restart its worker`;
  const ownCommands = facts.maySetCommands
    ? `set this board's own commands in ${WORKERS_SETTINGS}`
    : `ask the board's owner to set its own commands in ${WORKERS_SETTINGS}`;
  const href = facts.maySetCommands && facts.project ? { href: workersSettingsHref(facts.project.key), linkText: WORKERS_SETTINGS } : {};
  switch (obstacle.gap) {
    case "machine-missing-repository":
      return {
        detail: `This board runs a task in all of its repositories at once, and your machine has no checkout of ${orList(missing)}. Clone ${missing.length === 1 ? "it" : "them"} on that machine, next to the others.`,
      };
    case "machine-needs-update":
      return {
        detail:
          "Your machine has this board's checkouts, but its worker is too old to run this board's tasks: it lists several repositories or names its own gate commands. Update the worker on that machine.",
      };
    case "machine-lacks-cli":
      return {
        detail: `The agent "${agentName}" runs on ${runsOn}, and ${
          lacksTogether
            ? "none of your machines runs both. Sign in to the one it lacks on one of them"
            : `none of your machines can run ${lacks.length === 1 ? "it" : "them"}. Sign in on one of them`
        } ${signIn}, or choose another agent.`,
      };
    case "machine-refuses-gates":
      return {
        detail: `The agent "${agentName}" has a build or test gate, and your machines take no task with one from this board${
          reason ? `: ${reason}. Fix that` : ". Fix their checkouts"
        }, or ${ownCommands}.`,
        ...href,
      };
    case "machines-split":
      return {
        detail: `The agent "${agentName}" runs on ${runsOn} and has a build or test gate, and none of your machines can do both. Where ${runsOn} can run, this board's checkout refuses those gates${
          reason ? `: ${reason}` : ""
        }. Fix that, or ${ownCommands}, or sign in to ${runsOn} on another machine ${signIn}.`,
        ...href,
      };
  }
}

const MACHINE_WAIT: Record<Exclude<MachineState, "none" | "unbound">, string> = {
  live: "This Mac is live",
  disabled: "This Mac is switched off in Settings → Machines",
  stale: "This Mac has not been heard from lately: open Board Planner Worker on it",
  held: "This Mac is beyond your plan's machine limit",
  paused: "This Mac is paused: resume it from the menu bar",
  stopped: "This Mac is stopped: start it from the menu bar",
  failing: "This Mac's checks fail: open Board Planner Worker on it to see why",
};

export function agentSetupComplete(steps: SetupStep[]): boolean {
  return steps.every((step) => step.state === "done");
}
