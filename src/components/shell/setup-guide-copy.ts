import { MCP_DOCS_URL } from "@/lib/docs-urls";
import { projectPath } from "@/lib/urls";
import { agentSetupHref } from "@/lib/agent-setup";
import type { ApiSetupGuideStep, SetupGuideGroupId, SetupGuideStepId } from "@/types";

export const GROUP_TITLES: Record<SetupGuideGroupId, string> = {
  board: "Board",
  connections: "Connections",
  ai: "AI",
  agents: "Agents",
  organisation: "Organisation",
};

export interface StepCopy {
  title: string;
  why: string;
  action: string;
  href: (projectRef: string) => string;
  external?: boolean;
}

const settings = (section: string) => (ref: string) => `${projectPath(ref)}/settings?section=${section}`;

const STEP_COPY: Record<SetupGuideStepId, StepCopy> = {
  tasks: {
    title: "Add Your First Tasks",
    why: "Fill the board so there is something to move.",
    action: "New Task",
    href: (ref) => `${projectPath(ref)}?new=1`,
  },
  team: {
    title: "Invite Your Team",
    why: "Nobody sees a board until they are added to it.",
    action: "Settings › General",
    href: settings("general"),
  },
  columns: {
    title: "Shape Your Columns",
    why: "Rename or add columns to match how you really work.",
    action: "Settings › Board",
    href: settings("board"),
  },
  fields: {
    title: "Add Categories or Fields",
    why: "Track what matters to you: difficulty, component, customer.",
    action: "Settings › Task Fields",
    href: settings("fields"),
  },
  sprint: {
    title: "Plan a Sprint",
    why: "Time-box a slice of work and watch the burndown.",
    action: "Sprints",
    href: (ref) => `${projectPath(ref)}/sprints`,
  },
  repository: {
    title: "Link a Repository",
    why: "Pull requests show up on their tasks, with CI status.",
    action: "Settings › Integrations",
    href: settings("integrations"),
  },
  channel: {
    title: "Pick a Team Channel",
    why: "Slack or Discord gets the events your team cares about.",
    action: "Settings › Integrations",
    href: settings("integrations"),
  },
  webhook: {
    title: "Add a Webhook",
    why: "Send board events to your own systems, signed.",
    action: "Settings › Integrations",
    href: settings("integrations"),
  },
  mcp: {
    title: "Connect an MCP Client",
    why: "Let Claude or any MCP client work your board. Add the server, then approve it when it asks.",
    action: "How to Connect",
    href: () => MCP_DOCS_URL,
    external: true,
  },
  pm: {
    title: "Turn On the PM Agent",
    why: "A project manager that reviews the board and answers in chat.",
    action: "Settings › PM Agent",
    href: settings("pm"),
  },
  aiKey: {
    title: "Add Your Own AI Key",
    why: "Use your own model account for the PM and AI Assist.",
    action: "AI Keys",
    href: () => "/settings/ai-keys",
  },
  runs: {
    title: "Allow Agent Runs",
    why: "Let machines pick up tasks on this board.",
    action: "Settings › Workers",
    href: settings("workers"),
  },
  machine: {
    title: "Connect a Machine",
    why: "Install the menubar app and enrol it with one code.",
    action: "How to Connect One",
    href: () => "/settings/machines",
  },
  handover: {
    title: "Hand a Task to an Agent",
    why: "Pick an agent on a task and assign it to yourself.",
    action: "Open the Board",
    href: (ref) => projectPath(ref),
  },
  sso: {
    title: "Set Up Single Sign-On",
    why: "People sign in with your own identity provider.",
    action: "Single Sign-On",
    href: () => "/settings/sso",
  },
  plan: {
    title: "Choose a Plan",
    why: "The trial runs 30 days. Pro keeps single sign-on and managed AI.",
    action: "Plan",
    href: () => "/settings/licence",
  },
};

const MACHINE_FALLS_SHORT: StepCopy = {
  title: "Get Your Machine Ready",
  why: "Your machine is connected, but it cannot run this board's agent yet.",
  action: "See What It Needs",
  href: agentSetupHref,
};

export function stepCopy(step: ApiSetupGuideStep): StepCopy {
  return step.fallsShort ? MACHINE_FALLS_SHORT : STEP_COPY[step.id];
}
