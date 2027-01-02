import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

const PROJECT_ID = "69a52e3b399b27d3cbb2c5a5";
const OWNER_ID = "69a52e3b399b27d3cbb2c5c9";

const getAuthUser = vi.hoisted(() => vi.fn());
const check = vi.hoisted(() => vi.fn());
const updateMany = vi.hoisted(() => vi.fn());
vi.mock("./db", () => ({ connectDB: vi.fn() }));
vi.mock("./auth", () => ({ getAuthUser, RateLimitError: class extends Error {} }));
vi.mock("./grants", () => ({ check, accessibleProjectIds: async () => [PROJECT_ID] }));
vi.mock("./worker-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./worker-service")>()),
  verifyWorkerCredential: async () => ({ _id: "w1", enabled: true, identity: OWNER_ID, repos: [{ remote: "https://github.com/o/r", path: "/r" }], owner: OWNER_ID }),
}));
const project = { _id: PROJECT_ID, repositoryUrl: "https://github.com/o/r", worker: { enabled: true } };
vi.mock("@/models/project", () => ({ Project: { findOne: () => ({ select: () => ({ lean: async () => project }) }), updateMany } }));
vi.mock("@/models/user", () => ({ User: { findOne: async () => ({ _id: OWNER_ID, username: "owner", role: "member" }), exists: async () => null } }));
vi.mock("@/models/task", () => ({ Task: { findOne: vi.fn(), exists: async () => null } }));

const { withProjectAccessOrWorker, withProjectPermission } = await import("./middleware");

const context = () => ({ params: Promise.resolve({ projectId: PROJECT_ID }) });
const request = (method: string, headers: Record<string, string> = {}) => new Request(`https://example.com/api/projects/${PROJECT_ID}/x`, { method, headers });
const asWorker = { authorization: "Bearer cpw_secret", "x-worker-id": "w1" };
const answering = (status: number) => async () => new NextResponse(null, { status });

beforeEach(() => {
  vi.clearAllMocks();
  getAuthUser.mockResolvedValue({ _id: "u1", role: "member" });
  check.mockResolvedValue(true);
  updateMany.mockResolvedValue({});
});

describe("the project middleware raises the board's version (BP-1248)", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE"])("once for a %s that went through", async (method) => {
    await withProjectPermission("task.edit", answering(200))(request(method), context());
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany.mock.calls[0]).toMatchObject([{ _id: { $in: [PROJECT_ID] } }, { $inc: { boardVersion: 1 } }, { timestamps: false }]);
  });

  it.each(["GET", "HEAD", "OPTIONS"])("not for a %s", async (method) => {
    await withProjectPermission("project.read", answering(200))(request(method), context());
    expect(updateMany).not.toHaveBeenCalled();
  });

  it.each([400, 403, 404, 409, 500])("not for a write the handler answered with %i", async (status) => {
    await withProjectPermission("task.edit", answering(status))(request("PUT"), context());
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("not for a person the board refuses, nor for a handler that threw", async () => {
    await expect(withProjectPermission("task.edit", async () => { throw new Error("half way"); })(request("PUT"), context())).rejects.toThrow("half way");
    check.mockResolvedValue(false);
    expect((await withProjectPermission("task.edit", answering(200))(request("PUT"), context())).status).toBe(403);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("once through the gate a person and a machine share, whichever came", async () => {
    const gate = withProjectAccessOrWorker("task.comment", answering(201));
    expect((await gate(request("POST"), context())).status).toBe(201);
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect((await gate(request("POST", asWorker), context())).status).toBe(201);
    expect(updateMany).toHaveBeenCalledTimes(2);
    await withProjectAccessOrWorker("task.comment", answering(409))(request("POST", asWorker), context());
    expect(updateMany).toHaveBeenCalledTimes(2);
  });

  it("before the caller has its answer, and a raise that fails leaves that answer alone", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let raised = false;
    updateMany.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      raised = true;
    });
    await withProjectPermission("task.edit", answering(200))(request("PUT"), context());
    expect(raised).toBe(true);

    updateMany.mockRejectedValueOnce(new Error("no server"));
    expect((await withProjectPermission("task.edit", answering(200))(request("PUT"), context())).status).toBe(200);
  });
});
