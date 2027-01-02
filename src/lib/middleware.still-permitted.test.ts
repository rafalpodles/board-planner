import { Types } from "mongoose";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getAuthUser = vi.hoisted(() => vi.fn());
const check = vi.hoisted(() => vi.fn());
const organisationOfRequest = vi.hoisted(() => vi.fn());
const requestLimitRefusal = vi.hoisted(() => vi.fn());
const renewHolds = vi.hoisted(() => vi.fn());

vi.mock("./db", () => ({ connectDB: vi.fn() }));
vi.mock("./auth", () => ({ getAuthUser }));
vi.mock("./grants", () => ({ check, accessibleProjectIds: vi.fn() }));
vi.mock("./organisation-host", () => ({ organisationOfRequest, organisationDomain: () => null }));
vi.mock("./worker-service", () => ({ verifyWorkerCredential: vi.fn() }));
vi.mock("./organisation-limits", async (original) => ({ ...(await original<object>()), requestLimitRefusal }));
vi.mock("./task-hold", async (original) => ({ ...(await original<object>()), renewHolds }));

const { stillPermitted, withProjectPermission } = await import("./middleware");
const { DEFAULT_ORGANISATION_ID } = await import("./organisation-field");
const { scoped } = await import("./db-scope");
const { DatabaseUnavailableError } = await import("./db-errors");

const BOARD = "69a52e3b399b27d3cbb2c5a5";
const OTHER = Types.ObjectId.createFromHexString("0000000000000000000000b2");
const READER = { _id: "u1", role: "member" };
const request = () => new Request(`https://example.com/api/projects/${BOARD}/stream`);
const again = () => stillPermitted(request(), BOARD, "project.read");

beforeEach(() => {
  vi.resetAllMocks();
  getAuthUser.mockResolvedValue(READER);
  check.mockResolvedValue(true);
  requestLimitRefusal.mockResolvedValue(null);
  organisationOfRequest.mockResolvedValue({
    kind: "organisation",
    organisation: Types.ObjectId.createFromHexString(String(DEFAULT_ORGANISATION_ID)),
  });
});

describe("stillPermitted, for an answer that stays open (BP-1284)", () => {
  it("asks the grants what the request was let in on, in the reader's organisation", async () => {
    expect(await again()).toBe(true);
    expect(check).toHaveBeenCalledWith(scoped(DEFAULT_ORGANISATION_ID), READER, BOARD, "project.read");
  });

  it("says no once the session or the token is gone", async () => {
    getAuthUser.mockResolvedValue(null);
    expect(await again()).toBe(false);
    expect(check).not.toHaveBeenCalled();
  });

  it("says no once the person's access to the board is gone", async () => {
    check.mockResolvedValue(false);
    expect(await again()).toBe(false);
  });

  it.each([
    ["suspended", { kind: "suspended" }],
    ["deleted", { kind: "none" }],
    ["another", { kind: "organisation", organisation: OTHER }],
  ])("says no once the host's organisation is %s", async (_name, found) => {
    organisationOfRequest.mockResolvedValue(found);
    expect(await again()).toBe(false);
    expect(check).not.toHaveBeenCalled();
  });

  it("says no while the database cannot be reached, whichever question found out", async () => {
    const down = new DatabaseUnavailableError(new Error("down"));
    check.mockRejectedValueOnce(down);
    expect(await again()).toBe(false);
    getAuthUser.mockRejectedValueOnce(down);
    expect(await again()).toBe(false);
  });

  it("does not hide any other failure", async () => {
    check.mockRejectedValue(new Error("broken"));
    await expect(again()).rejects.toThrow("broken");
  });

  it("spends nothing of the organisation's minute and keeps no agent's hold alive, which opening does", async () => {
    await again();
    expect(requestLimitRefusal).not.toHaveBeenCalled();
    expect(renewHolds).not.toHaveBeenCalled();

    await withProjectPermission("project.read", async () => new Response(null))(request(), {
      params: Promise.resolve({ projectId: BOARD }),
    });
    expect(requestLimitRefusal).toHaveBeenCalledTimes(1);
    expect(renewHolds).toHaveBeenCalledTimes(1);
  });
});
