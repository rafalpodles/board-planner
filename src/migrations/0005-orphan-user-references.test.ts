import { describe, it, expect, vi, beforeEach } from "vitest";

const findOrphanReferences = vi.fn();
const eraseOrphanReferences = vi.fn();
vi.mock("@/lib/account-erasure", () => ({ findOrphanReferences, eraseOrphanReferences }));

const { orphanUserReferences } = await import("./0005-orphan-user-references");

const db = { organisation: "org" } as never;

beforeEach(() => {
  findOrphanReferences.mockReset();
  eraseOrphanReferences.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("0005-orphan-user-references", () => {
  it("erases what names an account that is gone, and reports it by where it was found", async () => {
    const orphans = { ids: ["a", "b"], bySource: { "Task.assignee": 2, "OAuthConsent.user": 1 }, userCount: 3 };
    findOrphanReferences.mockResolvedValue(orphans);
    eraseOrphanReferences.mockResolvedValue(2);

    expect(await orphanUserReferences.up(db)).toEqual({ erasedIds: 2, taskAssignee: 2, oAuthConsentUser: 1 });
    expect(eraseOrphanReferences).toHaveBeenCalledWith(db, orphans);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("a, b"));
  });

  it("skips an organisation with no users instead of failing the run", async () => {
    findOrphanReferences.mockResolvedValue({ ids: ["a"], bySource: { "Task.assignee": 1 }, userCount: 0 });

    expect(await orphanUserReferences.up(db)).toEqual({ organisationsWithoutUsers: 1 });
    expect(eraseOrphanReferences).not.toHaveBeenCalled();
  });

  it("reports zero when nothing is orphaned", async () => {
    findOrphanReferences.mockResolvedValue({ ids: [], bySource: {}, userCount: 3 });
    eraseOrphanReferences.mockResolvedValue(0);

    expect(await orphanUserReferences.up(db)).toEqual({ erasedIds: 0 });
  });
});
