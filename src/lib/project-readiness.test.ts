import { describe, it, expect } from "vitest";
import { missingRolesText, missingRunRoles, orList, readinessGaps } from "./project-readiness";

const READY = { repositoryUrl: "https://github.com/acme/orbit", workerEnabled: true, machine: "live" as const };

describe("readinessGaps", () => {
  it("finds nothing on a board with a repository, runs on, and a live machine", () => {
    expect(readinessGaps(READY)).toEqual([]);
  });

  it.each([undefined, null, "", "   "])("names a board whose repository is %o", (repositoryUrl) => {
    expect(readinessGaps({ ...READY, repositoryUrl })).toEqual(["no-repository"]);
  });

  // Only an explicit true switches runs on: an absent worker block is a board nobody enabled
  it.each([false, undefined, null])("names runs as off when enabled is %o", (workerEnabled) => {
    expect(readinessGaps({ ...READY, workerEnabled })).toEqual(["runs-off"]);
  });

  // BP-736: the owner's switch is on, and an instance admin's lock wins over it
  it("names a lock on a board its owner switched on, and not as switched off", () => {
    expect(readinessGaps({ ...READY, lockedByInstance: true })).toEqual(["runs-locked"]);
  });

  // Switching runs on alone would not be enough, so both are said
  it("names both when the board is switched off and locked", () => {
    expect(readinessGaps({ ...READY, workerEnabled: false, lockedByInstance: true })).toEqual([
      "runs-locked",
      "runs-off",
    ]);
  });

  it.each([false, undefined, null])("reads lockedByInstance %o as no lock", (lockedByInstance) => {
    expect(readinessGaps({ ...READY, lockedByInstance })).toEqual([]);
  });

  it("names a reader with no machine serving the repository", () => {
    expect(readinessGaps({ ...READY, machine: "none" })).toEqual(["no-machine"]);
  });

  it.each([
    ["stopped", "machine-stopped"],
    ["paused", "machine-paused"],
    ["failing", "machine-failing"],
    ["unbound", "machine-unbound"],
    ["disabled", "machine-disabled"],
  ] as const)("names a %s machine", (machine, gap) => {
    expect(readinessGaps({ ...READY, machine })).toEqual([gap]);
  });

  // With no repository no machine can serve the board; "connect one" would be advice that cannot work
  it("does not also name the machine on a board with no repository", () => {
    expect(readinessGaps({ ...READY, repositoryUrl: "", machine: "none" })).toEqual(["no-repository"]);
  });

  it.each([
    [["approved", "active", "review", "done"], []],
    [["approved", "active", "done"], ["missing-columns"]],
    [["backlog", "approved", "active", "review"], ["missing-columns"]],
  ] as const)("judges a board with the roles %o", (roles, expected) => {
    const columns = roles.map((role, order) => ({ id: role, label: role, color: "#888", role, order }));
    expect(readinessGaps({ ...READY, columns })).toEqual(expected);
  });

  it("names a machine that has stopped reporting in", () => {
    expect(readinessGaps({ ...READY, machine: "stale" })).toEqual(["machine-stale"]);
  });

  // The machine is known only to its owner; a colleague's view must not invent a gap from silence
  it.each([undefined, null])("does not judge a machine that is %o", (machine) => {
    expect(readinessGaps({ ...READY, machine })).toEqual([]);
  });

  it("lists every gap at once, board-level first", () => {
    expect(
      readinessGaps({ repositoryUrl: "", workerEnabled: false, columns: [], machine: "stale" })
    ).toEqual(["no-repository", "runs-off", "missing-columns"]);
  });
});

describe("missingRunRoles", () => {
  it("lists the roles a run needs that no column carries, in the order a run needs them", () => {
    const columns = [{ id: "a", label: "a", color: "#888", role: "active" as const, order: 0 }];
    expect(missingRunRoles(columns)).toEqual(["approved", "review", "done"]);
  });
});

describe("orList", () => {
  it.each([
    [[], ""],
    [["A"], "A"],
    [["A", "B"], "A or B"],
    [["A", "B", "C"], "A, B or C"],
  ])("lists %o as %o", (items, expected) => {
    expect(orList(items)).toBe(expected);
  });
});

describe("missingRolesText", () => {
  it("names the missing roles by their labels", () => {
    expect(missingRolesText([{ role: "active" }])).toBe("Ready to pick up, Awaiting review or Done");
  });
});

describe("readinessGaps and a board that lists several repositories (BP-1070)", () => {
  it("names the repositories a ready machine lacks, and nothing else", () => {
    expect(readinessGaps({ ...READY, machineMissing: ["web"] })).toEqual(["machine-missing-repository"]);
  });

  it("names a worker that is too old when the machine has every repository", () => {
    expect(readinessGaps({ ...READY, machineNeedsUpdate: true })).toEqual(["machine-needs-update"]);
  });

  it("says what is missing before it says the worker is old", () => {
    expect(readinessGaps({ ...READY, machineMissing: ["web"], machineNeedsUpdate: true })).toEqual(["machine-missing-repository"]);
  });

  // A stopped or failing machine has a better reason to give than a repository it lacks
  it.each(["stopped", "paused", "failing", "stale", "none"] as const)("leaves a %s machine to its own reason", (machine) => {
    expect(readinessGaps({ ...READY, machine, machineMissing: ["web"], machineNeedsUpdate: true })).not.toContain("machine-missing-repository");
  });

  it("is silent when the board lists one repository, which sends neither", () => {
    expect(readinessGaps({ ...READY, machineMissing: [], machineNeedsUpdate: false })).toEqual([]);
  });

  it("says the machine cannot run the agent's CLI only for a machine that is otherwise live (BP-1094)", () => {
    expect(readinessGaps({ ...READY, agentLacks: ["codex"] })).toEqual(["machine-lacks-cli"]);
    expect(readinessGaps({ ...READY, agentLacks: [] })).toEqual([]);
    expect(readinessGaps({ ...READY, machine: "stale", agentLacks: ["codex"] })).not.toContain("machine-lacks-cli");
    expect(readinessGaps({ ...READY, machineNeedsUpdate: true, agentLacks: ["codex"] })).toEqual(["machine-needs-update"]);
  });

  it("says the machine's checkout refuses the agent's build or test gate only for an otherwise live machine (BP-1165)", () => {
    expect(readinessGaps({ ...READY, agentGatesRefused: true })).toEqual(["machine-refuses-gates"]);
    expect(readinessGaps({ ...READY, agentGatesRefused: false })).toEqual([]);
    expect(readinessGaps({ ...READY, machine: "unbound", agentGatesRefused: true })).toEqual(["machine-unbound"]);
    expect(readinessGaps({ ...READY, agentLacks: ["codex"], agentGatesRefused: true })).toEqual(["machine-lacks-cli"]);
    expect(readinessGaps({ ...READY, agentSplit: true })).toEqual(["machines-split"]);
    expect(readinessGaps({ ...READY, machine: "unbound", agentSplit: true })).toEqual(["machine-unbound"]);
  });
});
