import type { ScopedDb } from "@/lib/db-scope";
import type { SnapshotEntry } from "./agent-snapshot";
import type { ProviderId } from "./agent-kinds";
import { PROVIDER_IDS } from "./agent-kinds";
import { type AgentReader, agentsHereNaming, agentsNamingAny, canRun, providersByAgent } from "./agent-providers";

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
  reader: AgentReader
): Promise<GatesOutOfReach | null> {
  if (machines.length === 0) return null;
  const reasons: string[] = [];
  for (const machine of machines) {
    const refused = refusalOf(machine, reader);
    if (!refused) return null;
    if (refused.reason && !reasons.includes(refused.reason)) reasons.push(refused.reason);
  }

  const agents = await agentsHereNaming(db, await gateBlockKeys(db, COMMAND_GATES), reader);
  if (agents.length === 0) return null;
  return { agents, reason: reasons.join("; ") };
}

function refusalOf(machine: RefusingMachine, { projectId }: AgentReader) {
  return machine.gatesRefused?.find((entry) => String(entry.project) === String(projectId));
}

export interface AgentSplitOutOfReach {
  agent: string;
  /** The CLIs it needs that the machines able to run the gates lack */
  lacks: ProviderId[];
  /** Why the checkouts of the others refuse its gates, in the machines' own words */
  reason: string;
}

/**
 * The agents no machine is offered though neither reason alone covers them all: some machines'
 * checkouts refuse the agent's build or test gate, and each of the others lacks a CLI it runs on.
 * What agentsOutOfReach and gatesOutOfReach already name is left to them.
 */
export async function agentsSplitOutOfReach(
  db: ScopedDb,
  machines: readonly (RefusingMachine & { capabilities?: string[] | null })[],
  reader: AgentReader
): Promise<AgentSplitOutOfReach[]> {
  const judged = machines.map((machine) => ({
    refusal: refusalOf(machine, reader),
    beyond: PROVIDER_IDS.filter((provider) => !canRun(machine.capabilities ?? [], provider)),
  }));
  const refusing = judged.filter((machine) => machine.refusal);
  const willing = judged.filter((machine) => !machine.refusal);
  if (refusing.length === 0 || willing.length === 0 || willing.some((machine) => machine.beyond.length === 0)) return [];

  const gated = await agentsHereNaming(db, await gateBlockKeys(db, COMMAND_GATES), reader);
  if (gated.length === 0) return [];
  const needs = await providersByAgent(db, PROVIDER_IDS.filter((provider) => willing.some((machine) => machine.beyond.includes(provider))), reader);
  const reason = [...new Set(refusing.map((machine) => machine.refusal?.reason).filter(Boolean))].join("; ");

  return gated.flatMap((agent) => {
    const lackedOn = (beyond: ProviderId[]) => beyond.filter((provider) => needs.get(agent)?.has(provider));
    if (!willing.every((machine) => lackedOn(machine.beyond).length > 0)) return [];
    if (refusing.every((machine) => lackedOn(machine.beyond).length > 0)) return [];
    return [{ agent, lacks: [...new Set(willing.flatMap((machine) => lackedOn(machine.beyond)))], reason }];
  });
}
