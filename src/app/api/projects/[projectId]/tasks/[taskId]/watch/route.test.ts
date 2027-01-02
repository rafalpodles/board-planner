import { describe, it, expect, vi, beforeEach } from "vitest";
import { Types } from "mongoose";
import { DEFAULT_ORGANISATION_ID } from "@/lib/organisation-field";

const getAuthUser = vi.fn();
const check = vi.fn();
const taskFindOne = vi.fn();
const taskFindOneAndUpdate = vi.fn();

vi.mock("@/lib/board-version", () => ({ raiseBoardVersion: vi.fn() }));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getAuthUser, RateLimitError: class extends Error {} }));
vi.mock("@/lib/grants", () => ({ check }));
vi.mock("@/models/task", () => ({
  Task: { findOne: taskFindOne, findOneAndUpdate: taskFindOneAndUpdate },
}));

const { POST } = await import("./route");

const PROJECT_ID = "507f1f77bcf86cd799439011";
const TASK_ID = "507f1f77bcf86cd799439021";
const ME = new Types.ObjectId("507f1f77bcf86cd799439031");
const SOMEBODY_ELSE = new Types.ObjectId("507f1f77bcf86cd799439032");

function post(taskId = TASK_ID, body?: unknown) {
  return POST(
    new Request(`http://localhost/api/projects/${PROJECT_ID}/tasks/${taskId}/watch`, {
      method: "POST",
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    }),
    { params: Promise.resolve({ projectId: PROJECT_ID, taskId }) }
  );
}

/** The task as stored, with whoever is already watching it. */
function watchedBy(...watchers: Types.ObjectId[]) {
  taskFindOne.mockResolvedValue({ _id: TASK_ID, project: PROJECT_ID, watchers });
}

const update = () => taskFindOneAndUpdate.mock.calls[0]?.[1];

beforeEach(() => {
  vi.clearAllMocks();
  getAuthUser.mockResolvedValue({ _id: ME, role: "member" });
  check.mockResolvedValue(true);
  taskFindOneAndUpdate.mockResolvedValue({});
  watchedBy();
});

describe("POST /api/projects/:projectId/tasks/:taskId/watch", () => {
  it("starts watching a task nobody is watching", async () => {
    const res = await post();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ watching: true });
    expect(update()).toEqual({ $addToSet: { watchers: ME } });
  });

  it("stops watching a task this person already watches", async () => {
    watchedBy(SOMEBODY_ELSE, ME);

    const res = await post();

    expect(await res.json()).toEqual({ watching: false });
    expect(update()).toEqual({ $pull: { watchers: ME } });
  });

  /**
   * The stored watcher is an ObjectId and the caller's id is one too, so the comparison is made
   * on both sides' string form. Comparing the values themselves would be reference equality:
   * every toggle would read as "not watching" and the row would only ever be added.
   */
  it("recognises the caller among watchers stored as ObjectIds", async () => {
    watchedBy(new Types.ObjectId(ME.toString()));

    expect(await (await post()).json()).toEqual({ watching: false });
  });

  it("leaves another person's watch alone", async () => {
    watchedBy(SOMEBODY_ELSE);

    expect(await (await post()).json()).toEqual({ watching: true });
    expect(update()).toEqual({ $addToSet: { watchers: ME } });
  });

  it("copes with a task that has no watchers array at all", async () => {
    taskFindOne.mockResolvedValue({ _id: TASK_ID, project: PROJECT_ID });

    expect(await (await post()).json()).toEqual({ watching: true });
  });

  describe("what it refuses", () => {
    it("401s with no credential", async () => {
      getAuthUser.mockResolvedValue(null);

      expect((await post()).status).toBe(401);
      expect(taskFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it("403s for somebody with no access to the project", async () => {
      check.mockResolvedValue(false);

      expect((await post()).status).toBe(403);
      expect(taskFindOne).not.toHaveBeenCalled();
    });

    /**
     * The lookup is by task AND project, so an id belonging to another board 404s here rather
     * than adding a watcher to a task the caller cannot see. Without the project in the filter
     * the access check above would have been passed for one board and spent on another.
     */
    it("404s for a task that is not this project's", async () => {
      taskFindOne.mockResolvedValue(null);

      expect((await post()).status).toBe(404);
      expect(taskFindOneAndUpdate).not.toHaveBeenCalled();
      expect(taskFindOne).toHaveBeenCalledWith({ _id: TASK_ID, project: PROJECT_ID, organisation: DEFAULT_ORGANISATION_ID });
    });
  });

  /**
   * BP-905. A flip read before it writes: two asks at once both read "not watching" and both flip, and
   * the pair ends where it started. Told the state wanted, the route sets it in one update.
   */
  describe("when told the state wanted", () => {
    it("adds the caller without reading the task first", async () => {
      watchedBy(ME);

      const res = await post(TASK_ID, { watching: true });

      expect(await res.json()).toEqual({ watching: true });
      expect(update()).toEqual({ $addToSet: { watchers: ME } });
      expect(taskFindOne).not.toHaveBeenCalled();
    });

    it("removes the caller without reading the task first", async () => {
      const res = await post(TASK_ID, { watching: false });

      expect(await res.json()).toEqual({ watching: false });
      expect(update()).toEqual({ $pull: { watchers: ME } });
      expect(taskFindOne).not.toHaveBeenCalled();
    });

    it("asks the same thing twice and ends in the same state", async () => {
      expect(await (await post(TASK_ID, { watching: true })).json()).toEqual({ watching: true });
      expect(await (await post(TASK_ID, { watching: true })).json()).toEqual({ watching: true });
      expect(taskFindOneAndUpdate.mock.calls.map((c) => c[1])).toEqual([
        { $addToSet: { watchers: ME } },
        { $addToSet: { watchers: ME } },
      ]);
    });

    it("stays inside the project the path names, and answers 404 for a task that is not there", async () => {
      taskFindOneAndUpdate.mockResolvedValue(null);

      const res = await post(TASK_ID, { watching: true });

      expect(res.status).toBe(404);
      expect(taskFindOneAndUpdate.mock.calls[0][0]).toMatchObject({ _id: TASK_ID, project: PROJECT_ID });
    });

    it.each(["yes", 1, null, {}])("refuses watching: %j with 400", async (value) => {
      const res = await post(TASK_ID, { watching: value });

      expect(res.status).toBe(400);
      expect(taskFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it("still flips when the body names no state", async () => {
      watchedBy(SOMEBODY_ELSE);

      expect(await (await post(TASK_ID, {})).json()).toEqual({ watching: true });
      expect(taskFindOne).toHaveBeenCalled();
    });
  });
});
