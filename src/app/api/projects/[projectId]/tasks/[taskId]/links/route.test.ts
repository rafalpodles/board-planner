import { describe, it, expect, vi, beforeEach } from "vitest";
import { DEFAULT_ORGANISATION_ID } from "@/lib/organisation-field";

const findOneAndUpdate = vi.fn();
const findOne = vi.fn();

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/models/task", () => ({
  Task: {
    findOneAndUpdate,
    findOne,
    find: () => ({ lean: async () => [] }),
    updateOne: vi.fn(),
    updateMany: vi.fn(),
  },
}));
vi.mock("@/lib/middleware", () => {
  const passThrough =
    (_need: string, handler: (req: Request, ctx: unknown) => Promise<Response>) =>
    (req: Request, ctx: unknown) =>
      handler(req, { ...(ctx as object), user: { _id: "u1" }, db: scopedToDefaultOrganisation() });
  return { withProjectPermission: passThrough, withTaskPermission: passThrough };
});

const taskVerdict = vi.fn();
vi.mock("@/lib/task-permission", () => ({ taskVerdict }));

const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const { DELETE, POST } = await import("./route");

const OTHER_TASK = "507f1f77bcf86cd799439011";

function request(method: string, body: unknown) {
  return new Request("https://app.example.com/api/projects/p1/tasks/t1/links", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const ctx = () => ({ params: Promise.resolve({ projectId: "p1", taskId: "t1" }) });

beforeEach(() => {
  vi.clearAllMocks();
  taskVerdict.mockResolvedValue({ kind: "allowed" });
  findOneAndUpdate.mockReturnValue({
    lean: async () => ({
      _id: "t1",
      taskNumber: 1,
      title: "t",
      status: "todo",
      relations: [],
      blockedBy: [],
    }),
  });
  findOne.mockReturnValue({
    lean: async () => ({ _id: "t1", taskNumber: 1, title: "t", status: "todo", relations: [], blockedBy: [] }),
  });
});

describe("DELETE /api/projects/:projectId/tasks/:taskId/links", () => {
  it("pulls the dependency named by a valid id", async () => {
    const res = await DELETE(request("DELETE", { taskId: OTHER_TASK }), ctx());

    expect(res.status).toBe(200);
    expect(findOneAndUpdate).toHaveBeenCalledWith(
      { _id: "t1", project: "p1", organisation: DEFAULT_ORGANISATION_ID },
      { $pull: { blockedBy: OTHER_TASK } },
      expect.objectContaining({ returnDocument: "before" })
    );
  });

  // BP-304: {"$ne": null} became {$pull: {blockedBy: {$ne: null}}} — every dependency
  // stripped in one call, uncast by Mongoose.
  it("refuses a Mongo operator in place of a taskId", async () => {
    const res = await DELETE(request("DELETE", { taskId: { $ne: null } }), ctx());

    expect(res.status).toBe(400);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("refuses an operator in the legacy blockedByTaskId field too", async () => {
    const res = await DELETE(request("DELETE", { blockedByTaskId: { $ne: null } }), ctx());

    expect(res.status).toBe(400);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  // The shape BP-304 was about, asserted positively — the tests above only prove that a REFUSED
  // request writes nothing, not that an accepted one writes a criteria naming the type.
  it("pulls only the relation of the named type", async () => {
    const res = await DELETE(request("DELETE", { taskId: OTHER_TASK, type: "relates" }), ctx());

    expect(res.status).toBe(200);
    expect(findOneAndUpdate).toHaveBeenCalledWith(
      { _id: "t1", project: "p1", organisation: DEFAULT_ORGANISATION_ID },
      { $pull: { relations: { task: OTHER_TASK, type: "relates" } } },
      expect.objectContaining({ returnDocument: "before" })
    );
  });

  // {$pull: {relations: {task, type: {$ne: null}}}} drops every relation to that task
  it("refuses an unknown dependency type", async () => {
    const res = await DELETE(request("DELETE", { taskId: OTHER_TASK, type: { $ne: null } }), ctx());

    expect(res.status).toBe(400);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects/:projectId/tasks/:taskId/links", () => {
  it("refuses a Mongo operator in place of a taskId", async () => {
    const res = await POST(request("POST", { taskId: { $ne: null } }), ctx());

    expect(res.status).toBe(400);
    expect(findOne).not.toHaveBeenCalled();
  });
});

describe("POST .../links making a task somebody's child (BP-1184)", () => {
  it("refuses a parent link to a child the caller may not edit, before writing anything", async () => {
    taskVerdict.mockResolvedValue({ kind: "refused", message: "nope" });

    const res = await POST(request("POST", { taskId: OTHER_TASK, type: "parent_of" }), ctx());

    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("Your role on this board does not let you change that task's parent.");
    expect(taskVerdict).toHaveBeenCalledWith(expect.anything(), { _id: "u1" }, "p1", OTHER_TASK, "edit");
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("asks nothing about the other task for a link that is stored on this one alone", async () => {
    taskVerdict.mockResolvedValue({ kind: "refused", message: "nope" });

    await POST(request("POST", { taskId: OTHER_TASK, type: "relates" }), ctx()).catch(() => null);

    expect(taskVerdict).not.toHaveBeenCalled();
  });
});
