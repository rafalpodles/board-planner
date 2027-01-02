export interface NamedAgent {
  name: string;
  scope: string;
  owner: { _id: unknown; username: string } | null;
}

// /api/agents sends a personal agent only to its owner: an admin is told whom to ask, not its name
export function agentLabel(agent: NamedAgent, viewerId: string): string {
  if (agent.scope !== "user" || String(agent.owner?._id) === viewerId) return agent.name;
  return `a personal agent of ${agent.owner?.username ?? "a deleted account"}`;
}

export const stillUsedBy = (agents: NamedAgent[], viewerId: string) =>
  `Still used by ${agents.map((agent) => agentLabel(agent, viewerId)).join(", ")}. Take it out of those agents first.`;
