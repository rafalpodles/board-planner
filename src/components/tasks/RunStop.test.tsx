// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ExecutionPanel } from "./ExecutionPanel";
import type { ApiRunStop, ApiTaskExecution } from "@/types";

const api = { get: vi.fn(), post: vi.fn() };
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/components/tasks/RunJournal", () => ({ RunJournal: () => null }));

const STARTED = "2027-01-02T10:00:00.000Z";
const onReload = vi.fn();

function execution(stop?: Partial<ApiRunStop>, over: Partial<ApiTaskExecution> = {}): ApiTaskExecution {
  return {
    workerId: "w1",
    workerName: "ann-mac",
    phase: "agent",
    phaseAt: STARTED,
    startedAt: STARTED,
    asOf: STARTED,
    ...(stop ? { stop: { allowed: true, machineSilent: false, leaseOver: false, ...stop } } : {}),
    ...over,
  } as ApiTaskExecution;
}

const show = (run: ApiTaskExecution) =>
  render(<ExecutionPanel projectId="TP" taskId="t1" execution={run} onReload={onReload} />);
const button = () => screen.queryByRole("button", { name: "Stop This Run" }) as HTMLButtonElement | null;
const dialog = () => screen.getByRole("dialog");
const confirm = () => fireEvent.click(Array.from(dialog().querySelectorAll("button")).find((b) => b.textContent === "Stop This Run")!);

beforeEach(() => {
  api.get.mockReset().mockResolvedValue({});
  api.post.mockReset().mockResolvedValue({ stopping: true });
  onReload.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("stopping the run a task's page shows", () => {
  it.each<[string, Partial<ApiRunStop>, string]>([
    ["a machine that answers", {}, "Uncommitted work is lost. The task moves to review."],
    ["a silent one", { machineSilent: true }, "The run ends when ann-mac is back. Unpushed work may be lost."],
    ["a run past its limit", { machineSilent: true, leaseOver: true }, "The task moves to review now. Unpushed work may be lost."],
  ])("asks first, and says what is lost: %s", (_what, stop, sentence) => {
    show(execution(stop));
    fireEvent.click(button()!);

    expect(within(dialog()).getByText(sentence)).toBeTruthy();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("names the run on the screen, then reads the task again", async () => {
    show(execution({}));
    fireEvent.click(button()!);
    confirm();

    await waitFor(() => expect(onReload).toHaveBeenCalled());
    expect(api.post).toHaveBeenCalledWith("/api/projects/TP/tasks/t1/stop", { startedAt: STARTED });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("hands the focus to one line that says what happens, and keeps it there once the run has ended", async () => {
    const page = show(execution({}));
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("");
    button()!.focus();
    fireEvent.click(button()!);
    const redraw = (run?: ApiTaskExecution) =>
      page.rerender(<ExecutionPanel projectId="TP" taskId="t1" execution={run} onReload={onReload} />);
    onReload.mockImplementation(async () => redraw(execution({ askedBy: "Ann Lee" })));
    confirm();

    await waitFor(() => expect(document.activeElement).toBe(line));
    expect(line.textContent).toContain("Stopped by Ann Lee.");

    redraw(undefined);
    expect(screen.getByRole("status")).toBe(line);
    expect(line.textContent).toBe("The run has ended.");
    expect(document.activeElement).toBe(line);

    redraw(execution({}, { startedAt: "2027-01-02T12:00:00.000Z" }));
    redraw(undefined);
    expect(screen.queryByRole("status"), "the next run was not stopped here").toBeNull();
  });

  it("keeps the focus on that line when the page also has the run's record, which everybody else is shown", async () => {
    const lastRun = { outcome: "stopped" as const, refusedBy: "", mergeRefused: false, fromWorker: true, machine: "ann-mac", owner: "ann", at: STARTED };
    const ended = <ExecutionPanel projectId="TP" taskId="t1" lastRun={lastRun} onReload={onReload} />;
    const page = show(execution({}));
    const line = screen.getByRole("status");
    fireEvent.click(button()!);
    confirm();
    await waitFor(() => expect(document.activeElement).toBe(line));

    page.rerender(ended);
    expect(document.activeElement).toBe(line);
    expect(line.textContent).toBe("The run has ended.");
    expect(screen.queryByTestId("last-run")).toBeNull();

    page.unmount();
    render(ended);
    expect(screen.getByText("Stopped by a person").className).not.toContain("text-danger");
  });

  it("offers the button again, and says nothing, once another run has started", async () => {
    const page = show(execution({}));
    fireEvent.click(button()!);
    confirm();
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Stopped by you."));

    page.rerender(
      <ExecutionPanel projectId="TP" taskId="t1" execution={execution({}, { startedAt: "2027-01-02T12:00:00.000Z" })} onReload={onReload} />
    );

    expect(button()).not.toBeNull();
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("says nothing of it on another task the panel then shows", async () => {
    const page = show(execution({}));
    fireEvent.click(button()!);
    confirm();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    page.rerender(<ExecutionPanel projectId="TP" taskId="t2" onReload={onReload} />);

    expect(screen.queryByText("The run has ended.")).toBeNull();
  });

  const refusedThen = async (after?: ApiTaskExecution) => {
    api.post.mockRejectedValue(Object.assign(new Error("Refused."), { status: 409 }));
    const page = show(execution({}));
    onReload.mockImplementation(async () =>
      page.rerender(<ExecutionPanel projectId="TP" taskId="t1" execution={after} onReload={onReload} />)
    );
    button()!.focus();
    fireEvent.click(button()!);
    confirm();
    await screen.findByRole("alert");
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
  };

  it("hands the focus to the line that says the run has ended when that is why the stop was refused", async () => {
    await refusedThen(undefined);

    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("status")));
    expect(screen.getByRole("status").textContent).toBe("The run has ended.");
  });

  it("leaves the focus on the button when the run goes on after a refusal", async () => {
    await refusedThen(execution({}));
    expect(document.activeElement).toBe(button());
    cleanup();

    await refusedThen(execution({ askedBy: "Ann Lee", leaseOver: true }));
    expect(screen.getByRole("status").textContent).not.toBe("");
    expect(document.activeElement).toBe(button());
  });

  it("says that it is stopped, and reads on, when the page could not be read again after the stop", async () => {
    vi.useFakeTimers();
    show(execution({}));
    fireEvent.click(button()!);
    confirm();
    await act(() => vi.advanceTimersByTimeAsync(0));

    const line = screen.getByRole("status");
    expect(line.textContent).toBe("Stopped by you. Waiting for ann-mac.");
    expect(document.activeElement).toBe(line);
    expect(button()).toBeNull();

    onReload.mockReset();
    api.get.mockResolvedValue({ execution: execution({ askedBy: "Ann Lee" }, { stopAskedAt: STARTED }) });
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("shows nothing once a run has ended that nobody stopped here", () => {
    const page = show(execution({}));
    page.rerender(<ExecutionPanel projectId="TP" taskId="t1" onReload={onReload} />);

    expect(screen.queryByText("Execution")).toBeNull();
  });

  it("keeps the dialog open with the reason when it is refused, and reads the task again once it is closed", async () => {
    api.post.mockRejectedValue(Object.assign(new Error("This run has already ended."), { status: 409 }));
    show(execution({}));
    fireEvent.click(button()!);
    confirm();

    expect((await screen.findByRole("alert")).textContent).toBe("This run has already ended.");
    expect(onReload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("is there on an older worker, disabled, with the reason beside it", () => {
    show(execution({ unavailable: "Update the worker." }));

    expect(button()!.disabled).toBe(true);
    expect(document.getElementById(button()!.getAttribute("aria-describedby")!)!.textContent).toBe(
      "Update the worker."
    );
  });

  it("is not there for somebody who may not stop it, nor from a server that says nothing of it", () => {
    show(execution({ allowed: false }));
    expect(button()).toBeNull();
    cleanup();
    show(execution());
    expect(button()).toBeNull();
  });

  it("says who stopped it instead of offering it again", () => {
    show(execution({ askedBy: "Ann Lee" }));

    expect(button()).toBeNull();
    expect(screen.getByRole("status").textContent).toBe(
      "Stopped by Ann Lee. Waiting for ann-mac."
    );
  });

  it("says that the machine is offline, and offers the button again once the run is past its limit", () => {
    show(execution({ askedBy: "Ann Lee", machineSilent: true }));
    expect(screen.getByRole("status").textContent).toBe("Stopped by Ann Lee. ann-mac is offline.");
    expect(button()).toBeNull();
    cleanup();

    show(execution({ askedBy: "Ann Lee", machineSilent: true, leaseOver: true }));
    expect(screen.getByRole("status").textContent).toBe("Stopped by Ann Lee. ann-mac is offline.");
    expect(button()).not.toBeNull();
  });

  it("watches a stopped run until the page is out of date, and nothing before one is stopped", async () => {
    vi.useFakeTimers();
    show(execution({}));
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(api.get).not.toHaveBeenCalled();
    cleanup();

    const stopped = execution({ askedBy: "Ann Lee" }, { stopAskedAt: STARTED });
    api.get.mockResolvedValue({ execution: stopped });
    show(stopped);
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    expect(api.get).toHaveBeenCalledWith("/api/projects/TP/tasks/t1");
    expect(onReload).not.toHaveBeenCalled();

    api.get.mockResolvedValue({ execution: { startedAt: STARTED } });
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("slows down after two minutes, and survives a read that fails", async () => {
    vi.useFakeTimers();
    api.get.mockRejectedValue(new Error("offline"));
    show(execution({ askedBy: "Ann Lee" }, { stopAskedAt: STARTED }));
    await act(() => vi.advanceTimersByTimeAsync(125_000));
    const soon = api.get.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(180_000));

    expect(soon).toBeGreaterThan(20);
    expect(api.get.mock.calls.length - soon).toBe(3);
  });
});
