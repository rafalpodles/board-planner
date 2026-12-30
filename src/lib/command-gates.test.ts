import { describe, it, expect, vi } from "vitest";
import { agentsSplitOutOfReach, agentsWithGates, COMMAND_GATES, commandGatesFrom, gateAmong, gatesOutOfReach } from "./command-gates";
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

  function dbWith(blocks: { key: string }[], agents: { _id: string }[]) {
    const blockFind = vi.fn((..._args: unknown[]) => ({ lean: async () => blocks }));
    const agentFind = vi.fn((..._args: unknown[]) => ({ lean: async () => agents }));
    return { db: { AgentBlock: { find: blockFind }, Agent: { find: agentFind } } as unknown as ScopedDb, blockFind, agentFind };
  }

  const refusing = (project: string, reason: string) => ({ gatesRefused: [{ project, reason }] });

  it("names the agents with either gate, and the machine's reason, when the only machine refuses them", async () => {
    const { db } = dbWith([{ key: "gate-build" }, { key: "gate-test" }], [{ _id: "a1" }, { _id: "a2" }]);

    expect(await gatesOutOfReach(db, [refusing(PROJECT, "no package-lock.json")], reader)).toEqual({
      agents: ["a1", "a2"],
      reason: "no package-lock.json",
    });
  });

  // The claim steps over agentsWithGates; the screen must name the very same agents
  it("finds the gates as the claim does, and asks only for agents that can run here for this reader", async () => {
    const { db, blockFind, agentFind } = dbWith([{ key: "gate-build" }], [{ _id: "a1" }]);
    const claimed = dbWith([{ key: "gate-build" }], [{ _id: "a1" }]);

    await gatesOutOfReach(db, [refusing(PROJECT, "x")], reader);
    await agentsWithGates(claimed.db, COMMAND_GATES);

    expect(blockFind.mock.calls[0]).toEqual(claimed.blockFind.mock.calls[0]);
    expect((agentFind.mock.calls[0][0] as { $and: unknown[] }).$and).toEqual([
      { $or: [{ scope: "global" }, { scope: "project", project: PROJECT }, { scope: "user", owner: reader.userId }] },
      claimed.agentFind.mock.calls[0][0],
    ]);
  });

  it("says nothing when one machine can run them, or the refusal is another board's, or there is no machine", async () => {
    const { db, blockFind } = dbWith([{ key: "gate-build" }], [{ _id: "a1" }]);

    expect(await gatesOutOfReach(db, [refusing(PROJECT, "no build script"), { gatesRefused: [] }], reader)).toBeNull();
    expect(await gatesOutOfReach(db, [refusing(OTHER, "no build script")], reader)).toBeNull();
    expect(await gatesOutOfReach(db, [{}], reader)).toBeNull();
    expect(await gatesOutOfReach(db, [], reader)).toBeNull();
    expect(blockFind).not.toHaveBeenCalled();
  });

  it("says nothing when no agent that can run here has either gate", async () => {
    expect(await gatesOutOfReach(dbWith([], []).db, [refusing(PROJECT, "x")], reader)).toBeNull();
    expect(await gatesOutOfReach(dbWith([{ key: "gate-build" }], []).db, [refusing(PROJECT, "x")], reader)).toBeNull();
  });

  it("joins the reasons of several machines that all refuse, each once", async () => {
    const { db } = dbWith([{ key: "gate-build" }], [{ _id: "a1" }]);

    const verdict = await gatesOutOfReach(db, [refusing(PROJECT, "no build script"), refusing(PROJECT, "no build script"), refusing(PROJECT, "no package-lock.json")], reader);

    expect(verdict?.reason).toBe("no build script; no package-lock.json");
  });
});

// BP-1192: one machine refuses the gates, the other lacks the CLI, and each reason alone named nobody
describe("agentsSplitOutOfReach", () => {
  const PROJECT = "6a0000000000000000000001";
  const reader = { projectId: PROJECT, userId: "6a00000000000000000000aa" };

  type Agent = { id: string; gate?: boolean; on: ("claude" | "codex")[] };
  function dbWith(agents: Agent[]) {
    const blockFind = vi.fn((filter: { kind?: string; $or?: { provider?: unknown }[] }) => ({
      lean: async () => [{ key: filter.kind === "gate" ? "gate" : filter.$or?.[0].provider === "codex" ? "codex" : "claude" }],
    }));
    const agentFind = vi.fn((filter: unknown) => ({
      lean: async () => {
        const asked = JSON.stringify(filter);
        const has = (agent: Agent, key: string) => (key === "gate" ? !!agent.gate : agent.on.includes(key as "claude"));
        return agents
          .filter((agent) => ["gate", "claude", "codex"].some((key) => asked.includes(`"$eq":"${key}"`) && has(agent, key)))
          .map((agent) => ({ _id: agent.id }));
      },
    }));
    return { db: { AgentBlock: { find: blockFind }, Agent: { find: agentFind } } as unknown as ScopedDb, blockFind };
  }

  const machine = (capabilities: string[], refuses = "") => ({
    capabilities,
    gatesRefused: refuses ? [{ project: PROJECT, reason: refuses }] : [],
  });
  const BOTH = ["agent-claude", "agent-codex"];
  const CLAUDE = ["agent-claude"];
  const CODEX = ["agent-codex"];
  const GATED_ON_CODEX: Agent = { id: "a1", gate: true, on: ["codex"] };

  it("names the agent, the CLI the willing machine lacks and the other's reason", async () => {
    const { db } = dbWith([GATED_ON_CODEX, { id: "a2", gate: true, on: ["claude"] }, { id: "a3", on: ["codex"] }]);

    expect(await agentsSplitOutOfReach(db, [machine(BOTH, "no build script"), machine(CLAUDE)], reader)).toEqual([
      { agent: "a1", lacks: ["codex"], reason: "no build script" },
    ]);
  });

  it("says nothing once one machine can do both, and does not look", async () => {
    const { db, blockFind } = dbWith([GATED_ON_CODEX]);

    expect(await agentsSplitOutOfReach(db, [machine(BOTH, "x"), machine(CLAUDE), machine(BOTH)], reader)).toEqual([]);
    expect(blockFind).not.toHaveBeenCalled();
  });

  it("leaves a single reason to the notice that already gives it", async () => {
    const { db } = dbWith([GATED_ON_CODEX]);

    expect(await agentsSplitOutOfReach(db, [machine(BOTH, "x"), machine(BOTH, "y")], reader)).toEqual([]);
    expect(await agentsSplitOutOfReach(db, [machine(CLAUDE), machine(CLAUDE)], reader)).toEqual([]);
    expect(await agentsSplitOutOfReach(db, [machine(CLAUDE, "x"), machine(CLAUDE)], reader)).toEqual([]);
    expect(await agentsSplitOutOfReach(db, [], reader)).toEqual([]);
  });

  it("leaves an agent on both CLIs to the other notice when every machine lacks one of them", async () => {
    const { db } = dbWith([{ id: "a1", gate: true, on: ["claude", "codex"] }]);

    expect(await agentsSplitOutOfReach(db, [machine(CODEX, "x"), machine(CLAUDE)], reader)).toEqual([]);
  });

  it("takes another board's refusal for none", async () => {
    const { db } = dbWith([GATED_ON_CODEX]);
    const elsewhere = { capabilities: BOTH, gatesRefused: [{ project: "6a0000000000000000000002", reason: "x" }] };

    expect(await agentsSplitOutOfReach(db, [elsewhere, machine(CLAUDE)], reader)).toEqual([]);
  });

  it("gathers what several willing machines lack, and each reason once", async () => {
    const { db } = dbWith([{ id: "a1", gate: true, on: ["claude", "codex"] }]);

    expect(
      await agentsSplitOutOfReach(db, [machine(BOTH, "x"), machine(BOTH, "x"), machine(CLAUDE), machine(CODEX)], reader)
    ).toEqual([{ agent: "a1", lacks: ["codex", "claude"], reason: "x" }]);
  });
});
