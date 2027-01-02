// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useProjectBoard } from "@/hooks/use-project-board";
import { forgetBoards } from "@/lib/board-memory";

/** A followed board with the real poll running: what its once-a-minute pace must not hold back (BP-1284). */

const { api } = vi.hoisted(() => ({
  api: { get: vi.fn(), put: vi.fn(), patch: vi.fn(), post: vi.fn(), del: vi.fn() },
}));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
const signal = vi.hoisted(() => ({ changed: () => {}, onLive: (_live: boolean) => {} }));
vi.mock("@/lib/board-refresh", () => ({
  subscribeBoardRefresh: (_id: string, changed: () => void, { onLive }: { onLive?: (live: boolean) => void } = {}) => {
    Object.assign(signal, { changed, onLive: onLive ?? (() => {}) });
    return () => {};
  },
}));

const PROJECT = { _id: "p1", key: "BP", columns: [], categories: [] };
let board: ReturnType<typeof useProjectBoard>;
let scope: string | null;
let stored: string;
let answer: (path: string) => Promise<unknown>;
const list = () => [{ _id: "t1", taskNumber: 1, title: "t1", status: "todo", order: 0, customFieldValues: { f: stored } }];

function Probe() {
  board = useProjectBoard("p1", scope, { windowDone: true });
  return <span data-testid="shown">{`${board.loadedScope}:${board.tasks[0]?.customFieldValues?.f}`}</span>;
}

const shown = () => screen.getByTestId("shown").textContent;
const taskReads = () => api.get.mock.calls.map(([path]) => String(path)).filter((path) => path.includes("/tasks?"));
const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const changed = () => act(async () => signal.changed());

async function followed() {
  const view = render(<Probe />);
  await tick(0);
  act(() => signal.onLive(true));
  await tick(1_000);
  return view;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  forgetBoards();
  localStorage.clear();
  scope = "all";
  stored = "a";
  answer = async () => list();
  api.get.mockImplementation(async (path: string) =>
    path.includes("/tasks?") ? answer(path) : path.endsWith("/sprints") ? [] : PROJECT
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("a followed board asked to show something else", () => {
  it("reads another sprint at once", async () => {
    const view = await followed();
    scope = "backlog";
    view.rerender(<Probe />);
    await tick(0);
    expect(taskReads().at(-1)).toContain("sprint=backlog");
    expect(shown()).toBe("backlog:a");
  });

  it.each([
    ["Show Archived", () => board.setShowArchived(true), "archived"],
    ["the list", () => board.setViewMode("list"), "view=board"],
    ["the older done tasks", () => board.toggleOlderDone?.(), "view=board"],
  ])("reads for %s at once", async (_name, choose, query) => {
    answer = async () => ({ tasks: list(), olderDone: 3, doneWindowDays: 14 });
    await followed();
    const before = taskReads();
    act(choose);
    await tick(0);
    expect(taskReads()).toHaveLength(before.length + 1);
    expect(taskReads().at(-1)).toContain(query);
    expect(taskReads().at(-1)).not.toBe(before.at(-1));
  });

  it("does not draw a sprint the reader left again before its list came", async () => {
    const view = await followed();
    let late!: (tasks: unknown) => void;
    answer = (path) => (path.includes("sprint=s1") ? new Promise((resolve) => (late = resolve)) : Promise.resolve(list()));
    scope = "s1";
    view.rerender(<Probe />);
    await tick(100);
    scope = "all";
    view.rerender(<Probe />);
    await tick(0);
    stored = "the sprint's";
    await act(async () => late(list()));
    expect(shown()).toBe("all:a");
  });

  it("is still read once a minute when the browser's clock is set back three hours (BP-1313)", async () => {
    await followed();
    const before = taskReads().length;
    vi.setSystemTime(Date.now() - 3 * 60 * 60_000);
    await tick(60_000);
    expect(taskReads().length).toBeGreaterThan(before);
    const after = taskReads().length;
    await tick(40_000);
    expect(taskReads().length).toBeLessThanOrEqual(after + 1);
  });

  it("does not wait for ever for a stalled read when the browser's clock is set back (BP-1313)", async () => {
    await followed();
    answer = () => new Promise(() => {});
    await tick(60_000);
    const stalled = taskReads().length;
    vi.setSystemTime(Date.now() - 3 * 60 * 60_000);
    await tick(20_000);
    expect(taskReads().length).toBeGreaterThan(stalled);
  });

  it("with no sprint resolved still asks only once a minute", async () => {
    scope = null;
    await followed();
    const before = api.get.mock.calls.length;
    await tick(40_000);
    expect(api.get.mock.calls.length).toBe(before);
  });
});

describe("a followed board whose read goes wrong", () => {
  it("tries a failed one again within ten seconds", async () => {
    await followed();
    answer = async () => Promise.reject(new Error("503"));
    stored = "b";
    await changed();
    answer = async () => list();
    await tick(10_000);
    expect(shown()).toBe("all:b");
  });

  it("asks again after half a minute when one is never answered", async () => {
    await followed();
    answer = () => new Promise(() => {});
    await changed();
    const before = taskReads().length;
    await tick(40_000);
    expect(taskReads().length).toBe(before + 1);
  });

  describe("because too many were made in a minute", () => {
    let view: Awaited<ReturnType<typeof followed>>;
    beforeEach(async () => {
      view = await followed();
      answer = async () => Promise.reject(Object.assign(new Error("429"), { status: 429, retryAfter: 35 }));
      stored = "b";
      await changed();
      answer = async () => list();
    });

    it("waits as long as it was told to, whatever it hears meanwhile, and then reads", async () => {
      const before = taskReads().length;
      await tick(20_000);
      await changed();
      await tick(14_000);
      expect(taskReads().length).toBe(before);
      await tick(11_000);
      expect(taskReads().length).toBe(before + 1);
      expect(shown()).toBe("all:b");
    });

    it("reads another sprint at once, since the wait was for the one it refused", async () => {
      scope = "backlog";
      view.rerender(<Probe />);
      await tick(0);
      expect(taskReads().at(-1)).toContain("sprint=backlog");
      expect(shown()).toBe("backlog:b");
    });

    it("still does what the person asks for themselves", async () => {
      await act(async () => board.reload());
      expect(shown()).toBe("all:b");
      stored = "c";
      await changed();
      expect(shown(), "the wait outlived an answer").toBe("all:c");
    });
  });
});

it("keeps a picked field while the stored task is still being read", async () => {
  await followed();
  const usual = api.get.getMockImplementation()!;
  let release!: (task: unknown) => void;
  api.get.mockImplementation((path: string) =>
    path.endsWith("/tasks/t1") ? new Promise((resolve) => (release = resolve)) : usual(path)
  );
  api.put.mockImplementation(async () => ((stored = "b"), {}));
  let picking!: Promise<void>;
  act(() => void (picking = board.handleFieldValueChange("t1", "f", "b")));
  await changed();
  expect(shown()).toBe("all:b");
  await act(async () => (release(list()[0]), await picking));
  expect(shown()).toBe("all:b");
});

it("asks nothing more once the board is closed, though it was told of a change", async () => {
  const view = await followed();
  let land!: (tasks: unknown) => void;
  answer = () => new Promise((resolve) => (land = resolve));
  await changed();
  await changed();
  view.unmount();
  const before = api.get.mock.calls.length;
  await act(async () => land(list()));
  expect(api.get.mock.calls.length).toBe(before);
});
