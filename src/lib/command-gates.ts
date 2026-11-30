import type { ScopedDb } from "@/lib/db-scope";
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
  const blocks = await db.AgentBlock.find({ kind: "gate", gateKind: { $in: kinds } }, "key").lean();
  if (blocks.length === 0) return [];
  const agents = await db.Agent.find(agentsNamingAny(blocks.map((block) => block.key)), "_id").lean();
  return agents.map((agent) => String(agent._id));
}

export function gateAmong(sequence: readonly SnapshotEntry[], kinds: readonly string[]): string | null {
  return sequence.find((entry) => entry.kind === "gate" && kinds.includes(entry.gateKind ?? ""))?.gateKind ?? null;
}
