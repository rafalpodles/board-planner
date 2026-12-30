import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ScopedDb } from "@/lib/db-scope";

const addComment = vi.fn();
const changeStatus = vi.fn();
const updateTask = vi.fn();
const assignTask = vi.fn();
vi.mock("@/lib/task-service", () => ({ createTask: vi.fn(), updateTask, changeStatus, assignTask, addComment }));

const { PM_TOOLS } = await import("./tools");

const ctx = { projectId: "p1", projectKey: "PLATFORM_TEAM-2", formerKeys: ["PT"], pmUserId: "pm", triggeredByUserId: "u1" };

const findOne = vi.fn();
const projectExists = vi.fn();
const db = {
  Task: { findOne },
  Project: { exists: projectExists },
  Comment: { find: () => ({ sort: () => ({ limit: () => ({ populate: async () => [] }) }) }) },
} as unknown as ScopedDb;

beforeEach(() => {
  vi.clearAllMocks();
  findOne.mockResolvedValue({ _id: "t12", taskNumber: 12 });
  projectExists.mockResolvedValue(null);
});

const readWith = async (taskKey: unknown) => (await PM_TOOLS.list_comments.execute(db, { taskKey }, ctx)).result;

describe("the task a key names to the PM agent", () => {
  it.each(["PLATFORM_TEAM-2-12", "platform_team-2-12", " PLATFORM_TEAM-2-12 ", "PT-12", "pt-12", "12", "#12", "#PT-12"])(
    "reads %j as this board's own 12",
    async (key) => {
      expect(await readWith(key)).toEqual([]);
      expect(findOne).toHaveBeenCalledExactlyOnceWith({ project: "p1", taskNumber: 12 });
    }
  );

  it.each(["IB-12", "PLATFORM_TEAM-12", "XPT-12", "PT-2-12"])("does not answer %j with this board's own 12", async (key) => {
    expect(await readWith(key)).toEqual({ error: `Task ${key} not found in this project` });
    expect(findOne).not.toHaveBeenCalled();
  });

  it("does not answer a former key that another board has taken since", async () => {
    projectExists.mockResolvedValue({ _id: "p2" });

    expect(await readWith("pt-12")).toEqual({ error: "Task pt-12 not found in this project" });
    expect(projectExists).toHaveBeenCalledExactlyOnceWith({ key: "PT" });
    expect(findOne).not.toHaveBeenCalled();
  });

  it.each(["PT", "PT-", "PT-12b", "about 12", "Task PT-12", "PT -12", "@PT-12"])("calls %j malformed", async (key) => {
    expect(await readWith(key)).toEqual({ error: `Invalid taskKey format: ${key}; expected e.g. PLATFORM_TEAM-2-12` });
    expect(findOne).not.toHaveBeenCalled();
  });

  it.each([
    ["get_task", { taskKey: "IB-12" }],
    ["list_tasks", { parent: "IB-12" }],
    ["list_comments", { taskKey: "IB-12" }],
    ["add_comment", { taskKey: "IB-12", body: "hello" }],
    ["change_status", { taskKey: "IB-12", status: "done" }],
    ["update_task", { taskKey: "IB-12", title: "Renamed" }],
    ["assign_task", { taskKey: "IB-12", username: "kuba" }],
  ])("%s refuses another board's key", async (tool, args) => {
    const { result } = await PM_TOOLS[tool].execute(db, args, ctx);

    expect(result).toEqual({ error: "Task IB-12 not found in this project" });
    for (const write of [addComment, changeStatus, updateTask, assignTask]) expect(write).not.toHaveBeenCalled();
  });
});
