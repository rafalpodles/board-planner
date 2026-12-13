import { describe, it, expect, vi, beforeEach } from "vitest";

const getAuthUser = vi.fn();
const check = vi.fn();
const taskVerdict = vi.fn();

vi.mock("./db", () => ({ connectDB: vi.fn() }));
vi.mock("./auth", () => ({ getAuthUser, RateLimitError: class extends Error {} }));
vi.mock("./grants", () => ({ check, accessibleProjectIds: vi.fn() }));
vi.mock("./task-permission", () => ({ taskVerdict }));
vi.mock("@/models/project", () => ({ Project: { findOne: vi.fn(), findById: vi.fn() } }));
vi.mock("@/models/user", () => ({ User: { findById: vi.fn() } }));
vi.mock("@/models/task", () => ({ Task: { findOne: vi.fn() } }));
vi.mock("./worker-service", () => ({ verifyWorkerCredential: vi.fn() }));

const { withTaskPermission, withProjectAccessOrWorker } = await import("./middleware");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");

const PROJECT_ID = "69a52e3b399b27d3cbb2c5a5";
const TASK_ID = "69a52e3b399b27d3cbb2c5b6";
const MEMBER = { _id: "u1", role: "member" };

const request = () => new Request(`https://example.com/api/projects/${PROJECT_ID}/tasks/${TASK_ID}`, { method: "PUT" });
const context = () => ({ params: Promise.resolve({ projectId: PROJECT_ID, taskId: TASK_ID }) });

beforeEach(() => {
  vi.clearAllMocks();
  getAuthUser.mockResolvedValue(MEMBER);
  check.mockResolvedValue(true);
  taskVerdict.mockResolvedValue({ kind: "allowed", asAssignee: false });
});

describe("withTaskPermission (BP-1184)", () => {
  it("asks for the board first, then for this task and this action", async () => {
    const handler = vi.fn().mockResolvedValue(new Response("ok"));

    const res = await withTaskPermission("archive", handler)(request(), context());

    expect(res.status).toBe(200);
    expect(check).toHaveBeenCalledWith(scopedToDefaultOrganisation(), MEMBER, PROJECT_ID, "project.read");
    expect(taskVerdict).toHaveBeenCalledWith(scopedToDefaultOrganisation(), MEMBER, PROJECT_ID, TASK_ID, "archive");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("answers 403 with the verdict's reason, and never runs the handler", async () => {
    taskVerdict.mockResolvedValue({ kind: "refused", message: "Your role on this board does not let you edit this task." });
    const handler = vi.fn();

    const res = await withTaskPermission("edit", handler)(request(), context());

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Your role on this board does not let you edit this task." });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([true, false])("tells the handler whether being the assignee is what allowed it (%s, BP-1185)", async (asAssignee) => {
    taskVerdict.mockResolvedValue({ kind: "allowed", asAssignee });
    const handler = vi.fn().mockResolvedValue(new Response("ok"));

    await withTaskPermission("edit", handler)(request(), context());

    expect(handler.mock.calls[0][1]).toMatchObject({ heldAsAssignee: asAssignee });
  });

  it("answers 404 for a task that is not on the board", async () => {
    taskVerdict.mockResolvedValue({ kind: "missing" });
    const handler = vi.fn();

    const res = await withTaskPermission("delete", handler)(request(), context());

    expect(res.status).toBe(404);
    expect(handler).not.toHaveBeenCalled();
  });

  it("asks nothing about the task of somebody who cannot read the board", async () => {
    check.mockResolvedValue(false);
    const handler = vi.fn();

    const res = await withTaskPermission("edit", handler)(request(), context());

    expect(res.status).toBe(403);
    expect(taskVerdict).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("withProjectAccessOrWorker with onTask (BP-1184)", () => {
  it("decides a person's move on this task, so Edit their own tasks reaches the status route", async () => {
    check.mockImplementation(async (_db: unknown, _user: unknown, _project: string, need: string) => need === "project.read");
    const handler = vi.fn().mockResolvedValue(new Response("ok"));

    const res = await withProjectAccessOrWorker("task.move", handler, { onTask: "move" })(request(), context());

    expect(res.status).toBe(200);
    expect(check).not.toHaveBeenCalledWith(expect.anything(), MEMBER, PROJECT_ID, "task.move");
    expect(taskVerdict).toHaveBeenCalledWith(scopedToDefaultOrganisation(), MEMBER, PROJECT_ID, TASK_ID, "move");
  });

  it("still asks the board-wide permission when no onTask is named", async () => {
    check.mockImplementation(async (_db: unknown, _user: unknown, _project: string, need: string) => need === "project.read");
    const handler = vi.fn();

    const res = await withProjectAccessOrWorker("task.move", handler)(request(), context());

    expect(res.status).toBe(403);
    expect(taskVerdict).not.toHaveBeenCalled();
  });
});
