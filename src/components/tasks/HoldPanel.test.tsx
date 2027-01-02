// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { TaskCard } from "@/components/kanban/TaskCard";
import { formatMoment } from "@/lib/connection-health";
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
  over: false,
  back: { column: "To Do", assignee: { username: "ola", fullName: "Ola Reed" } },
  ...over,
});
const refusal = (message: string) => Object.assign(new Error(message), { status: 409 });
const takeItBack = () => {
  const button = screen.getByRole("button", { name: "Take It Back" });
  button.focus();
  fireEvent.click(button);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Take It Back" }));
};
const panel = (shown?: ApiTaskHold, canTakeBack = true) => (
  <HoldPanel projectId="TP" taskId="t1" taskKey="TP-1" hold={shown} canTakeBack={canTakeBack} onTakenBack={onTakenBack} onReload={onReload} />
);
const show = (over: Partial<ApiTaskHold> = {}, canTakeBack = true) =>
  render(panel(hold(over), canTakeBack));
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
    cleanup();
    show({ quiet: true, over: true });
    expect(screen.getByText(/another session may take the task/)).toBeTruthy();
  });

  it("does not call a session silent because the page was left open", () => {
    show({ expiresAt: ago(1) });
    expect(screen.queryByText(/another session may take/)).toBeNull();
  });

  it("takes the task back only after a yes that says when the agent learns of it", async () => {
    const since = ago(50);
    show({ since });
    fireEvent.click(screen.getByRole("button", { name: "Take It Back" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Take TP-1 Back?");
    expect(dialog.textContent).toContain("not told until it next tries");
    expect(dialog.textContent).toContain("Maya Stone's session through Claude Code stops holding this task");
    expect(dialog.textContent).toContain("goes to To Do and is assigned to Ola Reed");
    expect(dialog.textContent).toContain("already written stays on its machine");
    expect(api.del).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Take It Back" }));
    await waitFor(() => expect(onTakenBack).toHaveBeenCalled());
    expect(api.del).toHaveBeenCalledWith("/api/projects/TP/tasks/t1/hold", { since });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps a refusal in the dialog, then reads the task again", async () => {
    api.del.mockRejectedValue(refusal("No agent session holds TP-1."));
    show();
    fireEvent.click(screen.getByRole("button", { name: "Take It Back" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Take It Back" }));
    expect((await screen.findByRole("alert")).textContent).toBe("No agent session holds TP-1.");
    expect(onTakenBack).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("says when nobody will have the task", () => {
    show({ back: { column: "Ready", assignee: null } });
    fireEvent.click(screen.getByRole("button", { name: "Take It Back" }));
    expect(screen.getByRole("dialog").textContent).toContain("goes to Ready and nobody is assigned to it");
  });

  it("promises no column and no person the page does not know", () => {
    show({ back: undefined });
    fireEvent.click(screen.getByRole("button", { name: "Take It Back" }));
    expect(screen.getByRole("dialog").textContent).toContain("stops holding this task. What the agent has already written stays on its machine.");
    expect(screen.getByRole("dialog").textContent).not.toMatch(/goes to|assigned/);
  });

  it("tells the time of a hold it did not know in its own format", async () => {
    const other = hold({ since: "2027-01-02T04:06:07.890Z", client: "Codex", user: { username: "ola", fullName: "Ola Reed" } });
    api.del.mockRejectedValue(Object.assign(refusal("TP-1 was not taken back: … since 2027-01-02T04:06:07.890Z (UTC)."), { body: { holdConflict: other } }));
    show();
    takeItBack();
    const said = (await screen.findByRole("alert")).textContent;
    expect(said).toBe(`TP-1 was not taken back: the hold on it is no longer the one this page showed. Ola Reed has held it through Codex since ${formatMoment(new Date(other.since))}.`);
    expect(said).not.toContain("2027-01-02T");
  });

  it("says that it was taken back when the page could not be read again", async () => {
    const page = show();
    takeItBack();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("status")));
    expect(document.activeElement!.textContent).toBe("You took this task back from Maya Stone's session. The page could not be refreshed, so it still shows the task as it was. Reload it.");
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText("Maya Stone")).toBeNull();
    page.rerender(panel());
    expect(screen.getByRole("status").textContent).toBe("You took this task back from Maya Stone's session.");
  });

  it("hands the focus to one line that says it was taken back", async () => {
    const page = show();
    expect(screen.getByRole("status").textContent).toBe("");
    onTakenBack.mockImplementation(async () => page.rerender(panel()));
    takeItBack();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("status")));
    expect(document.activeElement!.textContent).toBe("You took this task back from Maya Stone's session.");
    expect(screen.queryByRole("button")).toBeNull();

    page.rerender(panel(hold({ since: ago(1) })));
    expect(screen.getByRole("status").textContent).toBe("");
    page.rerender(panel());
    expect(screen.queryByRole("status"), "the next hold was not taken back here").toBeNull();
  });

  it("hands the focus to the same line when what was refused turns out to be over", async () => {
    api.del.mockRejectedValue(refusal("No agent session holds TP-1 any more."));
    const page = show();
    onReload.mockImplementation(async () => page.rerender(panel()));
    takeItBack();
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("status")));
    expect(document.activeElement!.textContent).toBe("No agent session holds this task any more.");
  });

  it("goes back to the button when another session holds the task by then, and says nothing once that ends", async () => {
    api.del.mockRejectedValue(refusal("TP-1 was not taken back"));
    const page = show();
    const next = hold({ since: ago(1), user: { username: "ola", fullName: "Ola Reed" } });
    onReload.mockImplementation(async () => page.rerender(panel(next)));
    takeItBack();
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.getByText("Ola Reed")).toBeTruthy());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Take It Back" })));
    page.rerender(panel());
    expect(screen.queryByRole("status")).toBeNull();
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
