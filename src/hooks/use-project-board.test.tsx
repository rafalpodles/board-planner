// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useProjectBoard } from "@/hooks/use-project-board";
import { KEPT_MS, forgetBoards } from "@/lib/board-memory";

/**
 * BP-561 and BP-558, two ways the board can end up showing something the server never held.
 *
 * BP-561: the board polls every ten seconds, so a read is often in flight when somebody drags a
 * card. That read knows nothing about the drag, and applying its answer puts the old order back
 * while the server keeps the new one. BP-551 fixed the same shape in the sidebar.
 *
 * BP-558: since BP-489 a write guards on the status it read, so the loser of two overlapping
 * moves is answered with the task as it now really is. Painting the *request* instead of the
 * response showed a status nobody had written.
 */

const { api, toast } = vi.hoisted(() => ({
  api: { get: vi.fn(), put: vi.fn(), patch: vi.fn(), post: vi.fn(), del: vi.fn() },
  toast: vi.fn(),
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
const poll = vi.hoisted(() => ({ ms: 0, tick: () => {} }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));
// The real one reads on mount and then on an interval. Kept honest about the first read — it is
// what puts the board on screen — and silent afterwards, so the tests fire each further read
// themselves rather than racing a timer
vi.mock("@/hooks/use-poll-while-visible", async () => {
  const { useEffect } = await import("react");
  return {
    usePollWhileVisible: (callback: () => void, ms: number) => {
      poll.ms = ms;
      poll.tick = callback;
      useEffect(() => {
        callback();
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);
    },
  };
});
const signal = vi.hoisted(() => ({
  changed: () => {},
  onLive: undefined as ((live: boolean) => void) | undefined,
  subscriptions: 0,
}));
vi.mock("@/lib/board-refresh", () => ({
  subscribeBoardRefresh: (_projectId: string, callback: () => void, { onLive }: { onLive?: (live: boolean) => void } = {}) => {
    Object.assign(signal, { changed: callback, onLive });
    ++signal.subscriptions;
    return () => void --signal.subscriptions;
  },
}));

const PROJECT = { _id: "p1", key: "BP", name: "Board", columns: [], categories: [] };
const task = (id: string, order: number, status = "todo") => ({
  _id: id,
  taskNumber: Number(id.slice(1)),
  title: id,
  status,
  order,
  project: "p1",
});

/** Resolves when the test says so, which is how a read is held in flight */
function held<T>(): { promise: Promise<T>; release: (value: T) => void } {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

let board: ReturnType<typeof useProjectBoard>;

let probeScope: string | null = "all";
let probeWindow = false;
let rerenderProbe: () => void = () => {};

function Probe() {
  board = useProjectBoard("p1", probeScope, { windowDone: probeWindow });
  return <span data-testid="order">{board.tasks.map((t) => `${t._id}:${t.order}`).join(",")}</span>;
}

function taskReads() {
  return api.get.mock.calls.filter((call: unknown[]) => String(call[0]).includes("/tasks")).length;
}

function orderOnScreen() {
  return screen.getByTestId("order").textContent;
}

beforeEach(() => {
  vi.clearAllMocks();
  forgetBoards();
  // Module-level, so a test that renders <Probe /> without mounted()/mountedScoped() would
  // otherwise inherit the previous test's scope
  probeScope = "all";
  probeWindow = false;
  localStorage.clear();
  api.get.mockImplementation(defaultGet);
  api.put.mockResolvedValue({});
});

function defaultGet(path: string) {
  if (path.endsWith("/tasks?view=board")) return Promise.resolve([task("t1", 0), task("t2", 1)]);
  if (path.endsWith("/sprints")) return Promise.resolve([]);
  return Promise.resolve(PROJECT);
}
afterEach(cleanup);

/** The board filtered to one sprint, which is where an optimistic move is visible */
async function mountedScoped(sprint: string) {
  probeScope = sprint;
  api.get.mockImplementation((path: string) => {
    if (path.includes("/tasks")) return Promise.resolve([task("t1", 0), task("t2", 1)]);
    if (path.endsWith("/sprints")) return Promise.resolve([{ _id: sprint, name: "Sprint one" }]);
    return Promise.resolve(PROJECT);
  });
  const { rerender } = render(<Probe />);
  rerenderProbe = () => rerender(<Probe />);
  await waitFor(() => expect(orderOnScreen()).toBe("t1:0,t2:1"));
}

async function mounted() {
  probeScope = "all";
  render(<Probe />);
  await waitFor(() => expect(orderOnScreen()).toBe("t1:0,t2:1"));
}

describe("a read already in flight when a write starts", () => {
  it("does not put a reorder back the way it was", async () => {
    await mounted();

    // A poll goes out, and is still on the wire when the drop lands
    const poll = held<unknown>();
    api.get.mockImplementation((path: string) => {
      if (path.endsWith("/tasks?view=board")) return poll.promise;
      if (path.endsWith("/sprints")) return Promise.resolve([]);
      return Promise.resolve(PROJECT);
    });
    let reading!: Promise<void>;
    act(() => {
      reading = board.reload();
    });

    await act(async () => {
      await board.handleReorder(["t2", "t1"]);
    });
    expect(orderOnScreen()).toBe("t1:1,t2:0");

    // The read answers with what the server held before the drop
    await act(async () => {
      poll.release([task("t1", 0), task("t2", 1)]);
      await reading;
    });

    expect(orderOnScreen(), "the drop stands").toBe("t1:1,t2:0");
  });

  // A read issued *while* the write is on the wire is as blind to it as one issued before, and
  // it was the half the first fix left open
  it("does not put a reorder back when the read started during the write", async () => {
    await mounted();

    const write = held<unknown>();
    api.put.mockImplementation(() => write.promise);
    let writing!: Promise<void>;
    act(() => {
      writing = board.handleReorder(["t2", "t1"]);
    });

    // The poll goes out now, with the write still on the wire, and is answered with what the
    // server held before it committed
    const poll = held<unknown>();
    api.get.mockImplementation((path: string) => {
      if (path.endsWith("/tasks?view=board")) return poll.promise;
      if (path.endsWith("/sprints")) return Promise.resolve([]);
      return Promise.resolve(PROJECT);
    });
    let reading!: Promise<void>;
    act(() => {
      reading = board.reload();
    });

    await act(async () => {
      write.release({});
      await writing;
    });
    await act(async () => {
      poll.release([task("t1", 0), task("t2", 1)]);
      await reading;
    });

    expect(orderOnScreen(), "the drop stands").toBe("t1:1,t2:0");
  });

  it("does not undo an assignee set while a read was in flight", async () => {
    await mounted();

    const poll = held<unknown>();
    api.get.mockImplementation((path: string) => {
      if (path.endsWith("/tasks?view=board")) return poll.promise;
      if (path.endsWith("/sprints")) return Promise.resolve([]);
      return Promise.resolve(PROJECT);
    });
    let reading!: Promise<void>;
    act(() => {
      reading = board.reload();
    });

    api.put.mockResolvedValue({ _id: "t1", assignee: { _id: "u1", username: "rafal" } });
    await act(async () => {
      await board.handleAssigneeChange("t1", "rafal");
    });

    await act(async () => {
      poll.release([task("t1", 0), task("t2", 1)]);
      await reading;
    });

    expect(
      (board.tasks.find((t) => t._id === "t1")!.assignee as { username: string } | null)?.username
    ).toBe("rafal");
  });

  // The control: a read that overtook nothing is the board's only source of other people's work
  it("still applies a read that no write overtook", async () => {
    await mounted();

    api.get.mockImplementation((path: string) => {
      if (path.endsWith("/tasks?view=board")) return Promise.resolve([task("t1", 5), task("t2", 6)]);
      if (path.endsWith("/sprints")) return Promise.resolve([]);
      return Promise.resolve(PROJECT);
    });

    await act(async () => {
      await board.reload();
    });

    expect(orderOnScreen()).toBe("t1:5,t2:6");
  });
});

describe("what a status write paints", () => {
  it("shows what the server holds, not what was asked for", async () => {
    await mounted();
    // Somebody else's move won the race; the loser is told the truth
    api.patch.mockResolvedValue({ ...task("t1", 0, "shipped") });

    await act(async () => {
      await board.handleStatusChange("t1", "blocked");
    });

    expect(board.tasks.find((t) => t._id === "t1")!.status).toBe("shipped");
  });

  it("keeps what only the board knows about the row", async () => {
    await mounted();
    // What a write answers with is not what the list answers with: `changeStatus` populates fewer
    // paths, and `relatedFrom` is computed on the client and never sent at all
    api.patch.mockResolvedValue({ _id: "t1", status: "shipped" });

    await act(async () => {
      await board.handleStatusChange("t1", "blocked");
    });

    const row = board.tasks.find((t) => t._id === "t1")!;
    expect(row.status).toBe("shipped");
    expect(row.title, "the row keeps the fields the answer did not mention").toBe("t1");
  });
});

/**
 * BP-588. The board's "do it anyway" confirmations closed themselves on the click and let the write
 * run behind an empty board — no busy state, and a failure toast arriving over nothing. They were
 * also never given `loading`, so there was no busy state to lose in the first place.
 */
describe("a force that is still running", () => {
  it("keeps the move's dialog open and says it is working", async () => {
    await mounted();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    let forcing!: Promise<void>;
    // Parked the way a 409 does it, rather than by writing to the returned object
    api.patch.mockRejectedValueOnce({
      status: 409,
      body: { runConflict: { workerName: "mac", phase: "agent" } },
    });
    await act(async () => {
      await board.handleStatusChange("t1", "blocked");
    });
    expect(board.moveQuestions.question, "the refusal parked it").not.toBeNull();

    api.patch.mockReturnValueOnce(held);
    act(() => {
      forcing = board.moveQuestions.answer({ force: true });
    });

    expect(board.moveQuestions.sending, "the dialog can say it is working").toBe(true);
    expect(board.moveQuestions.question, "and it is still on screen").not.toBeNull();

    await act(async () => {
      release();
      await forcing;
    });

    expect(board.moveQuestions.sending).toBe(false);
    expect(board.moveQuestions.question, "and goes when there is an answer").toBeNull();
  });

  it("lets go of the flag even when the write fails", async () => {
    await mounted();
    api.patch.mockRejectedValueOnce({
      status: 409,
      body: { runConflict: { workerName: "mac", phase: "agent" } },
    });
    await act(async () => {
      await board.handleStatusChange("t1", "blocked");
    });

    api.patch.mockRejectedValueOnce(new Error("the worker would not let go"));
    await act(async () => {
      await board.moveQuestions.answer({ force: true });
    });

    expect(board.moveQuestions.sending).toBe(false);
    expect(board.moveQuestions.question).toBeNull();
  });
});

/**
 * BP-557. `applySprintChange` filters a task out of a scoped board, so applying it before the
 * server agreed made the card vanish and come back a round trip later when the PUT failed. Free on
 * an unscoped board, where the row stays and only its badge changes; the whole screen on a scoped
 * one.
 */
describe("moving a task to another sprint", () => {
  it("waits for the server before taking the card off a scoped board", async () => {
    await mountedScoped("s1");
    let release!: (value: unknown) => void;
    api.put.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      })
    );

    let moving!: Promise<void>;
    act(() => {
      moving = board.handleRowSprintChange("t1", "s2");
    });

    expect(board.tasks.map((t) => t._id), "still on screen while the write is out").toContain("t1");

    await act(async () => {
      release({});
      await moving;
    });

    expect(board.tasks.map((t) => t._id), "and gone once the server agreed").not.toContain("t1");
  });

  it("leaves the card where it is when the write fails", async () => {
    await mountedScoped("s1");
    api.put.mockRejectedValue(new Error("network"));
    const readsBefore = taskReads();

    await act(async () => {
      await board.handleRowSprintChange("t1", "s2");
    });

    expect(board.tasks.map((t) => t._id), "no flicker to undo").toContain("t1");
    // The card being there at the end is also what the old code produced: it removed the row,
    // then re-read the list, and the re-read put it back within the same act(). What separates
    // "never left" from "left and came back" is that no second read was needed.
    expect(taskReads() - readsBefore, "nothing to re-read, because nothing was removed").toBe(0);
  });

  it("re-reads rather than removing a card when the filter moved under the write", async () => {
    await mountedScoped("s1");
    const put = held<unknown>();
    api.put.mockReturnValue(put.promise);

    let moving!: Promise<void>;
    act(() => {
      moving = board.handleRowSprintChange("t1", "s2");
    });

    // The reader widens the board while the PUT is out. `applySprintChange` still filters
    // against "s1", so applying it now would drop a task the unscoped board must show.
    probeScope = "all";
    await act(async () => {
      rerenderProbe();
    });
    const readsBefore = taskReads();

    await act(async () => {
      put.release({});
      await moving;
    });

    expect(board.tasks.map((t) => t._id), "still on the board it now belongs to").toContain("t1");
    expect(taskReads() - readsBefore, "the server is asked instead").toBe(1);
    // …and asked for the board the reader is now looking at. `loadData` closes over the scope of
    // the render that built it, so the one this handler captured still names "s1" and would
    // answer with the old board — a spinner until the next poll.
    expect(api.get, "the re-read names the new scope").toHaveBeenCalledWith(
      "/api/projects/p1/tasks?view=board",
      expect.anything()
    );
  });

  it("a slower answer cannot undo a move made after it", async () => {
    await mountedScoped("s1");
    const first = held<unknown>();
    api.put.mockReturnValueOnce(first.promise);
    api.put.mockResolvedValue({});

    let leaving!: Promise<void>;
    act(() => {
      leaving = board.handleRowSprintChange("t1", "s2");
    });
    // Moved straight back before the first write is answered: this one stays on the board, so it
    // applies at once and there is nothing left for the first answer to do.
    await act(async () => {
      await board.handleRowSprintChange("t1", "s1");
    });

    await act(async () => {
      first.release({});
      await leaving;
    });

    expect(board.tasks.map((t) => t._id), "the later move is the one that counts").toContain("t1");
    expect(board.tasks.find((t) => t._id === "t1")!.sprint, "and with the sprint it was moved to").toBe("s1");
  });

  // The bulk toolbar and the row picker are on the same screen and write the same field, so a
  // guard only the row path carries is a guard the reader can walk around.
  it("a slower row answer cannot undo a bulk move made after it", async () => {
    await mountedScoped("s1");
    const first = held<unknown>();
    api.put.mockReturnValueOnce(first.promise);
    api.put.mockResolvedValue({});

    let leaving!: Promise<void>;
    act(() => {
      leaving = board.handleRowSprintChange("t1", "s2");
    });
    await act(async () => {
      board.setSelectedTasks(new Set(["t1"]));
    });
    await act(async () => {
      await board.handleBulkSprint("s1");
    });

    await act(async () => {
      first.release({});
      await leaving;
    });

    expect(board.tasks.map((t) => t._id), "the bulk move is the newer one").toContain("t1");
  });

  it("a bulk move re-reads rather than removing when the filter moved under it", async () => {
    await mountedScoped("s1");
    const put = held<unknown>();
    api.put.mockReturnValue(put.promise);

    await act(async () => {
      board.setSelectedTasks(new Set(["t1"]));
    });
    let moving!: Promise<void>;
    act(() => {
      moving = board.handleBulkSprint("s2");
    });

    probeScope = "all";
    await act(async () => {
      rerenderProbe();
    });
    const readsBefore = taskReads();

    await act(async () => {
      put.release({});
      await moving;
    });

    expect(board.tasks.map((t) => t._id), "still on the board it now belongs to").toContain("t1");
    expect(taskReads() - readsBefore, "the server is asked instead").toBe(1);
    expect(api.get, "the re-read names the new scope").toHaveBeenCalledWith("/api/projects/p1/tasks?view=board", expect.anything());
  });

  // The control: an unscoped board still paints immediately, because being wrong is invisible there
  it("applies at once when the card is not going anywhere", async () => {
    await mounted();
    let release!: (value: unknown) => void;
    api.put.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      })
    );

    act(() => {
      board.handleRowSprintChange("t1", "s2");
    });

    expect(board.tasks.find((t) => t._id === "t1")!.sprint).toBe("s2");
    await act(async () => release({}));
  });
});

describe("a board that refuses the reader", () => {
  const refused = () => Object.assign(new Error("Forbidden"), { status: 403 });

  it("reports the refusal and toasts nothing, since the page says it in place of the board", async () => {
    api.get.mockRejectedValue(refused());
    render(<Probe />);

    await waitFor(() => expect(board.loadError).toBe(true));
    expect(board.loadFailure).toMatchObject({ status: 403 });
    expect(toast).not.toHaveBeenCalled();
  });

  it("takes a board already on screen away when access goes, so nothing on it can be edited", async () => {
    await mounted();
    expect(board.project).not.toBeNull();

    api.get.mockRejectedValue(refused());
    await act(async () => {
      await board.reload();
    });

    expect(board.project).toBeNull();
    expect(board.tasks).toEqual([]);
    expect(board.loadFailure).toMatchObject({ status: 403 });
    expect(toast).not.toHaveBeenCalled();
  });

  it("asks a refusing board again less often, and puts it back when access returns", async () => {
    api.get.mockRejectedValue(refused());
    render(<Probe />);
    await waitFor(() => expect(board.loadError).toBe(true));
    expect(poll.ms).toBe(60_000);

    api.get.mockImplementation(defaultGet);
    await act(async () => {
      await board.reload();
    });

    expect(board.loadError).toBe(false);
    expect(board.project).not.toBeNull();
    expect(poll.ms).toBe(10_000);
  });

  it("still reports an outage the way it always has, and keeps the board", async () => {
    await mounted();

    api.get.mockRejectedValue(Object.assign(new Error("boom"), { status: 500 }));
    await act(async () => {
      await board.reload();
    });

    expect(toast).toHaveBeenCalledWith("Failed to load board data", "error");
    expect(board.project).not.toBeNull();
  });
});

describe("a child moving out from under an epic's progress", () => {
  const parent = { _id: "e1", taskNumber: 1, title: "Epic", status: "todo" };
  let progress: { total: number; done: number; byStatus: Record<string, number> } = { total: 2, done: 0, byStatus: { todo: 2 } };

  function epicBoard() {
    api.get.mockImplementation((path: string) => {
      if (path.endsWith("/tasks?view=board"))
        return Promise.resolve([
          { ...task("e1", 0), progress },
          { ...task("t2", 1), parent },
          { ...task("t3", 2), parent },
          task("t4", 3),
        ]);
      if (path.endsWith("/sprints")) return Promise.resolve([]);
      return Promise.resolve(PROJECT);
    });
  }
  const epicDone = () => board.tasks.find((t) => t._id === "e1")?.progress?.done;

  async function mountedEpic() {
    progress = { total: 2, done: 0, byStatus: { todo: 2 } };
    epicBoard();
    probeScope = "all";
    render(<Probe />);
    await waitFor(() => expect(epicDone()).toBe(0));
    api.patch.mockImplementation((path: string) => Promise.resolve({ _id: path.split("/").at(-2), status: "done" }));
    api.put.mockResolvedValue({ status: "done" });
  }

  it("reads the board again after a status change, which is the only way the count comes back", async () => {
    await mountedEpic();
    progress = { total: 2, done: 1, byStatus: { todo: 1, done: 1 } };
    const reads = taskReads();

    await act(async () => {
      await board.handleStatusChange("t2", "done");
    });

    await waitFor(() => expect(epicDone()).toBe(1));
    expect(taskReads()).toBe(reads + 1);
  });

  it("does the same after a drop into another column", async () => {
    await mountedEpic();
    progress = { total: 2, done: 1, byStatus: { todo: 1, done: 1 } };

    await act(async () => {
      await board.handleTaskDrop("t2", "done", 0);
    });

    await waitFor(() => expect(epicDone()).toBe(1));
  });

  it("does the same after a bulk move", async () => {
    await mountedEpic();
    progress = { total: 2, done: 2, byStatus: { done: 2 } };
    act(() => board.setSelectedTasks(new Set(["t2", "t3"])));

    await act(async () => {
      await board.handleBulkMove("done");
    });

    await waitFor(() => expect(epicDone()).toBe(2));
  });

  // The control: the other writes, and a task with no parent, cost no extra read
  it("reads nothing more for a task that is nobody's child, nor for a reorder inside a column", async () => {
    await mountedEpic();
    const reads = taskReads();

    await act(async () => {
      await board.handleStatusChange("t4", "done");
    });
    await act(async () => {
      await board.handleTaskDrop("t2", "todo", 0);
    });

    expect(taskReads()).toBe(reads);
  });
});

describe("what a task waits for, after a change made here (BP-1247)", () => {
  const since = "2027-01-01T10:00:00.000Z";
  const waiting = () => ({ ...task("t1", 0), waitingFor: { reason: "handover", since } });
  const first = () => board.tasks.find((t) => t._id === "t1")!;

  async function mountedWaiting(row: object = waiting()) {
    api.get.mockImplementation((path: string) => {
      if (path.endsWith("/tasks?view=board")) return Promise.resolve([row, task("t2", 1)]);
      return Promise.resolve(/\/sprints$|assignable/.test(path) ? [] : PROJECT);
    });
    probeScope = "all";
    render(<Probe />);
    await waitFor(() => expect(board.tasks).toHaveLength(2));
  }
  const answering = (row: object) => {
    const read = held<unknown[]>();
    api.get.mockImplementation((path: string) => {
      if (path.endsWith("/tasks?view=board")) return read.promise;
      return Promise.resolve(path.endsWith("/sprints") ? [] : PROJECT);
    });
    return async () => act(async () => read.release([row, task("t2", 1)]));
  };

  it("keeps a reassigned hand-over until the server has answered, and asks it at once", async () => {
    await mountedWaiting();
    const reads = taskReads();
    const answer = answering(task("t1", 0));
    api.put.mockResolvedValue({ assignee: { _id: "u2", username: "ann" } });

    await act(async () => void (await board.handleAssigneeChange("t1", "ann")));
    expect(first()).toMatchObject({ assignee: { username: "ann" }, waitingFor: { reason: "handover" } });
    expect(taskReads()).toBe(reads + 1);

    await answer();
    expect(first().waitingFor).toBeUndefined();
  });

  it("keeps the time a reassigned task entered its column, at no extra read", async () => {
    await mountedWaiting({ ...task("t1", 0), activeSince: since });
    const reads = taskReads();
    api.put.mockResolvedValue({ assignee: null });
    await act(async () => void (await board.handleAssigneeChange("t1", "")));
    expect(first().activeSince).toBe(since);
    expect(taskReads()).toBe(reads);
  });

  it.each([
    ["a new status", () => board.handleStatusChange("t1", "in_progress")],
    ["a drop", () => board.handleTaskDrop("t1", "in_progress", 0)],
    ["a bulk move", () => board.handleBulkMove("in_progress")],
  ])("drops what the old column said after %s, and asks for what the new one says", async (_name, move) => {
    await mountedWaiting();
    act(() => board.setSelectedTasks(new Set(["t1"])));
    const reads = taskReads();
    const answer = answering({ ...task("t1", 0, "in_progress"), activeSince: since });
    api.patch.mockResolvedValue({ status: "in_progress" });
    api.put.mockResolvedValue({ status: "in_progress" });

    await act(async () => void (await move()));
    expect(first()).toMatchObject({ status: "in_progress", waitingFor: undefined });
    expect(taskReads()).toBe(reads + 1);
    await answer();
    expect(first().activeSince).toBe(since);
  });

  const ann = { _id: "u2", username: "ann", fullName: "Ann" };
  it.each([
    ["a new status", { assignee: ann }, () => board.handleStatusChange("t1", "in_progress")],
    ["a drop", { assignee: ann }, () => board.handleTaskDrop("t1", "in_progress", 0)],
    ["a bulk move", { assignee: ann }, () => board.handleBulkMove("in_progress")],
    ["a first assignee", { status: "in_progress" }, () => board.handleAssigneeChange("t1", "ann")],
  ])("asks at once since when a person has a task after %s", async (_name, over, change) => {
    await mountedWaiting({ ...task("t1", 0), ...over });
    act(() => board.setSelectedTasks(new Set(["t1"])));
    const reads = taskReads();
    const answer = answering({ ...task("t1", 0, "in_progress"), assignee: ann, activeSince: since });
    api.patch.mockResolvedValue({ status: "in_progress" });
    api.put.mockResolvedValue({ status: "in_progress", assignee: ann });

    await act(async () => void (await change()));
    expect(taskReads()).toBe(reads + 1);
    await answer();
    expect(first().activeSince).toBe(since);
  });

  it.each([
    ["asks at once after a drop into another person's row", { groupBy: "assignee", key: "v:ann", label: "Ann" }, { assignee: ann }, 1],
    ["asks nothing after a drop into another priority's row", { groupBy: "priority", key: "v:high", label: "High" }, { priority: "high" }, 0],
  ] as const)("%s, and keeps the hand-over until the answer", async (_name, lane, written, extra) => {
    await mountedWaiting({ ...waiting(), priority: "low", assignee: null });
    const reads = taskReads();
    api.put.mockResolvedValue({ status: "todo", ...written });
    await act(async () => void (await board.handleTaskDrop("t1", "todo", 0, lane)));
    expect(api.put).toHaveBeenLastCalledWith(expect.stringMatching(/t1$/), expect.objectContaining({ [lane.groupBy]: lane.key.slice(2) }));
    expect(first().waitingFor).toEqual({ reason: "handover", since });
    expect(taskReads()).toBe(reads + extra);
  });

  it("keeps it all when a card is put back into its own column", async () => {
    await mountedWaiting();
    const reads = taskReads();
    const write = held<unknown>();
    api.put.mockReturnValue(write.promise);
    let dropped: Promise<void>;
    act(() => void (dropped = board.handleTaskDrop("t1", "todo", 2)));
    expect(first().waitingFor).toEqual({ reason: "handover", since });
    await act(async () => {
      write.release({ status: "todo", order: 2 });
      await dropped;
    });
    expect(first().waitingFor).toEqual({ reason: "handover", since });
    expect(taskReads()).toBe(reads);
  });
});

describe("archiving or restoring a child under an epic's progress", () => {
  const parent = { _id: "e1", taskNumber: 1, title: "Epic", status: "todo" };
  let progress: { total: number; done: number; byStatus: Record<string, number> } = { total: 2, done: 0, byStatus: { todo: 2 } };

  async function mountedEpic() {
    progress = { total: 2, done: 0, byStatus: { todo: 2 } };
    api.get.mockImplementation((path: string) => {
      if (path.includes("/tasks"))
        return Promise.resolve([
          { ...task("e1", 0), progress },
          { ...task("t2", 1), parent },
          { ...task("t3", 2), parent },
          task("t4", 3),
        ]);
      if (path.endsWith("/sprints")) return Promise.resolve([]);
      return Promise.resolve(PROJECT);
    });
    probeScope = "all";
    render(<Probe />);
    await waitFor(() => expect(board.tasks.find((t) => t._id === "e1")?.progress?.total).toBe(2));
    api.post.mockResolvedValue({ archivedAt: "2026-10-05T10:00:00.000Z" });
    api.del.mockResolvedValue({});
  }
  const epicTotal = () => board.tasks.find((t) => t._id === "e1")?.progress?.total;

  it("reads the board again after one child is archived", async () => {
    await mountedEpic();
    progress = { total: 1, done: 0, byStatus: { todo: 1 } };
    const reads = taskReads();

    await act(async () => {
      await board.handleContextArchive("t2");
    });

    await waitFor(() => expect(epicTotal()).toBe(1));
    expect(taskReads()).toBe(reads + 1);
  });

  it("reads the board again after a bulk archive that holds a child", async () => {
    await mountedEpic();
    progress = { total: 0, done: 0, byStatus: {} };
    act(() => board.setSelectedTasks(new Set(["t2", "t3"])));

    await act(async () => {
      await board.handleBulkArchive();
    });

    await waitFor(() => expect(epicTotal()).toBe(0));
  });

  it("reads the board again after a child is restored", async () => {
    await mountedEpic();
    act(() => board.setShowArchived(true));
    await act(async () => {
      await board.reload();
    });
    expect(api.get).toHaveBeenCalledWith(expect.stringContaining("archived=include"), expect.anything());
    const reads = taskReads();

    await act(async () => {
      await board.handleContextRestore("t2");
    });

    await waitFor(() => expect(taskReads()).toBe(reads + 1));
  });

  it("reads nothing more for an archived task that is nobody's child", async () => {
    await mountedEpic();
    const reads = taskReads();

    await act(async () => {
      await board.handleContextArchive("t4");
    });

    expect(taskReads()).toBe(reads);
  });
});

describe("turning Show archived off", () => {
  it("takes archived cards off the screen before the refetch lands", async () => {
    api.get.mockImplementation((path: string) => {
      if (path.includes("/tasks")) {
        return Promise.resolve([task("t1", 0), { ...task("t2", 1), archivedAt: "2026-10-05T10:00:00.000Z" }]);
      }
      if (path.endsWith("/sprints")) return Promise.resolve([]);
      return Promise.resolve(PROJECT);
    });
    probeScope = "all";
    render(<Probe />);
    await waitFor(() => expect(orderOnScreen()).toBe("t1:0"));
    act(() => board.setShowArchived(true));
    await act(async () => {
      await board.reload();
    });
    expect(orderOnScreen()).toBe("t1:0,t2:1");

    const refetch = held<unknown[]>();
    api.get.mockImplementation((path: string) =>
      path.includes("/tasks") ? refetch.promise : Promise.resolve(path.endsWith("/sprints") ? [] : PROJECT)
    );
    act(() => board.setShowArchived(false));

    expect(orderOnScreen()).toBe("t1:0");
  });
});

describe("a drop into another row of the board", () => {
  const lane = (key: string, groupBy: "priority" | "assignee" | "category" = "priority", label = key) => ({ groupBy, key, label });
  const person = (username: string) => ({ _id: `u-${username}`, username, fullName: `${username[0].toUpperCase()}${username.slice(1)} Builder` });
  const laneTasks = [
    { ...task("t1", 0, "todo"), priority: "medium", category: "bug", assignee: null },
    { ...task("t2", 5, "todo"), priority: "urgent", category: "bug", assignee: person("ann") },
    { ...task("t3", 3, "in_progress"), priority: "medium", category: "bug", assignee: null },
    { ...task("t4", 9, "todo"), priority: "urgent", category: "bug", assignee: person("ann") },
  ];

  async function mountedLanes(patch: Record<string, object> = {}) {
    api.get.mockImplementation((path: string) => {
      if (path.endsWith("/tasks?view=board")) return Promise.resolve(laneTasks.map((t) => ({ ...t, ...patch[t._id] })));
      if (path.endsWith("/sprints")) return Promise.resolve([]);
      if (path.endsWith("/assignable-users")) return Promise.resolve([person("bob"), person("cy")]);
      return Promise.resolve(PROJECT);
    });
    probeScope = "all";
    render(<Probe />);
    await waitFor(() => expect(board.tasks).toHaveLength(4));
    await waitFor(() => expect(board.assignableUsers).toHaveLength(2));
    api.put.mockResolvedValue({});
  }

  const sent = () => api.put.mock.calls.at(-1)![1];
  const find = (id: string) => board.tasks.find((t) => t._id === id)!;

  it("gives the task the row's value with the status and the order, in one request", async () => {
    await mountedLanes();

    await act(async () => {
      await board.handleTaskDrop("t3", "todo", 0, lane("v:urgent"));
    });

    expect(api.put).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual({ order: 4, status: "todo", priority: "urgent" });
    expect(find("t3")).toMatchObject({ status: "todo", priority: "urgent", order: 4 });
  });

  it("places it among the row's own neighbours, not the whole column's", async () => {
    await mountedLanes();

    await act(async () => {
      await board.handleTaskDrop("t3", "todo", 1, lane("v:medium"));
    });

    // The medium row's only task in "todo" is t1 at 0; the column also holds t4 at 9
    expect(sent().order).toBe(1);
  });

  it("sends no field for a drop in the row the task is already in, and no status within its column", async () => {
    await mountedLanes();

    await act(async () => {
      await board.handleTaskDrop("t1", "todo", 0, lane("v:medium"));
    });

    expect(sent()).toEqual({ order: expect.any(Number) });
  });

  it("clears the assignee for the Unassigned row, and names the person for theirs, with a user object on screen at once", async () => {
    await mountedLanes();
    api.put.mockImplementation(() => new Promise(() => {}));

    act(() => {
      void board.handleTaskDrop("t2", "todo", 0, lane("@none", "assignee"));
    });
    expect(sent()).toMatchObject({ assignee: null });
    expect(find("t2").assignee).toBeNull();

    act(() => {
      void board.handleTaskDrop("t1", "todo", 0, lane("v:bob", "assignee"));
    });
    expect(sent()).toMatchObject({ assignee: "bob" });
    expect(find("t1").assignee).toMatchObject({ _id: "u-bob", username: "bob", fullName: "Bob Builder" });

    // Somebody the roster leaves out, a machine say, is found on another task
    act(() => {
      void board.handleTaskDrop("t1", "todo", 0, lane("v:ann", "assignee"));
    });
    expect(find("t1").assignee).toMatchObject({ _id: "u-ann", fullName: "Ann Builder" });

    // And, with nobody to be found, still a user object the card can be drawn with
    act(() => {
      void board.handleTaskDrop("t1", "todo", 0, lane("v:dan", "assignee"));
    });
    expect(find("t1").assignee).toMatchObject({ username: "dan" });
  });

  it("does nothing for a row that has no value to give, and says so, instead of moving the card to a place worked out among another row's", async () => {
    await mountedLanes();

    await act(async () => {
      await board.handleTaskDrop("t3", "todo", 0, lane("@none", "category", "No category"));
    });

    expect(api.put).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("No category"), "error");
    expect(find("t3")).toMatchObject({ status: "in_progress", order: 3 });
  });

  it("sets a real category", async () => {
    await mountedLanes();

    await act(async () => {
      await board.handleTaskDrop("t3", "todo", 0, lane("v:doc", "category"));
    });
    expect(sent()).toMatchObject({ category: "doc" });
  });

  it("will not hand a task a worker is running to somebody else by a drag, but moves its priority", async () => {
    await mountedLanes({ t3: { execution: { workerId: "w1", workerName: "mac" } } });

    await act(async () => {
      await board.handleTaskDrop("t3", "in_progress", 0, lane("v:bob", "assignee"));
    });
    expect(api.put).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("change its assignee from the task"), "error");

    await act(async () => {
      await board.handleTaskDrop("t3", "in_progress", 0, lane("v:urgent"));
    });
    expect(sent()).toMatchObject({ priority: "urgent" });
  });

  it("passes on the reason the server gives for refusing a row's value", async () => {
    await mountedLanes();
    api.put.mockRejectedValue(Object.assign(new Error("bob is deactivated"), { status: 400, body: { error: "bob is deactivated" } }));

    await act(async () => {
      await board.handleTaskDrop("t3", "todo", 0, lane("v:bob", "assignee"));
    });

    expect(toast).toHaveBeenCalledWith("Failed to move task: bob is deactivated", "error");
  });

  it("keeps the plain message for a refusal of an ordinary move", async () => {
    await mountedLanes();
    api.put.mockRejectedValue(Object.assign(new Error("x"), { status: 500, body: { error: "boom" } }));

    await act(async () => {
      await board.handleTaskDrop("t3", "todo", 0);
    });

    expect(toast).toHaveBeenCalledWith("Failed to move task", "error");
  });

  it("puts everything back from the server when the write is refused, and says so", async () => {
    await mountedLanes();
    api.put.mockRejectedValue(Object.assign(new Error("no"), { status: 500 }));
    const reads = taskReads();

    await act(async () => {
      await board.handleTaskDrop("t3", "todo", 0, lane("v:urgent"));
    });

    expect(toast).toHaveBeenCalledWith("Failed to move task", "error");
    await waitFor(() => expect(taskReads()).toBe(reads + 1));
  });

  it("asks before taking a held task, and retries the whole body with force", async () => {
    await mountedLanes();
    const conflict = { workerName: "mac", phase: "agent" };
    api.put.mockRejectedValueOnce(Object.assign(new Error("held"), { status: 409, body: { runConflict: conflict } }));

    await act(async () => {
      await board.handleTaskDrop("t3", "todo", 0, lane("v:urgent"));
    });
    expect(board.moveQuestions.question).not.toBeNull();

    api.put.mockResolvedValue({});
    await act(async () => {
      await board.moveQuestions.answer({ force: true });
    });
    expect(sent()).toEqual({ order: 4, status: "todo", priority: "urgent", force: true });
  });
});

describe("done tasks held back from the board (BP-1163)", () => {
  let windowed: ReturnType<typeof useProjectBoard>;

  function WindowedProbe() {
    windowed = useProjectBoard("p1", "all", { windowDone: true });
    return null;
  }

  beforeEach(() => {
    localStorage.removeItem("view-mode:p1");
    api.get.mockImplementation((path: string) => {
      if (path.includes("/tasks?doneWindow=board&view=board")) {
        return Promise.resolve({ tasks: [task("t1", 0)], olderDone: 37, doneWindowDays: 14 });
      }
      if (path.includes("/tasks")) return Promise.resolve([task("t1", 0), task("t2", 1, "done")]);
      if (path.endsWith("/sprints")) return Promise.resolve([]);
      return Promise.resolve({ ...PROJECT, doneWindowDays: 14 });
    });
  });

  it("asks the server for the board's window, and says how many done tasks it left out", async () => {
    render(<WindowedProbe />);

    await waitFor(() => expect(windowed.doneWindow).toEqual({ days: 14, hidden: 37, showingAll: false }));
    expect(api.get).toHaveBeenCalledWith("/api/projects/p1/tasks?doneWindow=board&view=board", expect.anything());
    expect(windowed.tasks.map((t) => t._id)).toEqual(["t1"]);
  });

  it("loads every done task once asked to, and offers the window back", async () => {
    render(<WindowedProbe />);
    await waitFor(() => expect(windowed.doneWindow?.hidden).toBe(37));

    act(() => windowed.toggleOlderDone!());
    await act(async () => {
      await windowed.reload();
    });

    expect(api.get).toHaveBeenCalledWith("/api/projects/p1/tasks?view=board", expect.anything());
    expect(windowed.tasks.map((t) => t._id)).toEqual(["t1", "t2"]);
    expect(windowed.doneWindow).toEqual({ days: 14, hidden: 0, showingAll: true });
  });

  it("asks for every task in the list view", async () => {
    localStorage.setItem("view-mode:p1", "list");
    render(<WindowedProbe />);

    await waitFor(() => expect(windowed.tasks).toHaveLength(2));
    expect(api.get).not.toHaveBeenCalledWith(expect.stringContaining("doneWindow"));
    expect(windowed.doneWindow).toBeNull();
  });
});

const settled = () => act(async () => {});

describe("a poll while a load is still on its way (BP-1229)", () => {
  function slowTasks() {
    const read = held<unknown>();
    api.get.mockImplementation((path: string) => (path.includes("/tasks") ? read.promise : defaultGet(path)));
    return read;
  }

  it("does not start a second load, and the slow one still puts the board on screen", async () => {
    const read = slowTasks();
    render(<Probe />);
    await settled();

    await act(async () => poll.tick());
    await act(async () => poll.tick());
    expect(taskReads()).toBe(1);
    expect(board.loading).toBe(true);

    await act(async () => read.release([task("t1", 0)]));
    expect(orderOnScreen()).toBe("t1:0");
    expect(board.loading).toBe(false);
  });

  it("polls again once the load has landed, and once one has failed", async () => {
    await mounted();
    const before = taskReads();
    await act(async () => poll.tick());
    expect(taskReads()).toBe(before + 1);

    api.get.mockRejectedValue(new Error("offline"));
    await act(async () => poll.tick());
    api.get.mockImplementation(defaultGet);
    await act(async () => poll.tick());
    expect(taskReads()).toBe(before + 3);
  });

  it("does not wait for a load a write has overtaken, since that one applies nothing", async () => {
    await mounted();
    const read = slowTasks();
    await act(async () => poll.tick());
    const before = taskReads();

    await act(async () => board.handleReorder(["t2", "t1"]));
    api.get.mockImplementation(defaultGet);
    await act(async () => poll.tick());

    expect(taskReads()).toBe(before + 1);
    read.release([]);
  });

  it("does not wait for a load of the scope the reader has left", async () => {
    probeScope = "s1";
    const read = slowTasks();
    const { rerender } = render(<Probe />);
    await settled();

    probeScope = "all";
    rerender(<Probe />);
    api.get.mockImplementation(defaultGet);
    await act(async () => poll.tick());

    expect(orderOnScreen()).toBe("t1:0,t2:1");
    await act(async () => read.release([task("t9", 0)]));
    expect(orderOnScreen(), "the old scope's list landed late").toBe("t1:0,t2:1");
  });

  describe("once a load has been silent for half a minute", () => {
    async function stalled() {
      const reads = [held<unknown>(), held<unknown>()];
      let asked = 0;
      api.get.mockImplementation((path: string) => (path.includes("/tasks") ? reads[asked++].promise : defaultGet(path)));
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      render(<Probe />);
      await settled();
      now.mockReturnValue(1_000_000 + 29_999);
      await act(async () => poll.tick());
      expect(taskReads()).toBe(1);
      now.mockReturnValue(1_000_000 + 30_000);
      await act(async () => poll.tick());
      expect(taskReads()).toBe(2);
      return reads;
    }
    afterEach(() => vi.restoreAllMocks());

    it("sends another, which puts the board on screen if the first never answers", async () => {
      const [, second] = await stalled();
      await act(async () => second.release([task("t1", 0)]));
      expect(orderOnScreen()).toBe("t1:0");
      expect(board.loading).toBe(false);
    });

    it("still takes the first if that lands sooner, and then not the second", async () => {
      const [first, second] = await stalled();
      await act(async () => first.release([task("t1", 0)]));
      expect(orderOnScreen()).toBe("t1:0");
      expect(board.loading).toBe(false);
      await act(async () => second.release([task("t9", 0)]));
      expect(orderOnScreen()).toBe("t1:0");
    });

    it("does not draw an empty board when one is refused and the other finds nothing new", async () => {
      const first = held<unknown>();
      const second = held<unknown>();
      const answers = [first.promise.then(() => Promise.reject(Object.assign(new Error("no"), { status: 403 }))), second.promise];
      await mounted();
      api.get.mockImplementation((path: string) =>
        path.includes("/tasks") ? (answers.shift() ?? new Promise(() => {})) : defaultGet(path)
      );
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      await act(async () => poll.tick());
      now.mockReturnValue(Date.now() + 30_000);
      await act(async () => poll.tick());

      await act(async () => first.release(null));
      await act(async () => second.release(null));

      expect(board.project).toBeNull();
      expect(board.loadFailure).toBeTruthy();
    });

    it("takes neither after a write", async () => {
      const [first, second] = await stalled();
      await act(async () => board.handleReorder(["t2", "t1"]));
      await act(async () => (first.release([task("t9", 0)]), second.release([task("t9", 0)])));
      expect(orderOnScreen()).not.toContain("t9");
    });
  });
});

describe("the server says the board changed (BP-1284)", () => {
  const changed = () => act(async () => signal.changed());
  const isLive = (live: boolean) => act(async () => signal.onLive!(live));
  const holdTasks = () => {
    const read = held<unknown>();
    api.get.mockImplementation((path: string) => (path.includes("/tasks") ? read.promise : defaultGet(path)));
    return read;
  };

  it("reads the board at once", async () => {
    await mounted();
    api.get.mockImplementation((path: string) => (path.includes("/tasks") ? Promise.resolve([task("t9", 0)]) : defaultGet(path)));
    const before = taskReads();
    await changed();
    expect(taskReads()).toBe(before + 1);
    expect(orderOnScreen()).toBe("t9:0");
  });

  it("lets a load under way finish, then reads once more however often it was told", async () => {
    const first = holdTasks();
    render(<Probe />);
    await settled();
    await changed();
    await changed();
    expect(taskReads()).toBe(1);

    api.get.mockImplementation((path: string) => (path.includes("/tasks") ? Promise.resolve([task("t9", 0)]) : defaultGet(path)));
    await act(async () => first.release([task("t1", 0)]));
    expect(taskReads()).toBe(2);
    expect(orderOnScreen()).toBe("t9:0");
  });

  it("reads once more after a load that failed, if it was told of a change meanwhile", async () => {
    const read = Promise.withResolvers<unknown>();
    api.get.mockImplementation((path: string) => (path.includes("/tasks") ? read.promise : defaultGet(path)));
    render(<Probe />);
    await settled();
    await changed();
    await act(async () => read.reject(new Error("offline")));
    expect(taskReads()).toBe(2);
  });

  it("waits for a write under way, so the board is not drawn from before it", async () => {
    await mounted();
    const write = held<unknown>();
    api.put.mockReturnValue(write.promise);
    let moving!: Promise<void>;
    act(() => void (moving = board.handleReorder(["t2", "t1"])));
    const before = taskReads();
    await changed();
    expect(taskReads()).toBe(before);
    expect(orderOnScreen()).toBe("t1:1,t2:0");

    await act(async () => (write.release({}), await moving));
    expect(taskReads()).toBe(before + 1);
  });

  it("asks again for a change whose read a write here overtook", async () => {
    await mounted();
    const read = holdTasks();
    await changed();
    const before = taskReads();
    api.get.mockImplementation(defaultGet);
    await act(async () => board.handleReorder(["t2", "t1"]));
    expect(taskReads()).toBe(before + 1);
    await act(async () => read.release([task("t9", 0)]));
    expect(orderOnScreen()).not.toContain("t9");
  });

  describe("and the poll", () => {
    afterEach(() => vi.restoreAllMocks());

    it("slows to once a minute while the signal comes through, and not before or after", async () => {
      let now = 1_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      await mounted();
      const readsIn = async (seconds: number) => {
        const before = taskReads();
        for (let s = 0; s < seconds; s += 10) {
          now += 10_000;
          await act(async () => poll.tick());
        }
        return taskReads() - before;
      };

      expect(await readsIn(60)).toBe(6);
      await isLive(true);
      expect(await readsIn(120)).toBe(2);
      await isLive(false);
      expect(await readsIn(60)).toBe(6);
    });
  });

  it("is not followed for a board that refuses the reader, until it stops refusing", async () => {
    await mounted();
    expect(signal.onLive).toBeDefined();
    api.get.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403 }));
    await changed();
    expect(board.project).toBeNull();
    expect(signal.onLive).toBeUndefined();

    api.get.mockImplementation(defaultGet);
    await act(async () => board.reload());
    expect(signal.onLive).toBeDefined();
    expect(signal.subscriptions).toBe(1);
  });
});

describe("a board nothing has happened to (BP-1230)", () => {
  type Asked = { ifNoneMatch?: string; onTag?: (tag: string | null) => void };
  const stored = { tag: "v1", tasks: [task("t1", 0), task("t2", 1)] };
  const asked: (string | undefined)[] = [];

  beforeEach(() => {
    asked.length = 0;
    stored.tag = "v1";
    stored.tasks = [task("t1", 0), task("t2", 1)];
    api.get.mockImplementation((path: string, opts?: Asked) => {
      if (!path.includes("/tasks")) return Promise.resolve(path.endsWith("/sprints") ? [] : { ...PROJECT });
      asked.push(opts?.ifNoneMatch);
      if (opts?.ifNoneMatch === stored.tag) return Promise.resolve(null);
      opts?.onTag?.(stored.tag);
      return Promise.resolve(stored.tasks.map((t) => ({ ...t })));
    });
  });

  it("names the list it shows, and keeps the very same board when the server says it is current", async () => {
    await mounted();
    const { tasks, project, sprints } = board;

    await act(async () => poll.tick());

    expect(asked).toEqual([undefined, "v1"]);
    expect(board.tasks).toBe(tasks);
    expect(board.project).toBe(project);
    expect(board.sprints).toBe(sprints);
  });

  it("takes a list that has changed, and names that one next", async () => {
    await mounted();
    stored.tag = "v2";
    stored.tasks = [task("t2", 0), task("t1", 1)];

    await act(async () => poll.tick());
    expect(orderOnScreen()).toBe("t2:0,t1:1");
    await act(async () => poll.tick());
    expect(asked).toEqual([undefined, "v1", "v2"]);
  });

  it("asks for the list itself after a refused reorder, so the row goes back", async () => {
    await mounted();
    api.put.mockRejectedValue(new Error("refused"));

    await act(async () => board.handleReorder(["t2", "t1"]));

    expect(asked).toEqual([undefined, undefined]);
    expect(orderOnScreen()).toBe("t1:0,t2:1");
  });

  it("does not name one scope's list when asking for another", async () => {
    probeScope = "s1";
    const { rerender } = render(<Probe />);
    await settled();
    probeScope = "all";
    rerender(<Probe />);

    await act(async () => poll.tick());

    expect(asked).toEqual([undefined, undefined]);
    expect(board.loadedScope).toBe("all");
  });

  it("is still drawn again within a minute, because ages and overdue marks move on their own", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      await mounted();
      const { tasks } = board;
      now.mockReturnValue(1_000_000 + 49_999);
      await act(async () => poll.tick());
      expect(board.tasks).toBe(tasks);
      now.mockReturnValue(1_000_000 + 50_000);
      await act(async () => poll.tick());
      expect(board.tasks).not.toBe(tasks);
      expect(board.tasks).toEqual(tasks);
    } finally {
      now.mockRestore();
    }
  });

  describe("with a worker's run on it (BP-1313)", () => {
    const run = { workerId: "w1", phase: "agent", startedAt: "2027-01-02T10:00:00.000Z", quiet: false };
    const serve = (readAt: () => string | null, execution: object) =>
      api.get.mockImplementation((path: string, opts?: Asked & { onReadAt?: (at: string | null) => void }) => {
        if (!path.includes("/tasks")) return Promise.resolve(path.endsWith("/sprints") ? [] : { ...PROJECT });
        opts?.onReadAt?.(readAt());
        if (opts?.ifNoneMatch === "v1") return Promise.resolve(null);
        opts?.onTag?.("v1");
        return Promise.resolve([{ ...task("t1", 0), execution }, task("t2", 1)]);
      });

    it("counts ages from the server's time, which moves on while the list stays the same", async () => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      try {
        let readAt = "2027-01-02T10:05:00.000Z";
        serve(() => readAt, run);
        await mounted();
        expect(board.tasks.map((t) => t.asOf)).toEqual([readAt, readAt]);

        readAt = "2027-01-02T10:06:00.000Z";
        now.mockReturnValue(1_000_000 + 60_000);
        await act(async () => poll.tick());
        expect(board.tasks.map((t) => t.asOf)).toEqual([readAt, readAt]);
      } finally {
        now.mockRestore();
      }
    });

    it("goes on counting when the browser's clock is set back three hours", async () => {
      const now = vi.spyOn(Date, "now").mockReturnValue(20_000_000);
      try {
        let readAt = "2027-01-02T10:05:00.000Z";
        serve(() => readAt, run);
        await mounted();

        readAt = "2027-01-02T10:06:00.000Z";
        now.mockReturnValue(20_000_000 - 3 * 60 * 60_000);
        await act(async () => poll.tick());
        expect(board.tasks.map((t) => t.asOf)).toEqual([readAt, readAt]);
      } finally {
        now.mockRestore();
      }
    });

    it("leaves the last server time behind when an older server answers that nothing changed", async () => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      try {
        let readAt: string | null = "2027-01-02T10:05:00.000Z";
        serve(() => readAt, run);
        await mounted();
        expect(board.tasks[0].asOf).toBe(readAt);

        readAt = null;
        now.mockReturnValue(1_000_000 + 60_000);
        await act(async () => poll.tick());
        for (const shown of board.tasks) expect(shown).not.toHaveProperty("asOf");
      } finally {
        now.mockRestore();
      }
    });

    it("keeps the time in the rows of a server that puts it there", async () => {
      const older = { ...run, quiet: undefined, asOf: "2027-01-02T10:05:00.000Z" };
      serve(() => null, older);
      await mounted();
      expect(board.tasks[0].execution).toEqual(older);
      expect(board.tasks[1]).not.toHaveProperty("asOf");
    });
  });
});

describe("duplicating from the board (BP-1230)", () => {
  it("reads the task whole first, since the board holds no description and no criteria", async () => {
    await mounted();
    const whole = { ...task("t1", 0), description: "Why", checklist: [{ _id: "c1", text: "Works", done: true }] };
    api.get.mockImplementation((path: string) => (path.endsWith("/tasks/t1") ? Promise.resolve(whole) : defaultGet(path)));
    api.post.mockResolvedValue({});

    await act(async () => board.handleContextDuplicate("t1"));

    expect(api.post).toHaveBeenCalledWith(
      "/api/projects/p1/tasks",
      expect.objectContaining({ title: "Copy of t1", description: "Why", checklist: [{ text: "Works", done: false }] })
    );
  });
});

describe("the links a card counts from the other side (BP-1230)", () => {
  it("names the task that holds the relation, not the one it points at", async () => {
    api.get.mockImplementation((path: string) =>
      path.includes("/tasks")
        ? Promise.resolve([{ ...task("t1", 0), relations: [{ type: "relates", task: { _id: "t2" } }] }, task("t2", 1)])
        : defaultGet(path)
    );
    await mounted();

    expect(board.tasks.map((t) => t.relatedFrom)).toEqual([[], [{ type: "relates", task: { _id: "t1" } }]]);
  });
});

describe("coming back to a board (BP-1234)", () => {
  type Asked = { ifNoneMatch?: string; onTag?: (tag: string | null) => void };
  const asked: (string | undefined)[] = [];
  let answer: (opts?: Asked) => Promise<unknown>;
  const list = (tag: string, ...tasks: ReturnType<typeof task>[]) => (opts?: Asked) => {
    opts?.onTag?.(tag);
    return Promise.resolve(tasks);
  };

  beforeEach(() => {
    asked.length = 0;
    answer = list("v1", task("t1", 0), task("t2", 1));
    api.get.mockImplementation((path: string, opts?: Asked) => {
      if (!path.includes("/tasks")) return defaultGet(path);
      asked.push(opts?.ifNoneMatch);
      return answer(opts);
    });
  });

  it("draws what it last showed at once, asking whether it is still current", async () => {
    await mounted();
    const { tasks, project } = board;
    cleanup();
    answer = () => new Promise(() => {});

    render(<Probe />);

    expect(board.loading).toBe(false);
    expect(board.tasks).toEqual(tasks);
    expect(board.project).toBe(project);
    expect(board.loadedScope).toBe("all");
    expect(asked).toEqual([undefined, "v1"]);
  });

  it("shows what changed in the meantime once the server answers", async () => {
    await mounted();
    cleanup();
    answer = list("v2", task("t2", 0));

    render(<Probe />);
    await settled();

    expect(orderOnScreen()).toBe("t2:0");
  });

  it("keeps a move made here, and has the server send its own list after it", async () => {
    await mounted();
    answer = () => new Promise(() => {});
    await act(async () => void board.handleReorder(["t2", "t1"]));
    const moved = orderOnScreen();
    expect(moved).not.toBe("t1:0,t2:1");
    cleanup();

    render(<Probe />);

    expect(orderOnScreen()).toBe(moved);
    expect(asked.at(-1)).toBeUndefined();
  });

  it("does not draw one scope's list for another", async () => {
    await mounted();
    cleanup();
    answer = () => new Promise(() => {});
    probeScope = "s1";

    render(<Probe />);

    expect(board.loading).toBe(true);
    expect(board.tasks).toEqual([]);
  });

  it("forgets a board the server has refused", async () => {
    await mounted();
    answer = () => Promise.reject(Object.assign(new Error("no"), { status: 403 }));
    await act(async () => poll.tick());
    cleanup();
    answer = () => new Promise(() => {});

    render(<Probe />);

    expect(board.loading).toBe(true);
    expect(board.project).toBeNull();
  });

  it("counts the age of what it kept from the last answer, not from the last change", async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      await mounted();
      answer = () => Promise.resolve(null);
      now.mockReturnValue(start + KEPT_MS);
      await act(async () => poll.tick());
      cleanup();
      answer = () => new Promise(() => {});

      now.mockReturnValue(start + 2 * KEPT_MS - 1);
      render(<Probe />);
      expect(board.loading).toBe(false);
      cleanup();

      now.mockReturnValue(start + 2 * KEPT_MS);
      render(<Probe />);
      expect(board.loading).toBe(true);
    } finally {
      now.mockRestore();
    }
  });

  it("writes a field onto what the server holds while the card is only remembered", async () => {
    answer = list("v1", { ...task("t1", 0), customFieldValues: { x: "old", y: "" } } as ReturnType<typeof task>);
    render(<Probe />);
    await settled();
    cleanup();
    answer = () => new Promise(() => {});
    render(<Probe />);
    let stored: Record<string, string> = { x: "changed elsewhere", y: "" };
    const reads = api.get.getMockImplementation()!;
    api.get.mockImplementation((path: string, opts?: Asked) =>
      path.endsWith("/tasks/t1") ? Promise.resolve({ customFieldValues: stored }) : reads(path, opts)
    );
    api.put.mockImplementation(async (_path: string, body: { customFieldValues: Record<string, string> }) => {
      stored = body.customFieldValues;
      return {};
    });

    await act(async () => {
      await Promise.all([board.handleFieldValueChange("t1", "y", "mine"), board.handleFieldValueChange("t1", "z", "too")]);
    });

    expect(stored).toEqual({ x: "changed elsewhere", y: "mine", z: "too" });
  });

  it("keeps a field's change when a list from before it lands while it is being written", async () => {
    await mounted();
    const first = held<unknown>();
    let stored: Record<string, string> = { x: "new" };
    const reads = api.get.getMockImplementation()!;
    api.get.mockImplementation((path: string, opts?: Asked) =>
      path.endsWith("/tasks/t1") ? first.promise.then(() => ({ customFieldValues: stored })) : reads(path, opts)
    );
    api.put.mockImplementation(async (_path: string, body: { customFieldValues: Record<string, string> }) => {
      stored = body.customFieldValues;
      return {};
    });

    const edits: Promise<unknown>[] = [];
    await act(async () => void edits.push(board.handleFieldValueChange("t1", "y", "mine")));
    await act(async () => poll.tick());
    await act(async () => void edits.push(board.handleFieldValueChange("t1", "z", "too")));
    first.release(null);
    await act(async () => void (await Promise.all(edits)));

    expect(stored).toEqual({ x: "new", y: "mine", z: "too" });
  });

  describe("several options in one field", () => {
    let stored: Record<string, unknown>;

    async function showing(options: string[]) {
      answer = list("v1", { ...task("t1", 0), customFieldValues: { labels: options } } as ReturnType<typeof task>);
      render(<Probe />);
      await settled();
      const reads = api.get.getMockImplementation()!;
      api.get.mockImplementation((path: string, opts?: Asked) =>
        path.endsWith("/tasks/t1") ? Promise.resolve({ customFieldValues: stored }) : reads(path, opts)
      );
      api.put.mockImplementation(async (_path: string, body: { customFieldValues: Record<string, unknown> }) => {
        stored = body.customFieldValues;
        return {};
      });
    }

    it("ticks one without removing what somebody else has added since", async () => {
      await showing(["backend"]);
      stored = { labels: ["backend", "urgent"] };

      await act(async () => board.handleFieldValueChange("t1", "labels", ["backend", "design"]));

      expect(stored).toEqual({ labels: ["backend", "urgent", "design"] });
    });

    it("unticks one without bringing back what somebody else has removed since", async () => {
      await showing(["backend", "design", "old"]);
      stored = { labels: ["backend", "design"] };

      await act(async () => board.handleFieldValueChange("t1", "labels", ["design", "old"]));

      expect(stored).toEqual({ labels: ["design"] });
    });

    it("lands two quick ticks, and keeps what was added elsewhere", async () => {
      await showing([]);
      stored = { labels: ["urgent"] };
      const first = held<unknown>();
      const write = api.put.getMockImplementation()!;
      api.put.mockImplementationOnce((path: string, body: unknown) => first.promise.then(() => write(path, body)));

      const edits: Promise<unknown>[] = [];
      await act(async () => void edits.push(board.handleFieldValueChange("t1", "labels", ["backend"])));
      await act(async () => void edits.push(board.handleFieldValueChange("t1", "labels", ["backend", "design"])));
      first.release(null);
      await act(async () => void (await Promise.all(edits)));

      expect(stored).toEqual({ labels: ["urgent", "backend", "design"] });
    });
  });

  it("puts a field back and writes nothing when the task cannot be read", async () => {
    await mounted();
    const reads = api.get.getMockImplementation()!;
    api.get.mockImplementation((path: string, opts?: Asked) =>
      path.endsWith("/tasks/t1") ? Promise.reject(new Error("offline")) : reads(path, opts)
    );

    await act(async () => board.handleFieldValueChange("t1", "y", "mine"));

    expect(api.put).not.toHaveBeenCalled();
    expect(board.tasks[0].customFieldValues).toBeUndefined();
    expect(toast).toHaveBeenCalledWith("Failed to update field", "error");
  });

  it("keeps a change made between two scopes under the scope it was made in", async () => {
    const { rerender } = render(<Probe />);
    await settled();
    answer = () => new Promise(() => {});
    probeScope = "s1";
    rerender(<Probe />);
    await act(async () => void board.handleReorder(["t2", "t1"]));
    cleanup();

    render(<Probe />);
    expect(board.loading, "the other scope's list was kept for this one").toBe(true);
    cleanup();
    probeScope = "all";
    render(<Probe />);
    expect(orderOnScreen()).toBe("t1:1,t2:0");
  });

  it("keeps the last list while the scope is not known", async () => {
    const { rerender } = render(<Probe />);
    await settled();
    probeScope = null;
    rerender(<Probe />);
    await act(async () => poll.tick());
    expect(board.tasks).toEqual([]);
    cleanup();
    answer = () => new Promise(() => {});
    probeScope = "all";

    render(<Probe />);

    expect(orderOnScreen()).toBe("t1:0,t2:1");
  });

  it("brings back the sprints and the count of older done tasks too", async () => {
    probeWindow = true;
    const sprint = { _id: "s1", name: "Sprint one" };
    api.get.mockImplementation((path: string) => {
      if (path.endsWith("/sprints")) return Promise.resolve([sprint]);
      if (path.includes("/tasks")) return Promise.resolve({ tasks: [task("t1", 0)], olderDone: 7, doneWindowDays: 14 });
      return Promise.resolve(PROJECT);
    });
    render(<Probe />);
    await settled();
    cleanup();
    api.get.mockImplementation(() => new Promise(() => {}));

    render(<Probe />);

    expect(board.sprints).toEqual([sprint]);
    expect(board.doneWindow).toEqual({ hidden: 7, days: 14, showingAll: false });
  });
});
