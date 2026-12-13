import { describe, it, expect, vi, beforeEach } from "vitest";

const permissionsIn = vi.fn();
vi.mock("./grants", () => ({ permissionsIn }));

const { taskVerdict } = await import("./task-permission");

const COLUMNS = [
  { id: "inbox", label: "Inbox", role: "backlog", order: 0 },
  { id: "doing", label: "Doing", role: "active", order: 1 },
];
const ME = { _id: "u1", role: "member" } as never;
const taskFindOne = vi.fn();

function boardWith(task: { createdBy: unknown; status: string } | null) {
  taskFindOne.mockReturnValue({ select: () => ({ lean: async () => task }) });
  return {
    Task: { findOne: taskFindOne },
    Project: { findById: () => ({ lean: async () => ({ columns: COLUMNS }) }) },
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  permissionsIn.mockResolvedValue(["project.read", "task.edit.own", "task.delete.own"]);
});

describe("taskVerdict (BP-1184)", () => {
  it("allows editing a task the caller created, and reads it on this board only", async () => {
    const db = boardWith({ createdBy: "u1", status: "doing" });

    expect(await taskVerdict(db, ME, "p1", "t1", "edit")).toEqual({ kind: "allowed" });
    expect(taskFindOne).toHaveBeenCalledWith({ _id: "t1", project: "p1" });
  });

  it("refuses editing somebody else's task, naming the action", async () => {
    const verdict = await taskVerdict(boardWith({ createdBy: "u2", status: "inbox" }), ME, "p1", "t1", "move");

    expect(verdict).toEqual({ kind: "refused", message: "Your role on this board does not let you move this task." });
  });

  it("allows deleting an own task in a backlog column, and says why once it has left it", async () => {
    expect(await taskVerdict(boardWith({ createdBy: { _id: "u1" }, status: "inbox" }), ME, "p1", "t1", "delete")).toEqual({
      kind: "allowed",
    });

    const moved = await taskVerdict(boardWith({ createdBy: "u1", status: "doing" }), ME, "p1", "t1", "delete");
    expect(moved).toEqual({
      kind: "refused",
      message: "A task you created can be deleted only while it is in a backlog column.",
    });
  });

  it("points a delete refused outright at archiving", async () => {
    permissionsIn.mockResolvedValue(["project.read", "task.edit"]);

    const verdict = await taskVerdict(boardWith({ createdBy: "u1", status: "inbox" }), ME, "p1", "t1", "delete");

    expect(verdict.kind).toBe("refused");
    expect(verdict.kind === "refused" && verdict.message).toMatch(/Archive it instead/);
  });

  it("refuses deleting somebody else's backlog task with the plain reason, not the backlog one", async () => {
    const verdict = await taskVerdict(boardWith({ createdBy: "u2", status: "inbox" }), ME, "p1", "t1", "delete");

    expect(verdict.kind === "refused" && verdict.message).toMatch(/does not let you delete this task\. Archive it instead/);
  });

  it("answers missing for a task that is not on the board", async () => {
    expect(await taskVerdict(boardWith(null), ME, "p1", "t1", "edit")).toEqual({ kind: "missing" });
  });
});
