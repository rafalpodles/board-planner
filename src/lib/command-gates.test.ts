import { describe, it, expect, vi } from "vitest";
import { agentsWithGates, commandGatesFrom, gateAmong, gatesOutOfReach } from "./command-gates";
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
  it("names the first gate of those kinds, and nothing when there is none", () => {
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

describe("gatesOutOfReach", () => {
  const PROJECT = "6a0000000000000000000001";
  const OTHER = "6a0000000000000000000002";
  const reader = { projectId: PROJECT, userId: "6a00000000000000000000aa" };

  function dbWith(blocksByKind: Record<string, { key: string }[]>, agentsByKey: Record<string, { _id: string }[]>) {
    const blockFind = vi.fn((filter: { gateKind: string }) => ({ lean: async () => blocksByKind[filter.gateKind] ?? [] }));
    const agentFind = vi.fn((filter: { $and: unknown[] }) => {
      const named = JSON.stringify(filter.$and[1]);
      const agents = Object.entries(agentsByKey).filter(([key]) => named.includes(`"${key}"`)).flatMap(([, list]) => list);
      return { lean: async () => agents };
    });
    return { db: { AgentBlock: { find: blockFind }, Agent: { find: agentFind } } as unknown as ScopedDb, blockFind, agentFind };
  }

  const refusing = (project: string, reason: string) => ({ gatesRefused: [{ project, reason }] });

  it("names each agent with the gates it has, and the machine's reason, when the only machine refuses them", async () => {
    const { db } = dbWith(
      { build: [{ key: "gate-build" }], "test-run": [{ key: "gate-test" }] },
      { "gate-build": [{ _id: "a1" }, { _id: "a2" }], "gate-test": [{ _id: "a2" }] }
    );

    expect(await gatesOutOfReach(db, [refusing(PROJECT, "no package-lock.json")], reader)).toEqual({
      agents: [
        { agent: "a1", gates: ["build"] },
        { agent: "a2", gates: ["build", "test-run"] },
      ],
      reason: "no package-lock.json",
    });
  });

  it("says nothing when one machine can run them, or the refusal is another board's, or there is no machine", async () => {
    const { db, blockFind } = dbWith({ build: [{ key: "gate-build" }] }, { "gate-build": [{ _id: "a1" }] });

    expect(await gatesOutOfReach(db, [refusing(PROJECT, "no build script"), { gatesRefused: [] }], reader)).toBeNull();
    expect(await gatesOutOfReach(db, [refusing(OTHER, "no build script")], reader)).toBeNull();
    expect(await gatesOutOfReach(db, [{}], reader)).toBeNull();
    expect(await gatesOutOfReach(db, [], reader)).toBeNull();
    expect(blockFind).not.toHaveBeenCalled();
  });

  it("says nothing when no agent that can run here has either gate", async () => {
    const { db } = dbWith({}, {});

    expect(await gatesOutOfReach(db, [refusing(PROJECT, "no build script")], reader)).toBeNull();
  });

  it("asks only for agents that can run on this board for this reader", async () => {
    const { db, agentFind } = dbWith({ build: [{ key: "gate-build" }] }, { "gate-build": [{ _id: "a1" }] });

    await gatesOutOfReach(db, [refusing(PROJECT, "x")], reader);

    expect(agentFind.mock.calls[0][0].$and[0]).toEqual({
      $or: [{ scope: "global" }, { scope: "project", project: PROJECT }, { scope: "user", owner: reader.userId }],
    });
  });

  it("joins the reasons of several machines that all refuse, each once", async () => {
    const { db } = dbWith({ build: [{ key: "gate-build" }] }, { "gate-build": [{ _id: "a1" }] });

    const verdict = await gatesOutOfReach(db, [refusing(PROJECT, "no build script"), refusing(PROJECT, "no build script"), refusing(PROJECT, "no package-lock.json")], reader);

    expect(verdict?.reason).toBe("no build script; no package-lock.json");
  });
});
