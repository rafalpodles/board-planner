import { describe, it, expect, vi, beforeEach } from "vitest";
import { DEFAULT_ORGANISATION_ID } from "@/lib/organisation-field";

const getAuthUser = vi.fn();
const grantFind = vi.fn();
const grantFindLean = vi.fn();
const userFind = vi.fn();
const userFindLean = vi.fn();
const assignableLean = vi.fn();
const check = vi.fn();

const roleFindLean = vi.fn(async (): Promise<unknown[]> => []);
const roleFindOneLean = vi.fn(async (): Promise<unknown> => null);
vi.mock("@/models/role", () => ({
  Role: {
    find: () => ({ select: () => ({ lean: roleFindLean, sort: () => ({ lean: roleFindLean }) }) }),
    findById: () => ({ select: () => ({ lean: roleFindOneLean }) }),
    findOne: () => ({ select: () => ({ lean: roleFindOneLean }) }),
  },
}));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  getAuthUser,
  RateLimitError: class RateLimitError extends Error {},
}));
// `check` is stubbed because withProjectPermission is not what is under test here; everything else in
// grants stays real, so the filter this route builds is the one the module actually produces.
vi.mock("@/lib/grants", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/grants")>();
  return { ...actual, check, accessibleProjectIds: vi.fn() };
});
vi.mock("@/models/grant", () => ({
  Grant: { find: (...a: unknown[]) => (grantFind(...a), { select: () => ({ lean: grantFindLean }) }) },
}));
vi.mock("@/models/user", () => ({
  User: {
    find: (...a: unknown[]) => (userFind(...a), { sort: () => ({ lean: userFindLean }), lean: assignableLean }),
  },
}));
vi.mock("@/models/project", () => ({ Project: { findOne: vi.fn() } }));
vi.mock("@/models/task", () => ({ Task: {} }));

const { GET } = await import("./route");

const PROJECT = "69a52e3b399b27d3cbb2c5a5";
const params = Promise.resolve({ projectId: PROJECT });
const U1 = "507f1f77bcf86cd799439011";

beforeEach(() => {
  vi.clearAllMocks();
  getAuthUser.mockResolvedValue({ _id: "o1", role: "member" });
  check.mockResolvedValue(true);
  grantFindLean.mockResolvedValue([]);
  userFindLean.mockResolvedValue([]);
  assignableLean.mockResolvedValue([]);
});

/**
 * BP-400. This list is what the picker and the @mention autocomplete offer, and it replaced an
 * endpoint that asked no question at all. The query is asserted rather than the response, because
 * a filter quietly dropped here widens the list without any test data noticing.
 */
describe("GET assignable-users", () => {
  it("asks only for people this board reaches, plus admins", async () => {
    grantFindLean.mockResolvedValue([{ subject: U1 }]);

    await GET(new Request("http://x"), { params });

    expect(userFind).toHaveBeenCalledWith(
      {
        kind: { $ne: "machine" },
        deactivatedAt: null,
        $or: [{ role: "admin" }, { _id: { $in: [U1] } }],
        organisation: DEFAULT_ORGANISATION_ID,
      },
      "username fullName"
    );
  });

  /**
   * A worker identity is an author and an assignee, never somebody a person picks from a list —
   * and PUT /members refuses to grant one, so no fixture would ever contain one to catch this
   * being dropped. The query is the only place it can be checked.
   */
  it("never offers a machine account", async () => {
    await GET(new Request("http://x"), { params });

    expect(userFind.mock.calls[0][0]).toMatchObject({ kind: { $ne: "machine" } });
  });

  /** Names and handles, and nothing else: no e-mail address, no role, no notification settings. */
  it("sends only what naming somebody needs", async () => {
    await GET(new Request("http://x"), { params });

    expect(userFind.mock.calls[0][1]).toBe("username fullName");
  });

  it("marks as assignable only the people whose role lets them edit a task", async () => {
    const U2 = "507f1f77bcf86cd799439012";
    userFindLean.mockResolvedValue([
      { _id: U1, username: "ada", fullName: "Ada" },
      { _id: U2, username: "vic", fullName: "Vic" },
    ]);
    assignableLean.mockResolvedValue([{ _id: U1 }]);

    const body = await (await GET(new Request("http://x"), { params })).json();

    expect(grantFind).toHaveBeenCalledWith(
      expect.objectContaining({ object: PROJECT, relation: { $in: ["owner", "member"] } })
    );
    expect(body).toEqual([
      { _id: U1, username: "ada", fullName: "Ada", assignable: true },
      { _id: U2, username: "vic", fullName: "Vic", assignable: false },
    ]);
  });

  it("refuses a reader who cannot reach the board", async () => {
    check.mockResolvedValue(false);

    const response = await GET(new Request("http://x"), { params });

    expect(response.status).toBe(403);
    expect(userFind).not.toHaveBeenCalled();
  });
});
