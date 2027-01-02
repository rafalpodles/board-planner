// @vitest-environment happy-dom
import { beforeEach, describe, it, expect, afterEach, vi } from "vitest";
import { act, fireEvent, render, screen, cleanup } from "@testing-library/react";
import { ExecutionPanel, ageAt, durationLabel } from "./ExecutionPanel";

const get = vi.fn();
const api = { get };
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
const place = { projectId: "TP", taskId: "t1", onReload: () => {} };

const SERVER_NOW = "2026-08-03T12:00:00.000Z";
const before = (ms: number) => new Date(Date.parse(SERVER_NOW) - ms).toISOString();

// A whole run as the API serialises it, including the fields the panel must NOT surface. Building
// the fixture from the narrow shape instead would let the panel render something the wire really
// carries while the test stayed green — which is how the earlier version of this test passed.
function payload(overrides: Record<string, unknown> = {}) {
  return {
    workerId: "w-laptop",
    phase: "gates:build",
    phaseAt: before(12_000),
    startedAt: before(55 * 60_000),
    asOf: SERVER_NOW,
    runId: "run-1",
    phaseSeq: 7,
    attempts: 2,
    lastError: "",
    ...overrides,
  };
}

beforeEach(() => void get.mockReset().mockResolvedValue({ runningSince: null, startedAt: null, entries: [] }));
afterEach(cleanup);

describe("durationLabel", () => {
  it("counts seconds, minutes, then hours and minutes apart", () => {
    expect(durationLabel(42_000)).toBe("42s");
    expect(durationLabel(9 * 60_000)).toBe("9m");
    expect(durationLabel(4 * 3_600_000 + 12 * 60_000)).toBe("4h 12m");
  });

  it("says nothing rather than something nonsensical for an impossible duration", () => {
    expect(durationLabel(-5_000)).toBe("");
    expect(durationLabel(NaN)).toBe("");
  });
});

describe("ageAt", () => {
  // The reader's clock is never compared with the server's: the age is measured server-side and
  // only advanced locally. A browser minutes off in either direction must not change the verdict.
  it("measures against the server's clock, not the reader's", () => {
    expect(ageAt(before(30_000), SERVER_NOW, 0)).toBe(30_000);
  });

  it("advances by the time elapsed since the page received it", () => {
    expect(ageAt(before(30_000), SERVER_NOW, 4_000)).toBe(34_000);
  });

  it("never reports a negative age from timestamps that disagree", () => {
    expect(ageAt(new Date(Date.parse(SERVER_NOW) + 9_000).toISOString(), SERVER_NOW, 0)).toBe(0);
  });

  it("reports nothing for an unparseable or absent instant", () => {
    expect(ageAt("not a date", SERVER_NOW, 0)).toBeNaN();
    expect(ageAt(null, SERVER_NOW, 0)).toBeNaN();
    expect(ageAt(before(1_000), undefined, 0)).toBeNaN();
  });
});

describe("ExecutionPanel", () => {
  it("shows the phase, and keeps time-spent apart from time-since-last-sign-of-life", () => {
    render(<ExecutionPanel {...place} execution={payload()} />);

    expect(screen.getByText("gates:build")).toBeTruthy();
    expect(screen.getByText(/running 55m/)).toBeTruthy();
    expect(screen.getByText(/last sign of life 12s ago/)).toBeTruthy();
  });

  // The reason the panel has this shape: lastError is only ever written as "", and attempts counts
  // attempts spent rather than an attempt number, so neither can be rendered as if it meant
  // something. The fixture carries both, exactly as the API does.
  it("renders no attempt count and no last error, though the wire carries both", () => {
    const { container } = render(<ExecutionPanel {...place} execution={payload()} />);

    expect(screen.queryByText(/attempt/i)).toBeNull();
    expect(screen.queryByText(/error/i)).toBeNull();
  });

  it("keeps the run identity out of the page", () => {
    const { container } = render(<ExecutionPanel {...place} execution={payload()} />);

    expect(container.textContent).not.toContain("run-1");
  });

  it("shows a live run as live", () => {
    const { container } = render(<ExecutionPanel {...place} execution={payload({ phaseAt: before(3_000) })} />);

    expect(container.querySelector('[data-testid="run-live"]')).toBeTruthy();
    expect(container.querySelector(".animate-pulse")).toBeTruthy();
  });

  // A worker killed mid-run keeps its phase until the lease expires, and the lease is only swept
  // when some worker next polls that project — so a pulsing "live" dot would lie for up to 2h
  it("stops claiming a run is alive once it has gone quiet", () => {
    const { container } = render(<ExecutionPanel {...place} execution={payload({ phaseAt: before(20 * 60_000) })} />);

    expect(container.querySelector('[data-testid="run-quiet"]')).toBeTruthy();
    expect(container.querySelector(".animate-pulse")).toBeNull();
    expect(container.querySelector(".bg-warning")).toBeTruthy();
  });

  // Claim writes workerId and startedAt; phase arrives only with the first telemetry event. Showing
  // nothing in that window would hide a task a worker is actively holding — and the fleet console
  // calls the same state "starting".
  it("shows a claimed run that has not reported a phase yet", () => {
    render(<ExecutionPanel {...place} execution={payload({ phase: undefined, phaseAt: null })} />);

    expect(screen.getByText("starting")).toBeTruthy();
  });

  it("renders nothing at all when no run holds the task", () => {
    const { container } = render(<ExecutionPanel {...place} execution={{ phaseAt: null, startedAt: null }} />);

    expect(container.innerHTML).toBe("");
  });

  it("renders nothing when the task predates the execution subdocument", () => {
    const { container } = render(<ExecutionPanel {...place} />);

    expect(container.innerHTML).toBe("");
  });
});

describe("naming the machine", () => {
  it("shows the worker's name when the API resolved one", () => {
    const { container } = render(<ExecutionPanel {...place} execution={payload({ workerName: "rig-laptop" })} />);

    expect(screen.getByText(/rig-laptop/)).toBeTruthy();
    expect(container.textContent).not.toContain("w-laptop");
  });

  // Better a raw id than nothing: the operator can still match it against the fleet console.
  it("falls back to the id when no name came back", () => {
    render(<ExecutionPanel {...place} execution={payload()} />);

    expect(screen.getByText(/w-laptop/)).toBeTruthy();
  });
});

const lastRun = {
  outcome: "refused" as const,
  refusedBy: "review",
  mergeRefused: false,
  fromWorker: true,
  machine: "build-mini",
  owner: "ann",
  at: new Date(Date.now() - 20 * 60_000).toISOString(),
};

describe("the last run, when no pull request speaks for it", () => {
  it("says how it ended and whose machine said so", () => {
    render(<ExecutionPanel {...place} lastRun={lastRun} />);
    expect(screen.getByText("Refused: review").className).toContain("text-danger");
    expect(screen.getByTestId("last-run").textContent).toContain("build-mini (ann) · 20m ago");
  });

  it("says it in the words a board uses, not those of the fleet", () => {
    render(<ExecutionPanel {...place} lastRun={{ ...lastRun, outcome: "machineFault", refusedBy: "" }} />);
    expect(screen.getByText("Didn't finish")).toBeTruthy();
    expect(screen.queryByText("Machine fault")).toBeNull();
  });

  it("gives way to a run that is going on", () => {
    render(<ExecutionPanel {...place} execution={payload()} lastRun={lastRun} />);
    expect(screen.queryByTestId("last-run")).toBeNull();
    expect(screen.getByText("gates:build")).toBeTruthy();
  });

  it("shows nothing for a task no run was made for", () => {
    const { container } = render(<ExecutionPanel {...place} lastRun={null} />);
    expect(container.innerHTML).toBe("");
  });
});

describe("the run's journal in the panel (BP-1288)", () => {
  const startedAt = before(55 * 60_000);
  const entries = [{ seq: 1, at: SERVER_NOW, kind: "file", state: "read", path: "src/a.ts" }];
  const serve = (runningSince: string | null) => get.mockResolvedValue({ runningSince, startedAt, entries });

  it("stands under the run, and stays open as the last run's once it ends", async () => {
    serve(startedAt);
    const { rerender } = render(<ExecutionPanel {...place} execution={payload()} />);
    await act(async () => {});
    expect(screen.getByText("Execution")).toBeTruthy();
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Show Journal" })));
    expect(screen.getByRole("list").textContent).toContain("Read src/a.ts");

    serve(null);
    await act(async () => rerender(<ExecutionPanel {...place} lastRunJournal={startedAt} />));
    expect(screen.getByText(/^Last Run/)).toBeTruthy();
    expect(screen.queryByText("Execution")).toBeNull();
    expect(screen.getByRole("list").textContent).toContain("Read src/a.ts");
  });

  it("offers the journal of a run whose first entries land after its end, and looks no longer than half a minute", async () => {
    vi.useFakeTimers();
    try {
      const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
      const onReload = vi.fn();
      get.mockResolvedValue({ runningSince: startedAt, startedAt, entries: [] });
      const { container, rerender } = render(<ExecutionPanel {...place} onReload={onReload} execution={payload()} />);
      await pass(0);
      get.mockResolvedValue({ runningSince: null, startedAt: null, entries: [] });
      rerender(<ExecutionPanel {...place} onReload={onReload} />);
      await pass(5_000);
      expect(container.innerHTML).toBe("");
      expect(onReload).not.toHaveBeenCalled();

      serve(null);
      await pass(5_000);
      expect(onReload).toHaveBeenCalledOnce();
      rerender(<ExecutionPanel {...place} onReload={onReload} lastRunJournal={startedAt} />);
      await pass(0);
      expect(screen.getByRole("button", { name: "Show Journal" })).toBeTruthy();

      await pass(20_000);
      get.mockClear();
      await pass(60_000);
      expect(get).not.toHaveBeenCalled();
      expect(onReload).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["how it ended and its journal, where it left both", lastRun, startedAt, "ExecutionLast Run Refused: review", 1],
    ["its journal alone, where nothing says how it ended", null, startedAt, "Last Run · ", 1],
    ["how it ended alone, where it left no journal", lastRun, undefined, "ExecutionLast Run Refused: review", 0],
  ])("shows of the last run %s, and names it once", (_what, lastRun, lastRunJournal, starts, buttons) => {
    const { container } = render(<ExecutionPanel {...place} lastRun={lastRun} lastRunJournal={lastRunJournal} />);
    expect(container.textContent!.startsWith(starts)).toBe(true);
    expect(container.textContent!.match(/Last Run/g)).toHaveLength(1);
    expect(screen.queryAllByRole("button", { name: "Show Journal" })).toHaveLength(buttons);
    expect(screen.queryAllByText(/build-mini \(ann\)/)).toHaveLength(lastRun ? 1 : 0);
  });

  it("looks for a run a machine may begin, and shows nothing until one has", async () => {
    const onReload = vi.fn();
    const { container, rerender } = render(<ExecutionPanel {...place} onReload={onReload} />);
    await act(async () => {});
    expect(get).not.toHaveBeenCalled();

    serve(startedAt);
    await act(async () => rerender(<ExecutionPanel {...place} onReload={onReload} awaitsRun />));
    expect(container.innerHTML).toBe("");
    expect(onReload).toHaveBeenCalledOnce();
  });
});
