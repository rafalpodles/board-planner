import { beforeEach, describe, expect, it, vi } from "vitest";

const ownerReachableProjectIds = vi.fn();
vi.mock("@/lib/worker-service", () => ({
  ownerReachableProjectIds: (...args: unknown[]) => ownerReachableProjectIds(...args),
  canServe: (reachable: string[] | null, id: string) => reachable === null || reachable.includes(id),
}));

const { workersWithout } = await import("./outdated-workers");

const SHOP = "https://github.com/acme/shop.git";
const DOCS = "https://github.com/acme/docs.git";
const BOARD = { _id: "p1", githubRepo: "acme/shop" };
const machine = (capabilities: string[] | undefined, repos = [SHOP], owner = "anna") => ({ owner, capabilities, repos: repos.map((remote) => ({ remote, path: "/x" })) });

let filter: Record<string, unknown>;
const among = (...machines: object[]) => ({ Worker: { find: (asked: Record<string, unknown>) => ((filter = asked), { lean: async () => machines }) } }) as never;

beforeEach(() => {
  ownerReachableProjectIds.mockReset().mockResolvedValue(["p1"]);
});

describe("the workers in use that do not know something yet", () => {
  it("are all of them, some or none, and none where no machine is in use", async () => {
    const [old, older, able] = [machine(["stop-run"]), machine(undefined), machine(["skills"])];
    expect(await workersWithout(among(old, older), "skills")).toBe("all");
    expect(await workersWithout(among(old, able), "skills")).toBe("some");
    expect(await workersWithout(among(able), "skills")).toBeNull();
    expect(await workersWithout(among(), "skills")).toBeNull();
  });

  it("are looked for among the machines that are on, have an owner and were heard from in the last seven days", async () => {
    await workersWithout(among(), "skills");
    expect(filter).toMatchObject({ enabled: true, owner: { $ne: null } });
    const since = Date.now() - (filter.lastSeenAt as { $gte: Date }).$gte.getTime();
    expect(Math.round(since / 86_400_000)).toBe(7);
  });

  it("are, for one board, those that could run its tasks", async () => {
    const able = machine(["skills"]);
    expect(await workersWithout(among(able, machine([])), "skills", BOARD)).toBe("some");
    expect(await workersWithout(among(able, machine([], [DOCS])), "skills", BOARD)).toBeNull();
    ownerReachableProjectIds.mockImplementation(async (_db, { owner }) => (owner === "ben" ? ["p2"] : null));
    expect(await workersWithout(among(able, machine([], [SHOP], "ben")), "skills", BOARD)).toBeNull();
  });

  it("are not those that hold only one of a board's repositories", async () => {
    const both = { _id: "p1", repositories: [{ _id: "r1", url: SHOP, name: "shop" }, { _id: "r2", url: DOCS, name: "docs" }] };
    expect(await workersWithout(among(machine(["skills"], [SHOP, DOCS]), machine([])), "skills", both as never)).toBeNull();
    expect(await workersWithout(among(machine([], [SHOP, DOCS])), "skills", both as never)).toBe("all");
  });
});
