import { expect, it, vi } from "vitest";

const workersWithout = vi.fn(async () => "all");
vi.mock("@/lib/outdated-workers", () => ({ workersWithout }));
const { claimedRules, rulesWithWorkers } = await import("./board-rules");

it("hands a claim the rules in their order, and counts those that break a check made since", () => {
  expect(claimedRules(undefined)).toEqual({ boardRules: [], rulesLeftOut: 0 });
  expect(claimedRules([{ text: "One." }, { text: "Two\u202E." }, { text: "Three." }])).toEqual({ boardRules: ["One.", "Three."], rulesLeftOut: 1 });
});

it("says that a board's workers are too old only while workers run on it", async () => {
  const told = async (worker: object | undefined) => {
    const db = { Project: { findById: () => ({ lean: async () => ({ _id: "p1", worker }) }) } } as never;
    return (await rulesWithWorkers(db, "p1", [])).outdatedWorkers;
  };
  expect(await told({ enabled: true })).toBe("all");
  expect(workersWithout).toHaveBeenCalledWith(expect.anything(), "board-rules", { board: { _id: "p1", worker: { enabled: true } } });
  expect(await told({ enabled: false })).toBeNull();
  expect(await told({ enabled: true, lockedByInstance: true })).toBeNull();
  expect(await told(undefined)).toBeNull();
});
