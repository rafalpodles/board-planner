// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { TaskCard } from "@/components/kanban/TaskCard";
import type { ApiBoardTask, ApiTaskHold } from "@/types";
import { HoldLabel } from "./HoldLabel";
import { HoldPanel } from "./HoldPanel";

const api = { del: vi.fn() };
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
const onTakenBack = vi.fn();
const onReload = vi.fn();

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const hold = (over: Partial<ApiTaskHold> = {}): ApiTaskHold => ({
  user: { username: "maya", fullName: "Maya Stone" },
  client: "Claude Code",
  session: "4f2a",
  since: ago(50),
  renewedAt: ago(5),
  expiresAt: ago(-115),
  quiet: false,
  ...over,
});
const show = (over: Partial<ApiTaskHold> = {}, canTakeBack = true) =>
  render(<HoldPanel projectId="TP" taskId="t1" taskKey="TP-1" hold={hold(over)} canTakeBack={canTakeBack} onTakenBack={onTakenBack} onReload={onReload} />);
const card = (shown: ApiTaskHold, over: Partial<ApiBoardTask> = {}) =>
  render(
    <TaskCard
      task={{ _id: "t1", taskNumber: 7, title: "A task", status: "doing", priority: "medium", category: "bug", hold: shown, ...over } as ApiBoardTask}
      projectKey="TP"
      onClick={() => {}}
    />
  );

beforeEach(() => {
  api.del.mockReset().mockResolvedValue({});
  onTakenBack.mockReset();
  onReload.mockReset();
});
afterEach(cleanup);

describe("the agent session on a task's page", () => {
  it("names the person, the client and the session", () => {
    const text = show().container.textContent!;
    expect(text).toContain("Maya Stone");
    expect(text).toContain("Claude Code");
    expect(text).toContain("session 4f2a");
    expect(text).not.toContain("quiet");
  });

  it("says when it is quiet, and when another session may take the task", () => {
    expect(show({ quiet: true }).container.textContent).toContain("quiet, last heard from");
    expect(screen.queryByText(/another session may take/)).toBeNull();
    cleanup();
    show({ quiet: true, expiresAt: ago(1) });
    expect(screen.getByText(/another session may take the task/)).toBeTruthy();
  });

  it("takes the task back only after a yes that says when the agent learns of it", async () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Take It Back" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Take TP-1 Back?");
    expect(dialog.textContent).toContain("not told until it next tries");
    expect(api.del).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Take It Back" }));
    await waitFor(() => expect(onTakenBack).toHaveBeenCalled());
    expect(api.del).toHaveBeenCalledWith("/api/projects/TP/tasks/t1/hold");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps a refusal in the dialog, then reads the task again", async () => {
    api.del.mockRejectedValue(new Error("No agent session holds TP-1."));
    show();
    fireEvent.click(screen.getByRole("button", { name: "Take It Back" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Take It Back" }));
    expect((await screen.findByRole("alert")).textContent).toBe("No agent session holds TP-1.");
    expect(onTakenBack).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("does not offer it to somebody who may not edit and move the task", () => {
    show({}, false);
    expect(screen.getByText("Maya Stone")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("the agent session on a card and a row", () => {
  it("names the person, the client and the session on the card", () => {
    card(hold());
    expect(screen.getByTestId("card-hold-live").textContent).toBe("Agent session: Maya ·Claude Code· 4f2a");
  });

  it("tells a quiet one by a word and by shape, not by colour alone", () => {
    const shape = (root: HTMLElement) => /ring-2/.test(root.querySelector("span.rounded-full")!.className);
    expect(shape(card(hold()).container)).toBe(true);
    expect(document.querySelector(".task-running:not(.run-quiet)")).toBeTruthy();
    cleanup();
    expect(shape(card(hold({ quiet: true })).container)).toBe(false);
    expect(document.querySelector(".task-running.run-quiet")).toBeTruthy();
    expect(screen.getByTestId("card-hold-quiet").textContent).toContain("Quiet ·Maya");
    cleanup();
    render(<HoldLabel where="row" hold={hold({ quiet: true })} />);
    expect(screen.getByTestId("row-hold-quiet").getAttribute("title")).toContain("gone quiet");
  });

  it("shows a machine's run rather than a session, should a task ever carry both", () => {
    card(hold(), { execution: { phase: "agent", workerId: "w1" } as ApiBoardTask["execution"] });
    expect(screen.getByTestId("card-run-live")).toBeTruthy();
    expect(screen.queryByTestId("card-hold-live")).toBeNull();
  });
});
