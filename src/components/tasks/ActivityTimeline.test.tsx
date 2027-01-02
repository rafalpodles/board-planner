// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, act } from "@testing-library/react";
import { ActivityTimeline } from "./ActivityTimeline";

const { api } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() },
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));

const log = {
  _id: "l1",
  action: "created",
  field: "",
  oldValue: "",
  newValue: "",
  user: { _id: "u1", username: "owner", fullName: "Owner Name" },
  createdAt: "2026-08-01T00:00:00Z",
};

beforeEach(() => {
  api.get.mockReset();
});

afterEach(cleanup);

describe("ActivityTimeline", () => {
  it("names the user who acted", async () => {
    api.get.mockResolvedValue([log]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(/Owner Name created this task/)).toBeTruthy());
  });

  // BP-1113. History stores the assignee as a username, which read as a handle beside names
  it("names the people an assignee change was between, and leaves someone who left the board as written", async () => {
    api.get.mockResolvedValue([{ ...log, action: "updated", field: "assignee", oldValue: "gone", newValue: "Bob" }]);
    render(<ActivityTimeline projectId="TP" taskId="t1" people={[{ username: "bob", fullName: "Bob Builder" }]} />);
    await waitFor(() => expect(screen.getByText(/changed assignee from gone to Bob Builder/)).toBeTruthy());
  });

  it("says what a column's rules found missing, and why a person moved the task past them (BP-1253)", async () => {
    const missing = "no pull request is linked to it";
    api.get.mockResolvedValue([
      { ...log, action: "rule_refused", field: "merged", oldValue: "done", newValue: missing },
      { ...log, _id: "l2", action: "rule_overridden", field: "merged", oldValue: "Shipped by hand", newValue: missing },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(/Owner Name could not move this task to Done: no pull request is linked to it/)).toBeTruthy());
    expect(screen.getByText(/moved this task past the column’s rules, though no pull request is linked to it\. Reason: Shipped by hand/)).toBeTruthy();
  });

  it("says which correction failed CI started, and by what (BP-1274)", async () => {
    api.get.mockResolvedValue([{ ...log, action: "sent_back", field: "ci", oldValue: "1 of 2", newValue: "test, lint" }]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(/Owner Name sent the work back, correction 1 of 2: CI failed on test, lint/)).toBeTruthy());
  });

  // typeof null === "object", so a deleted user used to take the populated branch and throw
  it("says Deleted user when the user was deleted", async () => {
    api.get.mockResolvedValue([{ ...log, user: null }]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(/Deleted user created this task/)).toBeTruthy());
  });

  // History stores the assignee as a username, and a deleted account's is rewritten to an identifier
  it("reads a deleted assignee as a deleted user, not as the identifier it was rewritten to", async () => {
    api.get.mockResolvedValue([
      { ...log, action: "updated", field: "assignee", oldValue: "deleted-1a2b3c4d", newValue: "bob" },
      { ...log, _id: "l2", action: "updated", field: "assignee", oldValue: "", newValue: "deleted-1a2b3c4d" },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(/changed assignee from a deleted user to bob/)).toBeTruthy());
    expect(screen.getByText(/changed assignee from unassigned to a deleted user/)).toBeTruthy();
    expect(screen.queryByText(/deleted-1a2b3c4d/)).toBeNull();
  });

  // "updated Difficulty" is not history — a reader wants to know what it became
  it("says what a field changed from and to", async () => {
    api.get.mockResolvedValue([
      { ...log, action: "updated", field: "Difficulty", oldValue: "M", newValue: "L" },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() =>
      expect(screen.getByText(/changed Difficulty from M to L/)).toBeTruthy()
    );
  });

  it.each([
    [{ field: "agent", oldValue: "Default", newValue: "Plan to ship" }, "changed agent from “Default” to “Plan to ship”"],
    [{ field: "agent", oldValue: "", newValue: "Default" }, "changed agent from no agent to “Default”"],
    [{ field: "agent", oldValue: "Default", newValue: "a deleted agent" }, "changed agent from “Default” to a deleted agent"],
  ])("names the agents on an agent change", async (row, sentence) => {
    api.get.mockResolvedValue([{ ...log, action: "updated", ...row }]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(`Owner Name ${sentence}`)).toBeTruthy());
  });

  // BP-420. The consent a machine run rests on, so the record names who gave it and to whom
  it.each([
    ["kmk", "accepted the hand-over from kmk"],
    ["pm", "accepted the hand-over the PM made"],
    ["", "accepted the hand-over"],
  ])("says who accepted a hand-over and who had made it (%s)", async (from, sentence) => {
    api.get.mockResolvedValue([{ ...log, action: "handover_accepted", field: "assignedBy", oldValue: from, newValue: "" }]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(`Owner Name ${sentence}`)).toBeTruthy());
  });

  it.each([
    ["hold_taken", "", "took this task in an agent session"],
    ["hold_taken_over", "someone-gone", "took this task over in an agent session, after the one of someone-gone went quiet"],
    ["hold_taken_over", "", "took this task over in an agent session, after the last one went quiet"],
    ["hold_resumed", "", "carried on with this task in a new agent session"],
    ["hold_released", "", "gave this task back from an agent session"],
    ["hold_taken_back", "someone-gone", "took this task back from the agent session of someone-gone"],
    ["hold_taken_back", "", "took this task back from an agent session"],
  ])("says what an agent session's hold did (%s, %s)", async (action, from, sentence) => {
    api.get.mockResolvedValue([{ ...log, action, field: "hold", oldValue: from, newValue: "" }]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(`Owner Name ${sentence}`)).toBeTruthy());
  });

  it("says who answered an agent's question", async () => {
    api.get.mockResolvedValue([{ ...log, action: "question_answered", field: "", oldValue: "", newValue: "" }]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText("Owner Name answered the agent's question")).toBeTruthy());
  });

  it("says who asked for a run to end", async () => {
    api.get.mockResolvedValue([{ ...log, action: "stop_asked", field: "", oldValue: "", newValue: "" }]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText("Owner Name asked the machine to stop this run")).toBeTruthy());
  });

  it.each([
    ["plan_approved", "Owner Name approved the agent's plan"],
    ["plan_rejected", "Owner Name rejected the agent's plan"],
  ])("says who decided on an agent's plan (%s)", async (action, words) => {
    api.get.mockResolvedValue([{ ...log, action, field: "", oldValue: "", newValue: "" }]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(words)).toBeTruthy());
  });

  it("counts a rewrite of many criteria in one row", async () => {
    api.get.mockResolvedValue([{ ...log, action: "updated", field: "checklist", newValue: "37" }]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() =>
      expect(screen.getByText("Owner Name made 37 changes to the acceptance criteria at once")).toBeTruthy()
    );
  });

  it("shows a long criterion whole, so an edit near its end is visible", async () => {
    const before = "A".repeat(70);
    api.get.mockResolvedValue([{ ...log, action: "criterion_edited", field: "c1", oldValue: before, newValue: `${before} sorted` }]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() =>
      expect(screen.getByText(`Owner Name changed criterion “${before}” to “${before} sorted”`)).toBeTruthy()
    );
  });

  it.each([
    ["criterion_added", "", "Loads fast", "added criterion “Loads fast”"],
    ["criterion_removed", "Loads fast", "", "removed criterion “Loads fast”"],
    ["criterion_edited", "Loads", "Loads fast", "changed criterion “Loads” to “Loads fast”"],
    ["criterion_checked", "", "Loads fast", "checked criterion “Loads fast”"],
    ["criterion_unchecked", "", "Loads fast", "unchecked criterion “Loads fast”"],
    ["archived", "", "", "archived this task"],
    ["unarchived", "", "", "restored this task from the archive"],
  ])("says what %s did to which criterion", async (action, oldValue, newValue, sentence) => {
    api.get.mockResolvedValue([{ ...log, action, field: "c1", oldValue, newValue }]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(`Owner Name ${sentence}`)).toBeTruthy());
  });

  it("offers the whole of what a description said before, rather than a clipped sentence", async () => {
    const before = "A long first paragraph that is well over sixty characters in length.\nAnd a second line.";
    api.get.mockResolvedValue([
      { ...log, action: "updated", field: "description", oldValue: before, newValue: `${before} More.` },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(/edited the description/)).toBeTruthy());

    expect(screen.queryByText(/changed description from/)).toBeNull();
    expect(screen.getByText("What It Said Before")).toBeTruthy();
    expect(screen.getByText(/And a second line\./).textContent).toBe(before);
  });

  it("says a description was added when there was none before, with nothing to expand", async () => {
    api.get.mockResolvedValue([
      { ...log, action: "updated", field: "description", oldValue: "", newValue: "Now it says this" },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(/added a description/)).toBeTruthy());

    expect(screen.queryByText("What It Said Before")).toBeNull();
  });

  it("reads a project field called description as that field, not the task's description", async () => {
    api.get.mockResolvedValue([
      { ...log, action: "updated", field: "description", customField: true, oldValue: "a", newValue: "b" },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(/changed description from a to b/)).toBeTruthy());

    expect(screen.queryByText("What It Said Before")).toBeNull();
  });

  it("says a description was removed when the run ended with it empty", async () => {
    api.get.mockResolvedValue([{ ...log, action: "updated", field: "description", oldValue: "Old words", newValue: "", cleared: true }]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);

    await waitFor(() => expect(screen.getByText(/removed the description/)).toBeTruthy());
  });

  it("withdraws its count while it is hidden and out of date, rather than showing a stale number", async () => {
    api.get.mockResolvedValue([log]);
    const onCountChange = vi.fn();
    const { rerender } = render(
      <ActivityTimeline projectId="TP" taskId="t1" refreshKey={0} visible={false} onCountChange={onCountChange} />
    );
    await waitFor(() => expect(onCountChange).toHaveBeenLastCalledWith(1));

    rerender(<ActivityTimeline projectId="TP" taskId="t1" refreshKey={1} visible={false} onCountChange={onCountChange} />);

    expect(onCountChange).toHaveBeenLastCalledWith(null);
  });

  it("waits until it is shown to read again, and then reads once", async () => {
    api.get.mockResolvedValue([log]);
    const { rerender } = render(<ActivityTimeline projectId="TP" taskId="t1" refreshKey={0} visible={false} />);
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));

    rerender(<ActivityTimeline projectId="TP" taskId="t1" refreshKey={1} visible={false} />);
    rerender(<ActivityTimeline projectId="TP" taskId="t1" refreshKey={2} visible={false} />);
    expect(api.get).toHaveBeenCalledTimes(1);

    rerender(<ActivityTimeline projectId="TP" taskId="t1" refreshKey={2} visible />);
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));

    rerender(<ActivityTimeline projectId="TP" taskId="t1" refreshKey={2} visible={false} />);
    rerender(<ActivityTimeline projectId="TP" taskId="t1" refreshKey={2} visible />);
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it("marks a cleared value as empty rather than trailing off", async () => {
    api.get.mockResolvedValue([
      { ...log, action: "updated", field: "Difficulty", oldValue: "M", newValue: "" },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() =>
      expect(screen.getByText(/changed Difficulty from M to \(empty\)/)).toBeTruthy()
    );
  });

  // createNextRecurrence stores a sentence in newValue, not a value the field was set to
  it("renders the recurrence note as a note, not as a value the field changed to", async () => {
    api.get.mockResolvedValue([
      {
        ...log,
        action: "updated",
        field: "recurrence",
        oldValue: "",
        newValue: "Next occurrence created: CP-251",
      },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() =>
      expect(screen.getByText(/Next occurrence created: CP-251/)).toBeTruthy()
    );
    expect(screen.queryByText(/changed recurrence from/)).toBeNull();
  });

  // This branch newly routes free text through formatValue: on main only status values, which are
  // short, ever reached it. A title has no length limit.
  it("truncates a value too long to sit in a timeline row", async () => {
    const long = "x".repeat(200);
    api.get.mockResolvedValue([
      { ...log, action: "updated", field: "title", oldValue: "short", newValue: long },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(/changed title from short to/)).toBeTruthy());
    expect(screen.queryByText(new RegExp(long))).toBeNull();
    expect(screen.getByText(/x{60}…/)).toBeTruthy();
  });

  // Entries written before CP-250 carry no values at all
  it("keeps the plain wording for an entry that recorded no values", async () => {
    api.get.mockResolvedValue([{ ...log, action: "updated", field: "checklist" }]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(/updated checklist/)).toBeTruthy());
  });
});

/**
 * BP-586. `TaskActivityPanel` reconciles this panel in place on a task switch, so without a reset
 * and a sequence guard the task just left keeps its rows, its count and — if the new read fails —
 * a failure line over another task's history. The shape is the one BP-577 gave `Comments`.
 */
describe("ActivityTimeline across a task switch", () => {
  it("does not present the previous task's rows as this task's", async () => {
    api.get.mockResolvedValue([log]);
    const view = render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(/Owner Name/)).toBeTruthy());

    const pending: ((rows: unknown[]) => void)[] = [];
    api.get.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    view.rerender(<ActivityTimeline projectId="TP" taskId="t2" />);

    expect(screen.queryByText(/Owner Name/)).toBeNull();

    await act(async () => pending.forEach((resolve) => resolve([])));
    await waitFor(() => expect(screen.getByText(/No history yet/)).toBeTruthy());
  });

  it("ignores the previous task's read when it lands late", async () => {
    const pending: ((rows: unknown[]) => void)[] = [];
    api.get.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    const view = render(<ActivityTimeline projectId="TP" taskId="t1" />);

    view.rerender(<ActivityTimeline projectId="TP" taskId="t2" />);
    await act(async () => pending[pending.length - 1]([]));
    await waitFor(() => expect(screen.getByText(/No history yet/)).toBeTruthy());

    await act(async () => pending[0]([log]));

    expect(screen.queryByText(/Owner Name/)).toBeNull();
  });

  it("does not let the previous task's failure claim this task's history", async () => {
    const pending: { resolve: (rows: unknown[]) => void; reject: (e: Error) => void }[] = [];
    api.get.mockImplementation(
      () => new Promise((resolve, reject) => pending.push({ resolve, reject }))
    );
    const onCountChange = vi.fn();
    const view = render(
      <ActivityTimeline projectId="TP" taskId="t1" onCountChange={onCountChange} />
    );

    view.rerender(<ActivityTimeline projectId="TP" taskId="t2" onCountChange={onCountChange} />);
    await act(async () => pending[pending.length - 1].resolve([log]));
    await waitFor(() => expect(screen.getByText(/Owner Name/)).toBeTruthy());

    await act(async () => pending[0].reject(new Error("network")));

    expect(screen.queryByText(/Could not load/)).toBeNull();
    expect(screen.getByText(/Owner Name/)).toBeTruthy();
    // And the tab keeps the number the read that answered earned
    expect(onCountChange).toHaveBeenLastCalledWith(1);
  });

  it("withdraws the count it reported when the task changes", async () => {
    const onCountChange = vi.fn();
    api.get.mockResolvedValue([log]);
    const view = render(
      <ActivityTimeline projectId="TP" taskId="t1" onCountChange={onCountChange} />
    );
    await waitFor(() => expect(onCountChange).toHaveBeenCalledWith(1));

    api.get.mockImplementation(() => new Promise(() => {}));
    view.rerender(<ActivityTimeline projectId="TP" taskId="t2" onCountChange={onCountChange} />);

    expect(onCountChange).toHaveBeenLastCalledWith(null);
  });

  // The other half of that guard: mounting must not fire the read twice
  it("reads once on mount, not once per effect", async () => {
    api.get.mockResolvedValue([log]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);

    await waitFor(() => expect(screen.getByText(/Owner Name/)).toBeTruthy());
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  // The one reachable line the rest of these miss: a refresh that succeeds has to take the
  // failure sentence down with it, or it sits above rows that did load
  it("clears a failure when a refresh of the same task answers", async () => {
    api.get.mockRejectedValueOnce(new Error("network"));
    const view = render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(/Could not load/)).toBeTruthy());

    api.get.mockResolvedValue([log]);
    view.rerender(<ActivityTimeline projectId="TP" taskId="t1" refreshKey={1} />);

    await waitFor(() => expect(screen.getByText(/Owner Name/)).toBeTruthy());
    expect(screen.queryByText(/Could not load/)).toBeNull();
  });

  // A refresh of the same task is not a switch: what is on screen belongs to it either way
  it("keeps the rows on screen while a refresh of the same task runs", async () => {
    api.get.mockResolvedValue([log]);
    const view = render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(/Owner Name/)).toBeTruthy());

    api.get.mockImplementation(() => new Promise(() => {}));
    view.rerender(<ActivityTimeline projectId="TP" taskId="t1" refreshKey={1} />);

    expect(screen.getByText(/Owner Name/)).toBeTruthy();
  });

  // BP-582, the same shape as Comments next door: the tab draws this number, and a read that
  // failed is no evidence for the one before it
  it("withdraws the count when a later read fails", async () => {
    const onCountChange = vi.fn();
    api.get.mockResolvedValue([log]);
    const view = render(
      <ActivityTimeline projectId="TP" taskId="t1" refreshKey={0} onCountChange={onCountChange} />
    );
    await waitFor(() => expect(onCountChange).toHaveBeenCalledWith(1));

    api.get.mockRejectedValue(new Error("the read that never answered"));
    view.rerender(
      <ActivityTimeline projectId="TP" taskId="t1" refreshKey={1} onCountChange={onCountChange} />
    );

    await waitFor(() => expect(onCountChange).toHaveBeenLastCalledWith(null));
  });

  /**
   * BP-582 review. Comments trades its withdrawn number for a Retry; History traded it for nothing,
   * so the only ways back were changing task or posting a comment. And with no reading state, an
   * in-flight read claimed "No history yet" — the very defect BP-577 fixed next door.
   */
  it("offers the read again rather than a sentence and nothing", async () => {
    api.get.mockRejectedValueOnce(new Error("network"));
    render(<ActivityTimeline projectId="TP" taskId="t1" />);

    await waitFor(() => expect(screen.getByTestId("history-error")).toBeTruthy());
    expect(screen.queryByText(/No history yet/)).toBeNull();

    api.get.mockResolvedValue([log]);
    await act(async () => {
      screen.getByRole("button", { name: "Retry" }).click();
    });

    await waitFor(() => expect(screen.getByText(/Owner Name/)).toBeTruthy());
    expect(screen.queryByTestId("history-error")).toBeNull();
  });

  it("claims nothing about the history while it is still being read", async () => {
    api.get.mockImplementation(() => new Promise(() => {}));
    render(<ActivityTimeline projectId="TP" taskId="t1" />);

    expect(screen.queryByText(/No history yet/)).toBeNull();
  });

  // The control: a task nothing has happened to still says so
  it("still says there is none when the read answers with none", async () => {
    api.get.mockResolvedValue([]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);

    await waitFor(() => expect(screen.getByText(/No history yet/)).toBeTruthy());
  });
});

/**
 * BP-628. A sync giving a task a pull request, or taking one away, used to leave no trace on the
 * task at all — so "there was a pull request here last week" had nowhere to look.
 */
describe("ActivityTimeline — what a sync did to the links", () => {
  const PR = "https://github.com/example/board/pull/412";

  it("names what was linked, by address", async () => {
    api.get.mockResolvedValue([
      { ...log, action: "pr_linked", field: "linkedPRs", oldValue: "", newValue: PR },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() =>
      expect(
        screen.getByText("Owner Name linked example/board#412")
      ).toBeTruthy()
    );
  });

  it("names who approved which pull request, and who withdrew it (BP-1290)", async () => {
    const commit = "abc1234def5678";
    api.get.mockResolvedValue([
      { ...log, _id: "given", action: "approval_given", field: "approval", oldValue: `${commit} main`, newValue: PR },
      { ...log, _id: "withdrawn", action: "approval_withdrawn", field: "approval", oldValue: `${commit} release/2.0`, newValue: PR },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText("Owner Name approved example/board#412, going into main")).toBeTruthy());
    expect(screen.getByText("Owner Name withdrew the approval of example/board#412, going into release/2.0")).toBeTruthy();
  });

  it.each([
    ["https://gitlab.com/group/sub/project/-/merge_requests/41", "group/sub/project!41"],
    ["https://git.example.com/group/project/merge_requests/41/", "group/project!41"],
    ["https://github.com/Example/board/pull/41", "Example/board#41"],
    ["https://github.com/example/board/issues/41", "github.com/example/board/issues/41"],
  ])("shortens %s to %s, with the whole of it as the row's title", async (address, label) => {
    api.get.mockResolvedValue([
      { ...log, _id: "1", action: "pr_linked", field: "linkedPRs", oldValue: "", newValue: address },
      { ...log, _id: "2", action: "pr_unlinked", field: "linkedPRs", oldValue: address, newValue: "" },
      { ...log, _id: "3", action: "approval_given", field: "approval", oldValue: "abc1234def", newValue: address },
      { ...log, _id: "4", action: "comment_added" },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(`Owner Name linked ${label}`).title).toBe(address));
    expect(screen.getByText(`Owner Name unlinked ${label}`).title).toBe(address);
    expect(screen.getByText(`Owner Name approved ${label}`).title).toBe(address);
    expect(screen.getByText("Owner Name added a comment").hasAttribute("title")).toBe(false);
  });

  it("names what was taken away", async () => {
    api.get.mockResolvedValue([
      { ...log, action: "pr_unlinked", field: "linkedPRs", oldValue: PR, newValue: "" },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() =>
      expect(
        screen.getByText("Owner Name unlinked example/board#412")
      ).toBeTruthy()
    );
  });

  // A scheduled round has nobody to name, and the row is written anyway — so the absence has to
  // read as the sync rather than as the deleted account it looks identical to
  it("reads a link row with no user as the sync", async () => {
    api.get.mockResolvedValue([
      { ...log, user: null, action: "pr_unlinked", field: "linkedPRs", oldValue: PR, newValue: "" },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() =>
      expect(screen.getByText(/^The repository sync unlinked /)).toBeTruthy()
    );
  });

  // The control for the line above: the same absence on any other action is still a lost author
  it("still calls a missing author Deleted user everywhere else", async () => {
    api.get.mockResolvedValue([{ ...log, user: null, action: "comment_added" }]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText("Deleted user added a comment")).toBeTruthy());
  });

  // `formatValue` cuts the tail, which on a pull request url is the repository and the number
  it("shortens a long address from the front, keeping the number", async () => {
    const long = `https://github.example.com/a-rather-long-organisation-name-of-many-words/and-its-even-longer-repository/pull/12345`;
    api.get.mockResolvedValue([
      { ...log, action: "pr_linked", field: "linkedPRs", oldValue: "", newValue: long },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText(/….*-longer-repository#12345$/)).toBeTruthy());
  });
});

/**
 * BP-658. One link writes a row at both ends, and `field` carries the relation as THIS task
 * experiences it — so the parent's row and the child's row are the same write read from opposite
 * sides, and neither may render as the other.
 */
describe("ActivityTimeline — what a link did to this task", () => {
  it("reads a gained child from the parent's side", async () => {
    api.get.mockResolvedValue([
      { ...log, action: "link_added", field: "parent_of", oldValue: "", newValue: "BP-11" },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() =>
      expect(screen.getByText("Owner Name made this task the parent of BP-11")).toBeTruthy()
    );
  });

  it("reads the same write from the child's side as a gained parent", async () => {
    api.get.mockResolvedValue([
      { ...log, action: "link_added", field: "child_of", oldValue: "", newValue: "BP-10" },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() =>
      expect(screen.getByText("Owner Name made BP-10 the parent of this task")).toBeTruthy()
    );
  });

  // The epic nobody named in the call: this row is the only place it is written down
  it("names the child an epic lost", async () => {
    api.get.mockResolvedValue([
      { ...log, action: "link_removed", field: "parent_of", oldValue: "BP-11", newValue: "" },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() =>
      expect(screen.getByText("Owner Name removed BP-11 from this task's children")).toBeTruthy()
    );
  });

  it("distinguishes a blocker from the task it blocks", async () => {
    api.get.mockResolvedValue([
      { ...log, _id: "l1", action: "link_added", field: "blocked_by", oldValue: "", newValue: "BP-2" },
      { ...log, _id: "l2", action: "link_added", field: "blocks", oldValue: "", newValue: "BP-3" },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() =>
      expect(screen.getByText("Owner Name marked this task as blocked by BP-2")).toBeTruthy()
    );
    expect(screen.getByText("Owner Name marked BP-3 as blocked by this task")).toBeTruthy();
  });

  it("reads a duplicate from both sides", async () => {
    api.get.mockResolvedValue([
      { ...log, _id: "l1", action: "link_added", field: "duplicates", oldValue: "", newValue: "BP-2" },
      {
        ...log,
        _id: "l2",
        action: "link_removed",
        field: "duplicated_by",
        oldValue: "BP-3",
        newValue: "",
      },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() =>
      expect(screen.getByText("Owner Name marked this task as a duplicate of BP-2")).toBeTruthy()
    );
    expect(screen.getByText("Owner Name removed BP-3 as a duplicate of this task")).toBeTruthy();
  });

  // The control: an unknown action still falls through to the generic line rather than
  // rendering as a link with an empty other end
  it("does not read an unrelated action as a link", async () => {
    api.get.mockResolvedValue([{ ...log, action: "something_else" }]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() =>
      expect(screen.getByText("Owner Name performed an action")).toBeTruthy()
    );
  });

  /**
   * The other half of that control, and the one the first draft missed: a KNOWN action whose
   * `field` is not a direction this app writes. `field` carries no enum in the schema and the
   * component casts it, so an old or hand-written row reaches the phrasing — and before the
   * default branch it rendered an icon, a timestamp and no sentence at all.
   */
  it("still says something when the direction is one it does not know", async () => {
    api.get.mockResolvedValue([
      { ...log, action: "link_added", field: "", oldValue: "", newValue: "BP-2" },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);
    await waitFor(() =>
      expect(
        screen.getByText("Owner Name added a dependency between this task and BP-2")
      ).toBeTruthy()
    );
    // and it does not pass itself off as the `relates` row it used to be worded as
    expect(screen.queryByText("Owner Name linked this task to BP-2")).toBeNull();
  });

  // `⚯` was legible in a browser and two loose rings at 12px. This pins the glyph to the set the
  // rest of the table already renders, and the removal to the one every other removal uses.
  it("draws a link with a glyph this table already proves, and a removal with the removal mark", async () => {
    api.get.mockResolvedValue([
      { ...log, _id: "l1", action: "link_added", field: "relates", newValue: "BP-2" },
      { ...log, _id: "l2", action: "link_removed", field: "relates", oldValue: "BP-3" },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);

    await waitFor(() => expect(screen.getByText("↗")).toBeTruthy());
    expect(screen.getByText("×")).toBeTruthy();
    // Decoration: the sentence beside it already says what happened
    expect(screen.getByText("↗").getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByText("×").className).toContain("text-danger");
  });
});

// BP-942
describe("what the PM agent did", () => {
  it("is said to be the AI's, and a person's is not", async () => {
    api.get.mockResolvedValue([
      { ...log, _id: "l-pm", user: { _id: "pm1", username: "pm", fullName: "PM Agent" } },
      { ...log, _id: "l-person" },
    ]);
    render(<ActivityTimeline projectId="TP" taskId="t1" />);

    await waitFor(() => expect(screen.getByText(/PM Agent \(AI\) created this task/)).toBeTruthy());
    expect(screen.getByText(/Owner Name created this task/).textContent).not.toContain("(AI)");
  });
});
