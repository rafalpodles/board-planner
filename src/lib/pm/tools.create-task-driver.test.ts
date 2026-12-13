import { describe, it, expect, vi, beforeEach } from "vitest";

const createTask = vi.fn();

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/task-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/task-service")>()),
  createTask,
}));

const { PM_TOOLS } = await import("./tools");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const db = scopedToDefaultOrganisation();

const DRIVER = { _id: "u7", role: "member" } as never;

beforeEach(() => {
  vi.clearAllMocks();
  createTask.mockResolvedValue({ ok: true, data: { _id: "t1", taskNumber: 1, title: "x" } });
});

describe("the PM's create_task and the role of whoever asked (BP-1184)", () => {
  it("creates the task as the driver, so their role decides whether it may name an assignee", async () => {
    await PM_TOOLS.create_task.execute(
      db,
      { title: "Fix login", assignee: "ola" },
      { projectId: "p1", projectKey: "BP", pmUserId: "pm", triggeredByUserId: "u7", driver: DRIVER }
    );

    expect(createTask).toHaveBeenCalledWith(db, "p1", "pm", expect.objectContaining({ title: "Fix login" }), "u7", DRIVER);
  });

  it("names nobody on an unattended turn", async () => {
    await PM_TOOLS.create_task.execute(
      db,
      { title: "Fix login" },
      { projectId: "p1", projectKey: "BP", pmUserId: "pm", triggeredByUserId: "pm", driver: null }
    );

    expect(createTask.mock.calls[0][5]).toBeUndefined();
  });
});
