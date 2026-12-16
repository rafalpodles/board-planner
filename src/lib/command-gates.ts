import type { QueryFilter } from "mongoose";
import type { ScopedDb } from "@/lib/db-scope";
import type { IAgent } from "@/types";
import type { SnapshotEntry } from "./agent-snapshot";
import { agentsNamingAny } from "./agent-providers";

/**
 * The gates that run the project's own commands in the checkout. A machine whose checkout of a
 * project cannot run them — no lockfile, no build script, a Node the range refuses — says so on the
 * claim, and is offered only agents without them (BP-1164).
 */
export const COMMAND_GATES = ["build", "test-run"] as const;

// The answer to a claim that named them, so the machine knows the board stepped over them: a board
// older than this hands such an agent out regardless
export const GATES_STEPPED_OVER_HEADER = "x-gates-stepped-over";

export function commandGatesFrom(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((kind) => typeof kind !== "string")) return null;
  return COMMAND_GATES.filter((kind) => value.includes(kind));
}

export async function agentsWithGates(db: ScopedDb, kinds: readonly string[]): Promise<string[]> {
  if (kinds.length === 0) return [];
  const keys = await gateBlockKeys(db, kinds);
  if (keys.length === 0) return [];
  const agents = await db.Agent.find(agentsNamingAny(keys), "_id").lean();
  return agents.map((agent) => String(agent._id));
}

async function gateBlockKeys(db: ScopedDb, kinds: readonly string[]): Promise<string[]> {
  const blocks = await db.AgentBlock.find({ kind: "gate", gateKind: { $in: kinds } }, "key").lean();
  return blocks.map((block) => block.key);
}

export function gateAmong(sequence: readonly SnapshotEntry[], kinds: readonly string[]): string | null {
  return sequence.find((entry) => entry.kind === "gate" && kinds.includes(entry.gateKind ?? ""))?.gateKind ?? null;
}

type RefusingMachine = { gatesRefused?: { project: unknown; reason?: string }[] | null };

export interface GatesOutOfReach {
  agents: string[];
  reason: string;
}

/**
 * The agents with a build or test gate that none of these machines will be offered on this project,
 * because each one's checkout of it cannot run them, and why in the machines' own words. A machine
 * refuses both gates together, as its claim does. Null when there are no machines or one of them can
 * run the gates: the claim steps over these agents per machine (agentsWithGates), so one that can is
 * enough. Only agents that can run on this project for this person are named, as agentsOutOfReach
 * names them.
 */
export async function gatesOutOfReach(
  db: ScopedDb,
  machines: readonly RefusingMachine[],
  { projectId, userId }: { projectId: unknown; userId: unknown }
): Promise<GatesOutOfReach | null> {
  if (machines.length === 0) return null;
  const reasons: string[] = [];
  for (const machine of machines) {
    const refused = machine.gatesRefused?.find((entry) => String(entry.project) === String(projectId));
    if (!refused) return null;
    if (refused.reason && !reasons.includes(refused.reason)) reasons.push(refused.reason);
  }

  const keys = await gateBlockKeys(db, COMMAND_GATES);
  if (keys.length === 0) return null;
  const runsHere = { $or: [{ scope: "global" }, { scope: "project", project: projectId }, { scope: "user", owner: userId }] } as QueryFilter<IAgent>;
  const agents = await db.Agent.find({ $and: [runsHere, agentsNamingAny(keys)] }, "_id").lean();
  if (agents.length === 0) return null;
  return { agents: agents.map((agent) => String(agent._id)), reason: reasons.join("; ") };
}
