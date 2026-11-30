import { describe, it, expect, vi } from "vitest";
import { agentsWithGates, commandGatesFrom, gateAmong } from "./command-gates";
import type { ScopedDb } from "@/lib/db-scope";
import type { SnapshotEntry } from "./agent-snapshot";

const gate = (gateKind: string): SnapshotEntry => ({ key: gateKind, kind: "gate", name: gateKind, gateKind, params: {} });
const step: SnapshotEntry = { key: "build", kind: "step", name: "Build it" };

describe("commandGatesFrom", () => {
  it("reads nothing from a machine that sent nothing, as one older than BP-1164 does", () => {
    expect(commandGatesFrom(undefined)).toEqual([]);
  });

  it("keeps the gates that run commands and drops any other name", () => {
    expect(commandGatesFrom(["test-run", "review", "build", "nonsense"])).toEqual(["build", "test-run"]);
  });

  it("refuses what is not a list of names", () => {
    expect(commandGatesFrom("build")).toBeNull();
    expect(commandGatesFrom([{ $ne: null }])).toBeNull();
  });
});

describe("gateAmong", () => {
  it("names the first gate of those kinds, and nothing for a step that shares the name", () => {
    expect(gateAmong([step, gate("review"), gate("test-run")], ["build", "test-run"])).toBe("test-run");
    expect(gateAmong([step, gate("review")], ["build", "test-run"])).toBeNull();
    expect(gateAmong([gate("build")], [])).toBeNull();
  });
});

describe("agentsWithGates", () => {
  function dbWith(blocks: { key: string }[], agents: { _id: string }[]) {
    const blockFind = vi.fn((..._args: unknown[]) => ({ lean: async () => blocks }));
    const agentFind = vi.fn((..._args: unknown[]) => ({ lean: async () => agents }));
    return { db: { AgentBlock: { find: blockFind }, Agent: { find: agentFind } } as unknown as ScopedDb, blockFind, agentFind };
  }

  it("asks nothing of the database for a machine whose checkout runs every gate", async () => {
    const { db, blockFind } = dbWith([{ key: "build" }], [{ _id: "a1" }]);

    expect(await agentsWithGates(db, [])).toEqual([]);
    expect(blockFind).not.toHaveBeenCalled();
  });

  it("returns the agents naming a gate block of those kinds", async () => {
    const { db, blockFind, agentFind } = dbWith([{ key: "build" }, { key: "tests-pass" }], [{ _id: "a1" }]);

    expect(await agentsWithGates(db, ["build", "test-run"])).toEqual(["a1"]);
    expect(blockFind.mock.calls[0][0]).toEqual({ kind: "gate", gateKind: { $in: ["build", "test-run"] } });
    expect(JSON.stringify(agentFind.mock.calls[0][0])).toContain('"composition.verification":{"$elemMatch":{"$eq":"tests-pass"}}');
  });

  it("does not look at agents while no block is such a gate", async () => {
    const { db, agentFind } = dbWith([], [{ _id: "a1" }]);

    expect(await agentsWithGates(db, ["build"])).toEqual([]);
    expect(agentFind).not.toHaveBeenCalled();
  });
});
