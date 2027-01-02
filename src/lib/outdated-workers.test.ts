import { beforeEach, describe, expect, it, vi } from "vitest";

const accessibleProjectIds = vi.fn();
vi.mock("@/lib/grants", () => ({ accessibleProjectIds: (...args: unknown[]) => accessibleProjectIds(...args) }));
vi.mock("@/lib/worker-service", () => ({ canServe: (reachable: string[] | null, id: string) => reachable === null || reachable.includes(id) }));

const { workersWithout } = await import("./outdated-workers");

const SHOP = "https://github.com/acme/shop.git";
const DOCS = "https://github.com/acme/docs.git";
const board = { _id: "p1", githubRepo: "acme/shop" };
const machine = (capabilities: string[] | undefined, repos = [SHOP], owner = "anna") => ({ owner, capabilities, repos: repos.map((remote) => ({ remote, path: "/x" })) });

let filter: Record<string, unknown>;
let active: string[];
const among = (...machines: object[]) =>
  ({
    Worker: { find: (asked: Record<string, unknown>) => ((filter = asked), { lean: async () => machines }) },
    User: {
      find: async ({ _id, deactivatedAt }: { _id: { $in: string[] }; deactivatedAt: null }) =>
        _id.$in.filter((id) => deactivatedAt !== null || active.includes(id)).map((id) => ({ _id: id })),
    },
  }) as never;

beforeEach(() => {
  active = ["anna", "ben"];
  accessibleProjectIds.mockReset().mockResolvedValue(["p1"]);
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

  it("are one person's, where one is named", async () => {
    await workersWithout(among(), "skills", { owner: "anna" });
    expect(filter.owner).toBe("anna");
  });

  it("are not a deactivated person's", async () => {
    active = ["anna"];
    expect(await workersWithout(among(machine(["skills"]), machine([], [SHOP], "ben")), "skills")).toBeNull();
  });

  it("are, for one board, those that could run its tasks", async () => {
    const able = machine(["skills"]);
    expect(await workersWithout(among(able, machine([])), "skills", { board })).toBe("some");
    expect(await workersWithout(among(able, machine([], [DOCS])), "skills", { board })).toBeNull();
    accessibleProjectIds.mockImplementation(async (_db, { _id }) => (_id === "ben" ? ["p2"] : null));
    expect(await workersWithout(among(able, machine([], [SHOP], "ben")), "skills", { board })).toBeNull();
    expect(accessibleProjectIds).toHaveBeenLastCalledWith(expect.anything(), { _id: "ben" }, "run.manage");
  });

  it("are not those that hold only one of a board's repositories", async () => {
    const both = { _id: "p1", repositories: [{ _id: "r1", url: SHOP, name: "shop" }, { _id: "r2", url: DOCS, name: "docs" }] } as never;
    expect(await workersWithout(among(machine(["skills"], [SHOP, DOCS]), machine([])), "skills", { board: both })).toBeNull();
    expect(await workersWithout(among(machine([], [SHOP, DOCS])), "skills", { board: both })).toBe("all");
  });

  it("ask what a person may reach once, however many machines they have", async () => {
    await workersWithout(among(...Array.from({ length: 20 }, () => machine([])), machine([], [SHOP], "ben")), "skills", { board });
    expect(accessibleProjectIds).toHaveBeenCalledTimes(2);
  });
});
