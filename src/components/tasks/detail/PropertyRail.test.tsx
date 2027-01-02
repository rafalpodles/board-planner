// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, act, fireEvent, within } from "@testing-library/react";
import { PropertyRail } from "./PropertyRail";
import type { TaskDraft } from "./useTaskEditor";
import { ApiCustomField, ApiSprint, ApiTask, ApiUser } from "@/types";
import type { AnyColumn } from "@/lib/columns";
import { pinTimezone } from "@/lib/testing/pin-timezone";

afterEach(cleanup);

const draft: TaskDraft = {
  title: "A task",
  description: "",
  priority: "medium",
  category: "user-story",
  assignee: null,
  dueDate: null,
  checklist: [],
  sprint: null,
  agent: null,
  recurrence: null,
  customFieldValues: {},
};

// Not the seeded seven: with those the approved column is literally called "todo" and the active
// one "in_progress", so an implementation comparing ids rather than roles would pass every case
const BOARD: AnyColumn[] = [
  { id: "someday", label: "Someday", color: "#888", role: "backlog", order: 0 },
  { id: "ready", label: "Ready", color: "#888", role: "approved", order: 1 },
  { id: "doing", label: "Doing", color: "#888", role: "active", order: 2 },
  { id: "checking", label: "Checking", color: "#888", role: "review", order: 3 },
  { id: "shipped", label: "Shipped", color: "#888", role: "done", order: 4 },
];

const users = [
  { _id: "u1", username: "owner", fullName: "Owner Name" },
  { _id: "u2", username: "claude", fullName: "Claude Code" },
] as ApiUser[];

const sprints = [
  { _id: "s1", name: "Sprint 14", status: "active" },
  { _id: "s2", name: "Sprint 13", status: "completed" },
] as ApiSprint[];

function field(over: Partial<ApiCustomField>): ApiCustomField {
  return {
    _id: "f1",
    name: "Team",
    fieldType: "dropdown",
    options: [{ id: "o1", value: "Platform", color: "#888", order: 0 }],
    required: false,
    order: 0,
    showOnCard: false,
    showInList: false,
    filterable: false,
    archived: false,
    ...over,
  } as ApiCustomField;
}

/** This board. A project agent belonging to any other must not be offered here. */
const PROJECT_ID = "p-this-board";

function renderRail(over: Partial<React.ComponentProps<typeof PropertyRail>> = {}) {
  const set = vi.fn();
  render(
    <PropertyRail
      draft={draft}
      set={set}
      users={users}
      sprints={sprints}
      agents={[]}
      agentsStatus="loaded"
      projectId={PROJECT_ID}
      categories={[
        { _id: "c1", name: "user-story", color: "#3b82f6" },
        { _id: "c2", name: "bug", color: "#ef4444" },
      ]}
      customFields={[]}
      stored={{ agent: null, assignee: null, assignedBy: null, status: "todo" }}
      onAcceptHandover={async () => {}}
      currentUsername="owner"
      reporter="Claude Code"
      archived={false}
      canDelete
      onArchive={() => {}}
      onRestore={() => {}}
      onDelete={() => {}}
      {...over}
    />
  );
  return set;
}

// Picker rows are comboboxes; the two that open something other than a list of options
// — Due date, Repeats — stay plain buttons
async function openRow(label: string | RegExp) {
  const row = [...screen.getAllByRole("combobox"), ...screen.getAllByRole("button")].find((b) =>
    typeof label === "string" ? b.textContent?.startsWith(label) : label.test(b.textContent || "")
  );
  await act(async () => row!.click());
  return row!;
}

async function pick(name: RegExp) {
  const option = screen.getAllByRole("option").find((o) => name.test(o.textContent || ""));
  await act(async () => option!.click());
}

describe("PropertyRail", () => {
  it("edits the assignee by username, which is what the API takes", async () => {
    const set = renderRail();
    await openRow("Assignee");
    await pick(/Owner Name/);
    expect(set).toHaveBeenCalledWith("assignee", "owner");
  });

  it("offers no reader as an assignee, but keeps one the task already has (BP-1180)", async () => {
    const withReader = [...users, { _id: "u3", username: "vic", fullName: "Vic Viewer", assignable: false }] as ApiUser[];
    renderRail({ users: withReader });
    await openRow("Assignee");
    expect(screen.getAllByRole("option").some((o) => /Vic Viewer/.test(o.textContent || ""))).toBe(false);
    expect(screen.getAllByRole("option").some((o) => /Owner Name/.test(o.textContent || ""))).toBe(true);
    cleanup();

    renderRail({ users: withReader, draft: { ...draft, assignee: "vic" } });
    await openRow("Assignee");
    expect(screen.getAllByRole("option").some((o) => /Vic Viewer/.test(o.textContent || ""))).toBe(true);
  });

  /**
   * BP-400. A member's roster is not the instance's: the picker offers only people who reach this
   * board, so the person already on the task can legitimately be absent from it. Combobox resolves
   * its closed-state label out of `options` and hands `undefined` when nothing matches, so an
   * absent assignee rendered as "Unassigned" — the rail saying the task belongs to nobody while the
   * server has it assigned. ListView carries a comment about exactly this and compensates; this row
   * did not.
   */
  it("names an assignee the roster does not contain, rather than reading as unassigned", () => {
    renderRail({
      users: [],
      draft: { ...draft, assignee: "kasia" },
      stored: {
        agent: null,
        assignee: { _id: "u9", username: "kasia", fullName: "Kasia Nowak" },
        assignedBy: null,
        status: "todo",
      } as React.ComponentProps<typeof PropertyRail>["stored"],
    });

    const row = screen
      .getAllByRole("combobox")
      .find((b) => b.textContent?.startsWith("Assignee"))!;
    expect(row.textContent).toContain("Kasia Nowak");
    expect(row.textContent).not.toContain("Unassigned");
  });

  it("clears the assignee to null rather than an empty string", async () => {
    const set = renderRail({ draft: { ...draft, assignee: "owner" } });
    await openRow("Assignee");
    await pick(/Unassigned/);
    expect(set).toHaveBeenCalledWith("assignee", null);
  });

  it("edits the priority", async () => {
    const set = renderRail();
    await openRow("Priority");
    await pick(/Urgent/);
    expect(set).toHaveBeenCalledWith("priority", "urgent");
  });

  it("offers only the project's own categories", async () => {
    renderRail();
    await openRow("Type");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
      "user-story",
      "bug",
    ]);
  });

  // Recurrence is not a custom field; it belongs with the rest of the details
  it("puts Repeats in the details and reads it back in words", () => {
    renderRail({
      draft: { ...draft, recurrence: { frequency: "weekly", interval: 2, endDate: null } },
    });
    expect(screen.getByText("Every 2 weeks")).toBeTruthy();
  });

  // BP-463: a series had no way to end, so it repeated until somebody remembered to turn it off
  it("reads back the day a series stops", () => {
    renderRail({
      draft: { ...draft, recurrence: { frequency: "weekly", interval: 1, endDate: "2026-12-31" } },
    });
    expect(screen.getByText(/Every week until/)).toBeTruthy();
  });

  // Two renders rather than two events on one: the input is controlled by the draft, which does not
  // move when `set` is a spy, so a second `fireEvent.change` back to "" is a no-op — the DOM value
  // React re-rendered is already "". Written as one test it passed on the first assertion and
  // never reached the second.
  it("gives a repeating task an end", async () => {
    const recurrence = { frequency: "weekly" as const, interval: 1, endDate: null };
    const set = renderRail({ draft: { ...draft, recurrence } });
    await openRow("Repeats");

    fireEvent.change(screen.getByLabelText("Repeats until"), { target: { value: "2026-12-31" } });
    expect(set).toHaveBeenCalledWith("recurrence", { ...recurrence, endDate: "2026-12-31" });
  });

  it("clears an end back to a series with no end", async () => {
    const recurrence = { frequency: "weekly" as const, interval: 1, endDate: "2026-12-31" };
    const set = renderRail({ draft: { ...draft, recurrence } });
    await openRow("Repeats");

    fireEvent.change(screen.getByLabelText("Repeats until"), { target: { value: "" } });
    expect(set).toHaveBeenCalledWith("recurrence", { ...recurrence, endDate: null });
  });

  // `max` on the input stops neither typing nor pasting, and the server refuses anything above it
  it("clamps a pasted interval to the maximum it advertises", async () => {
    const recurrence = { frequency: "weekly" as const, interval: 1, endDate: null };
    const set = renderRail({ draft: { ...draft, recurrence } });
    await openRow("Repeats");

    const every = screen.getByRole("spinbutton");
    fireEvent.change(every, { target: { value: "400" } });

    expect(set).toHaveBeenCalledWith("recurrence", { ...recurrence, interval: 365 });
  });

  it("says Never when a task does not repeat", () => {
    renderRail();
    expect(screen.getByText("Never")).toBeTruthy();
  });

  it("keeps a completed sprint readable but not selectable", async () => {
    renderRail({ draft: { ...draft, sprint: "s2" } });
    expect(screen.getByText("Sprint 13")).toBeTruthy();
    await openRow("Sprint");
    const options = screen.getAllByRole("option").map((o) => o.textContent);
    expect(options.some((o) => o?.includes("Sprint 14"))).toBe(true);
    expect(options.some((o) => o?.includes("Sprint 13"))).toBe(false);
  });

  it("renders a group from the project's custom fields", async () => {
    const set = renderRail({ customFields: [field({})] });
    expect(screen.getByText("Custom Fields")).toBeTruthy();
    await openRow("Team");
    await pick(/Platform/);
    expect(set).toHaveBeenCalledWith("customFieldValues", { f1: "o1" });
  });

  it("leaves the custom fields group out when the project defines none", () => {
    renderRail();
    expect(screen.queryByText("Custom Fields")).toBeNull();
  });

  // Losing the marker along with the form would make a required field look optional
  it("marks a required custom field", () => {
    renderRail({ customFields: [field({ required: true })] });
    expect(screen.getByText("Team *")).toBeTruthy();
  });

  // CP-214 turned Difficulty into an ordinary project field, so it arrives through
  // the custom-fields group like any other
  it("renders a migrated field as a plain custom field", async () => {
    const set = renderRail({
      customFields: [
        field({
          _id: "f2",
          name: "Difficulty",
          options: [{ id: "XL", value: "XL", color: "#f87171", order: 0 }],
        }),
      ],
    });
    expect(screen.getByText("Custom Fields")).toBeTruthy();
    await openRow("Difficulty");
    await pick(/^XL$/);
    expect(set).toHaveBeenCalledWith("customFieldValues", { f2: "XL" });
  });

  // The rail names the field on the left, so the control shows no label of its own —
  // which is exactly how a switch ends up with no accessible name at all
  it("gives a yes/no field a switch that still carries the field's name", async () => {
    const set = renderRail({
      customFields: [field({ _id: "f4", name: "Spike?", fieldType: "checkbox", options: [] })],
    });
    const toggle = screen.getByRole("switch", { name: "Spike?" }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    await act(async () => toggle.click());
    expect(set).toHaveBeenCalledWith("customFieldValues", { f4: true });
  });

  it("rounds a number field's floating-point value for display", () => {
    renderRail({
      customFields: [field({ _id: "f3", name: "Estimate", fieldType: "number", options: [] })],
      draft: { ...draft, customFieldValues: { f3: 0.6000000000000001 } },
    });
    expect((screen.getByLabelText("Estimate") as HTMLInputElement).value).toBe("0.6");
  });

  // The rail used to be a display, so rounding there cost nothing. It is an editor now:
  // committing the rounded value would quietly drop the precision the task actually holds
  it("shows a number field's real value once it is being edited", async () => {
    renderRail({
      customFields: [field({ _id: "f3", name: "Estimate", fieldType: "number", options: [] })],
      draft: { ...draft, customFieldValues: { f3: 0.6000000000000001 } },
    });
    const input = screen.getByLabelText("Estimate") as HTMLInputElement;
    await act(async () => fireEvent.focus(input));
    expect(input.value).toBe("0.6000000000000001");
    await act(async () => fireEvent.blur(input));
    expect(input.value).toBe("0.6");
  });

  // A field with nothing to choose from is typed in the row; a popup would put a second
  // box on top of the one already showing the value
  it("edits a free-text field in the row rather than behind a picker", async () => {
    const set = renderRail({
      customFields: [field({ _id: "f5", name: "Notes", fieldType: "text", options: [] })],
    });
    const input = screen.getByLabelText("Notes") as HTMLInputElement;
    expect(input.placeholder).toBe("Empty");
    await act(async () =>
      fireEvent.change(input, { target: { value: "a note" } })
    );
    expect(set).toHaveBeenCalledWith("customFieldValues", { f5: "a note" });
  });

  it("stores a number field as a number, and clears it to empty rather than zero", async () => {
    const set = renderRail({
      customFields: [field({ _id: "f3", name: "Estimate", fieldType: "number", options: [] })],
      draft: { ...draft, customFieldValues: { f3: 3 } },
    });
    const input = screen.getByLabelText("Estimate") as HTMLInputElement;
    await act(async () => fireEvent.change(input, { target: { value: "8" } }));
    expect(set).toHaveBeenCalledWith("customFieldValues", { f3: 8 });
    await act(async () => fireEvent.change(input, { target: { value: "" } }));
    expect(set).toHaveBeenCalledWith("customFieldValues", { f3: "" });
  });

  it("announces a picker row as the listbox it opens", async () => {
    renderRail();
    const row = await openRow("Priority");
    expect(row.getAttribute("aria-haspopup")).toBe("listbox");
    expect(row.getAttribute("aria-expanded")).toBe("true");
  });

  it("announces a row that opens something other than a list as a dialog", async () => {
    renderRail();
    const row = await openRow("Repeats");
    expect(row.getAttribute("aria-haspopup")).toBe("dialog");
    expect(row.getAttribute("aria-expanded")).toBe("true");
  });

  // The tick is drawn, not typed: a "✓" in every row's text would be read out with
  // the label and would land in any assertion on an option's name
  it("keeps the selection tick out of the option's text", async () => {
    renderRail();
    await openRow("Priority");
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["Low", "Medium", "High", "Urgent"]);
    expect(options.find((o) => o.textContent === "Medium")?.getAttribute("aria-selected")).toBe(
      "true"
    );
  });

  it("tints the type chip with the project's own colour for that category", () => {
    renderRail({ draft: { ...draft, category: "bug" } });
    const chip = screen.getByText("bug");
    expect(chip.getAttribute("style")).toContain("#ef4444");
  });

  it("names the reporter and keeps delete at the end", () => {
    const onDelete = vi.fn();
    renderRail({ onDelete });
    expect(screen.getByText(/Reported by Claude Code/)).toBeTruthy();
    screen.getByRole("button", { name: "Delete Task" }).click();
    expect(onDelete).toHaveBeenCalled();
  });

  // BP-915: the server refuses a delete from anybody but the board's owner, so offering the button
  // to a member is a control that can only answer 403
  it("does not render Delete for somebody who is not the board's owner, and still offers Archive", () => {
    const onArchive = vi.fn();
    renderRail({ canDelete: false, onArchive });

    expect(screen.queryByRole("button", { name: "Delete Task" })).toBeNull();
    screen.getByRole("button", { name: "Archive Task" }).click();
    expect(onArchive).toHaveBeenCalled();
  });

  it("offers Restore, not Archive, on an archived task", () => {
    const onRestore = vi.fn();
    renderRail({ archived: true, onRestore });

    expect(screen.queryByRole("button", { name: "Archive Task" })).toBeNull();
    screen.getByRole("button", { name: "Restore Task" }).click();
    expect(onRestore).toHaveBeenCalled();
  });
});

/**
 * The agent decides what runs on the operator's machine. BP-345 made this row read-only for anyone
 * below instance admin, because choosing an agent could then arm somebody else's machine; BP-358
 * moved that boundary into the claim — assignee === assignedBy === the machine's owner — and the
 * row went back to being an ordinary editable field for whoever may edit the task.
 */
describe("the Agent row", () => {
  const AGENTS = [
    { _id: "a1", name: "Default", scope: "global", description: "" },
    { _id: "a2", name: "With security review", scope: "global", description: "" },
  ] as never;

  // queryAllByRole, not getAllByRole: the latter throws on zero matches, which made this helper
  // depend on unrelated rows being present
  function agentRow() {
    return [...screen.queryAllByRole("combobox"), ...screen.queryAllByRole("button")].find((el) =>
      (el.textContent || "").startsWith("Agent")
    );
  }

  /**
   * A control, not a label. The version of this that asserted only the words "No agent" passed with
   * the read-only row on screen, because that row rendered the same words — what distinguishes the
   * two is whether there is anything to open.
   */
  it("is a picker, and shows the chosen agent in it", () => {
    renderRail({ agents: AGENTS, draft: { ...draft, agent: "a2" } });

    expect(agentRow()?.getAttribute("role")).toBe("combobox");
    expect(agentRow()?.textContent).toContain("With security review");
  });

  // The read-only branch had its own empty state, telling the reader that handing work to a machine
  // was not theirs to do. There is no such reader left, and leaving that sentence in the product
  // would be refusing somebody a thing they can now simply do.
  it("offers the picker with nothing chosen either, and no note about who may", () => {
    renderRail({ agents: AGENTS });

    expect(agentRow()?.getAttribute("role")).toBe("combobox");
    expect(screen.queryByTestId("agent-not-yours")).toBeNull();
    expect(screen.getByText("Agent").closest("div")?.textContent).not.toMatch(/admin/i);
  });

  // "Project default" was honest while an empty field fell back to the project's agent. Since BP-358
  // it means nobody takes the task, and the label has to say so — this is the only signal that a task
  // is one a person is doing.
  it("names the empty option for what it now means", async () => {
    renderRail({ agents: AGENTS });

    expect(screen.getByText("Agent").closest("div")?.textContent).toContain("No agent");
  });

  it("offers it as the first choice, so handing work to a machine stays deliberate", async () => {
    renderRail({ agents: AGENTS });
    await openRow("Agent");

    expect(screen.getAllByRole("option")[0].textContent).toContain("No agent");
  });

  // The project's default stops being what runs and becomes what is offered first. Without this the
  // setting has no job at all once the fallback is gone.
  it("offers the project's default ahead of the other agents", async () => {
    renderRail({ agents: AGENTS, projectDefaultAgent: "a2" });
    await openRow("Agent");

    const options = screen.getAllByRole("option").map((o) => o.textContent);
    expect(options[0]).toContain("No agent");
    expect(options[1]).toContain("With security review");
  });

  // Nothing checked what picking the empty option actually sends. It is inert today only because
  // updateTask normalises "" to null before the write, which is pinned in task-service.test.ts —
  // this is the other half. If the picker ever sent "" straight through to a caller that does not
  // normalise, it would reach an ObjectId ref as an empty string.
  it("sends null when the empty option is picked, never an empty string", async () => {
    const set = renderRail({ agents: AGENTS, draft: { ...draft, agent: "a2" } });
    await openRow("Agent");
    await pick(/No agent/);

    expect(set).toHaveBeenCalledWith("agent", null);
  });

  it("sends the id when a real agent is picked", async () => {
    const set = renderRail({ agents: AGENTS });
    await openRow("Agent");
    await pick(/With security review/);

    expect(set).toHaveBeenCalledWith("agent", "a2");
  });

  /**
   * `agentUsableOnProject` runs a personal agent only on a task its owner assigned to themselves —
   * anyone may compose one, so its steps are a composition nobody vetted, and a `merge` step merges
   * whatever the prompt around it says. Offering one anywhere else would be a control that 400s on
   * click: the reader is told what the server refused, and retrying fails the same way.
   *
   * `/api/agents` only ever answers with the reader's OWN user-scoped agents, so `scope: "user"`
   * in this list always means mine.
   */
  /**
   * BP-456. `/api/agents` answers with the project agents of every project the reader can reach —
   * every one of them, for an instance admin — and the server refuses any whose project is not
   * this task's. Offered here they were a control that 400s on click.
   */
  describe("and a project agent, which belongs to one board", () => {
    const OURS = { _id: "a4", name: "Our board's agent", scope: "project", projectId: PROJECT_ID };
    const THEIRS = { _id: "a5", name: "Other board's agent", scope: "project", projectId: "p-elsewhere" };
    const BOTH = [
      ...(AGENTS as unknown as Record<string, unknown>[]),
      OURS,
      THEIRS,
    ] as never;

    async function agentOptions() {
      await openRow("Agent");
      return screen.getAllByRole("option").map((o) => o.textContent || "");
    }

    it("offers this board's own, and withholds the other board's", async () => {
      renderRail({ agents: BOTH });

      const options = (await agentOptions()).join("|");
      // The control: withholding everything would satisfy the line below just as well
      expect(options).toContain("Our board's agent");
      expect(options).not.toContain("Other board's agent");
    });

    it("still names the other board's agent when the task is already carrying it", async () => {
      renderRail({ agents: BOTH, draft: { ...draft, agent: "a5" } });

      // Hiding the current value would render "No agent" over a task that is carrying one —
      // the same lie the personal-agent rule above is careful to avoid
      expect((await agentOptions()).join("|")).toContain("Other board's agent");
    });

    it("does not blame the missing row on the reader's own agents", async () => {
      renderRail({ agents: BOTH });
      await openRow("Agent");

      // The notice says "your own agents are not offered here". A list shortened by another
      // board's agent is a different fact, and there are no personal agents in this list at all.
      expect(screen.queryByTestId("personal-agents-withheld")).toBeNull();
    });

    it("still says it when a personal agent is withheld beside the other board's", async () => {
      // The positive control for the test above: absent-because-nothing-rendered and
      // absent-because-the-rule-says-so look identical, so the sentence has to be shown to
      // appear in the case it is actually about — with both kinds withheld at once.
      const ALSO_SOMEBODY_ELSES = [
        ...(BOTH as unknown as Record<string, unknown>[]),
        { _id: "a6", name: "Their own agent", scope: "user", description: "" },
      ] as never;
      renderRail({ agents: ALSO_SOMEBODY_ELSES, currentUsername: "owner" });
      await openRow("Agent");

      expect(screen.queryByTestId("personal-agents-withheld")).not.toBeNull();
      const options = screen.getAllByRole("option").map((o) => o.textContent || "").join("|");
      expect(options).toContain("Our board's agent");
      expect(options).not.toContain("Their own agent");
      expect(options).not.toContain("Other board's agent");
    });
  });

  describe("and a personal agent, which the server runs only on its owner's own task", () => {
    const MINE = [
      ...(AGENTS as unknown as { _id: string; name: string; scope: string }[]),
      { _id: "a3", name: "My own agent", scope: "user", description: "" },
    ] as never;

    async function agentOptions() {
      await openRow("Agent");
      return screen.getAllByRole("option").map((o) => o.textContent || "");
    }

    it("offers it on a task assigned to me", async () => {
      renderRail({ agents: MINE, draft: { ...draft, assignee: "owner" }, currentUsername: "owner" });

      expect((await agentOptions()).join("|")).toContain("My own agent");
      expect(screen.queryByTestId("personal-agents-withheld")).toBeNull();
    });

    // The shape the server refuses. Asserted on the option list rather than on the note, so a
    // version that printed the sentence and still offered the control would fail.
    it("withholds it on a task assigned to somebody else", async () => {
      renderRail({ agents: MINE, draft: { ...draft, assignee: "claude" }, currentUsername: "owner" });

      expect((await agentOptions()).join("|")).not.toContain("My own agent");
    });

    // …and the other half: withholding it without saying so is the silent refusal, just moved
    it("says why it is not there, rather than shortening the list in silence", async () => {
      renderRail({ agents: MINE, draft: { ...draft, assignee: "claude" }, currentUsername: "owner" });

      expect(screen.getByTestId("personal-agents-withheld").textContent).toMatch(
        /personal agent only runs on a task you have assigned to yourself/i
      );
    });

    // Nobody's task is not my task, and it is also what a released task looks like
    it("withholds it on an unassigned task", async () => {
      renderRail({ agents: MINE, currentUsername: "owner" });

      expect((await agentOptions()).join("|")).not.toContain("My own agent");
      expect(screen.queryByTestId("personal-agents-withheld")).not.toBeNull();
    });

    /**
     * The draft, not the stored task: auto-save sends every edited field in one PUT, and the server
     * judges the assignee that write LEAVES. Keyed on the stored value, taking a task on and
     * picking your own agent in the same visit would offer nothing until the page reloaded.
     */
    it("offers it as soon as the draft assigns the task to me, before anything is saved", async () => {
      renderRail({
        agents: MINE,
        draft: { ...draft, assignee: "owner" },
        stored: { agent: null, assignee: null, assignedBy: null, status: "todo" },
        currentUsername: "owner",
      });

      expect((await agentOptions()).join("|")).toContain("My own agent");
    });

    /**
     * Filtering the list must not filter what the task is carrying. A personal agent can outlive
     * the pairing — reassigning a task does not re-check its agent — and a row rendering "No agent"
     * over a task that has one is the diagnostic this branch spent two rounds removing.
     */
    it("still names the agent already on the task, even when it would not be offered", async () => {
      renderRail({
        agents: MINE,
        draft: { ...draft, assignee: "claude", agent: "a3" },
        currentUsername: "owner",
      });

      expect(
        [...screen.queryAllByRole("combobox")]
          .find((el) => (el.textContent || "").startsWith("Agent"))
          ?.textContent
      ).toContain("My own agent");
    });

    // Nothing to withhold, nothing to explain: the note must not appear on a board whose agents are
    // all the project's or the instance's
    it("says nothing when there is no personal agent to withhold", () => {
      renderRail({ agents: AGENTS, draft: { ...draft, assignee: "claude" }, currentUsername: "owner" });

      expect(screen.queryByTestId("personal-agents-withheld")).toBeNull();
    });

    /**
     * On an UNASSIGNED task specifically, which is where the two nulls meet: `draft.assignee` is
     * null for "nobody has it" and `currentUsername` is null for "the app has not resolved a
     * reader yet", and comparing them alone makes those the same answer. A version keyed on
     * "assigned to me" without asking whether there is a me offers the whole personal shelf on
     * every unassigned task to a reader it cannot name.
     */
    it("withholds it on an unassigned task when there is no reader either", async () => {
      renderRail({ agents: MINE, currentUsername: null });

      expect((await agentOptions()).join("|")).not.toContain("My own agent");
    });

    // The same guard from the other side: a reader who is not the assignee is not the assignee
    it("withholds it from a reader the app cannot name, on somebody's task", async () => {
      renderRail({ agents: MINE, draft: { ...draft, assignee: "owner" }, currentUsername: null });

      expect((await agentOptions()).join("|")).not.toContain("My own agent");
    });
  });

  /**
   * The agent SOMEBODY ELSE composed, on a task that carries it. `/api/agents` answers only with
   * agents the reader may choose, so this one is not in the list at all — and the picker, unable
   * to resolve the id, rendered its empty state. "No agent" printed over the one field that
   * decides what runs on a machine, which is the exact thing the consent model rests on.
   *
   * The name therefore travels on the task itself. The row stops being a picker: re-offering the
   * value would be a control that 400s on click, which this view can only report and offer to
   * retry into the same refusal.
   */
  describe("and an agent the reader may not choose, which the task carries anyway", () => {
    // Populated, which is the shape the task routes answer with. A fixture holding the bare id
    // could not tell a row that names the agent from one that cannot.
    const CARRIED = {
      agent: { _id: "a9", name: "Kasia's own agent" },
      assignee: { _id: "u2", username: "claude", fullName: "Claude Code" },
      assignedBy: { _id: "u2", username: "claude", fullName: "Claude Code" },
      status: "ready",
    } as unknown as ApiTask;

    // The reader has a personal agent of their own as well, so without the suppression below both
    // notes print at once — and the second one explains a list that is not on screen
    const MINE_AND_THEIRS = [
      ...(AGENTS as unknown as { _id: string; name: string; scope: string }[]),
      { _id: "a3", name: "My own agent", scope: "user", description: "" },
    ] as never;

    function renderCarried(over: Partial<React.ComponentProps<typeof PropertyRail>> = {}) {
      return renderRail({
        agents: AGENTS,
        draft: { ...draft, assignee: "claude", agent: "a9" },
        stored: CARRIED,
        currentUsername: "owner",
        columns: BOARD,
        ...over,
      });
    }

    it("names it, instead of saying the task has none", () => {
      renderCarried();

      expect(screen.getByTestId("agent-not-offered").textContent).toBe("Kasia's own agent");
    });

    // Asserted on the CONTROL, not on the words: the picker's own empty state says "No agent" too,
    // so a version that named the agent and still offered a combobox would satisfy any text match
    it("offers no picker for it, because re-choosing it is what the server refuses", () => {
      renderCarried();

      expect(
        [...screen.queryAllByRole("combobox")].find((el) =>
          (el.textContent || "").startsWith("Agent")
        )
      ).toBeUndefined();
    });

    it("says why it is not yours to choose", () => {
      renderCarried();

      expect(screen.getByTestId("agent-not-offered-reason").textContent).toMatch(
        /only offered to the person who composed it/i
      );
    });

    // Two muted lines under one row, and the second is about a list that is not on screen
    // The rules explain a picker; where the row is a read-only name there is nothing to choose
    it("does not offer the hand-over rules where the agent is not the reader's to choose", () => {
      renderCarried();

      expect(screen.queryByTestId("handover-rules")).toBeNull();
    });

    it("does not also explain a shortened list where there is no list", () => {
      renderCarried({ agents: MINE_AND_THEIRS });

      expect(screen.queryByTestId("personal-agents-withheld")).toBeNull();
    });

    // The ordinary case has to keep its picker, or this branch has simply replaced the field
    it("leaves the row a picker when the agent is one the reader can see", () => {
      renderRail({
        agents: AGENTS,
        draft: { ...draft, agent: "a2" },
        stored: { agent: "a2", assignee: null, assignedBy: null, status: "todo" },
      });

      expect(screen.queryByTestId("agent-not-offered")).toBeNull();
      expect(
        [...screen.queryAllByRole("combobox")].find((el) =>
          (el.textContent || "").startsWith("Agent")
        )?.textContent
      ).toContain("With security review");
    });

    /**
     * The hand-over notice is suppressed while the draft and the stored task disagree, and the
     * comparison reads the stored agent. Against a POPULATED task an id-to-object comparison never
     * matches, so every task would look mid-edit and the notice would never appear again — the
     * lying diagnostic put back by the fix for a different one.
     */
    it("still judges the hand-over, though the stored agent arrives populated", () => {
      renderRail({
        agents: AGENTS,
        draft: { ...draft, assignee: "claude", agent: "a2" },
        stored: {
          agent: { _id: "a2", name: "With security review" },
          assignee: { _id: "u2", username: "claude", fullName: "Claude Code" },
          assignedBy: { _id: "u1", username: "owner", fullName: "Owner Name" },
          status: "ready",
        } as unknown as ApiTask,
        columns: BOARD,
      });

      expect(screen.getByTestId("handover-notice").getAttribute("data-reason")).toBe(
        "assigned-by-someone-else"
      );
    });
  });
});

/**
 * BP-358: the claim takes a task or it does not, and logs nothing either way. An agent chosen on a
 * task no machine will touch looks entirely normal on the card, which is why "why did nothing
 * happen" had no answer anywhere in the product.
 *
 * Every case is located by data-reason rather than by its wording: all four render the same
 * opening sentence, so a text matcher would pass with the wrong branch on screen.
 */
describe("the agent picker says when nothing will run the task", () => {
  const OWNER = { _id: "u1", username: "owner", fullName: "Owner Name" } as ApiUser;
  const AGENT = [{ _id: "a1", name: "Default" }] as React.ComponentProps<
    typeof PropertyRail
  >["agents"];

  // `status` widened to a plain string: TaskStatus is the union of the SEEDED column ids, and this
  // board deliberately uses none of them
  function withStored(
    stored: Partial<Omit<ApiTask, "status">> & { status?: string },
    over: Partial<TaskDraft> = {},
    rail: Partial<React.ComponentProps<typeof PropertyRail>> = {}
  ) {
    renderRail({
      agents: AGENT,
      columns: BOARD,
      draft: { ...draft, agent: "a1", assignee: "owner", ...over },
      stored: {
        agent: "a1",
        assignee: OWNER,
        assignedBy: { ...OWNER },
        status: "ready",
        ...stored,
      } as ApiTask,
      ...rail,
    });
  }

  it("says nothing when the assignee handed it to themselves", () => {
    withStored({});

    expect(screen.queryByTestId("handover-notice")).toBeNull();
  });

  it("says nothing about a task with no agent, which is the ordinary case", () => {
    withStored({ agent: null, assignee: null }, { agent: null, assignee: null });

    expect(screen.queryByTestId("handover-notice")).toBeNull();
  });

  // A task with an agent, self-assigned, and simply not in the column a claim looks at
  it("says a task before the approved column is not there yet", () => {
    withStored({ status: "someday" });

    const notice = screen.getByTestId("handover-notice");
    expect(notice.dataset.reason).toBe("not-approved-yet");
    // The wording too, not only the attribute: every branch renders the same opening sentence, so
    // the attribute says WHICH branch and the text says whether it tells the truth. Without this
    // the message could be replaced with the opposite of what it means and stay green.
    expect(notice.textContent).toMatch(/column work is approved in/i);
  });

  /**
   * The reproduction: a task with an agent, self-assigned, sitting in the active column with a run
   * on it, rendered "Nothing will run this yet — move it to the column work is approved in" beside
   * the live run indicator. `done` said the same. The requirement belongs before the approved
   * column, and the notice was reading a list of approved ids rather than the board's roles.
   */
  it.each(["doing", "shipped"])(
    "says nothing about a task in %s, which a machine is past being asked about",
    (status) => {
      withStored({ status });

      expect(screen.queryByTestId("handover-notice")).toBeNull();
    }
  );

  it("says an unassigned task belongs to nobody", () => {
    withStored({ assignee: null }, { assignee: null });

    const notice = screen.getByTestId("handover-notice");
    expect(notice.dataset.reason).toBe("unassigned");
    expect(notice.textContent).toMatch(/Nothing will run this/i);
    expect(notice.textContent).toMatch(/assign it to yourself/i);
  });

  // The legacy case, and the visible half of refusing to backfill assignedBy
  it("asks the assignee to accept a task assigned before the board recorded who assigns", () => {
    withStored({ assignedBy: undefined });

    const notice = screen.getByTestId("handover-notice");
    expect(notice.dataset.reason).toBe("assigner-unrecorded");
    expect(notice.textContent).toMatch(/no record of who handed this to you; accept it to run it on your machine/i);
    expect(screen.getByTestId("accept-handover")).toBeTruthy();
  });

  it("names whoever else handed it over, and offers the assignee Accept", () => {
    withStored({ assignedBy: { _id: "u2", username: "kmk", fullName: "Krzysiek" } });

    const notice = screen.getByTestId("handover-notice");
    expect(notice.dataset.reason).toBe("assigned-by-someone-else");
    expect(notice.textContent).toMatch(/Krzysiek handed this to you; accept it to run it on your machine/i);
    expect(screen.getByTestId("accept-handover").textContent).toBe("Accept and Run It on My Machine");
  });

  // The fallback nothing asserted: an assignedBy the server answered as a bare id has no name to
  // render, and the sentence still has to read as one
  it("falls back to Somebody else when the assigner came back unpopulated", () => {
    withStored({ assignedBy: "u2" });

    const notice = screen.getByTestId("handover-notice");
    expect(notice.dataset.reason).toBe("assigned-by-someone-else");
    expect(notice.textContent).toMatch(/Somebody else handed this to you/i);
  });

  it("asks the assignee to accept a PM hand-over made on somebody else's instruction", () => {
    withStored({ assignedBy: { _id: "pm", username: "pm", fullName: "PM" }, pmAssignedFor: "u2" });

    const notice = screen.getByTestId("handover-notice");
    expect(notice.dataset.reason).toBe("pm-assigned-for-someone-else");
    expect(notice.textContent).toMatch(/The PM handed this to you on somebody else's instruction/i);
    expect(screen.getByTestId("accept-handover")).toBeTruthy();
  });

  // BP-420. Only the assignee can accept, so everybody else — the person who handed it over
  // included — is told who it waits for, and offered nothing to press
  it.each([
    ["assigned-by-someone-else", { assignedBy: { _id: "u2", username: "kmk", fullName: "Krzysiek" } }, /Waiting for Owner Name to accept it; their machine won't run it until they do/],
    ["pm-assigned-for-someone-else", { assignedBy: { _id: "pm", username: "pm", fullName: "PM" }, pmAssignedFor: "u2" }, /The PM handed it over on somebody else's instruction; waiting for Owner Name to accept it/],
    ["assigner-unrecorded", { assignedBy: undefined }, /waiting for Owner Name to accept it/],
  ] as const)("tells anybody else that %s waits for the assignee, with no Accept", (reason, stored, said) => {
    withStored(stored as Partial<ApiTask>, {}, { currentUsername: "kmk" });

    const notice = screen.getByTestId("handover-notice");
    expect(notice.dataset.reason).toBe(reason);
    expect(notice.textContent).toMatch(said);
    expect(screen.queryByTestId("accept-handover")).toBeNull();
  });

  it("offers no Accept for a reason accepting would not fix", () => {
    withStored({ assignee: null }, { assignee: null });

    expect(screen.getByTestId("handover-notice").dataset.reason).toBe("unassigned");
    expect(screen.queryByTestId("accept-handover")).toBeNull();
  });

  it("accepts once on a press, and cannot be pressed again until the task is read back", async () => {
    let finish: () => void = () => {};
    const onAcceptHandover = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    withStored({ assignedBy: { _id: "u2", username: "kmk", fullName: "Krzysiek" } }, {}, { onAcceptHandover });

    const button = screen.getByTestId("accept-handover") as HTMLButtonElement;
    await act(async () => fireEvent.click(button));
    fireEvent.click(button);

    expect(onAcceptHandover).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe("Accepting…");

    await act(async () => finish());
    expect(button.disabled).toBe(false);
  });

  // The verdict depends on assignedBy, which only the server writes. Judging an unsaved draft
  // would tell somebody who just picked an assignee that their own task will not run.
  it("says nothing while the draft has an edit the server has not seen", () => {
    withStored({ assignee: null }, { assignee: "owner" });

    expect(screen.queryByTestId("handover-notice")).toBeNull();
  });

  // Clearing the agent is the fix for every one of these notices, so the notice has to go the
  // moment it is cleared rather than sitting there until the save lands. The stored task would
  // otherwise render "assigned before the board recorded who assigns".
  it("says nothing while the agent itself is the unsaved edit", () => {
    withStored({ assignedBy: undefined }, { agent: null });

    expect(screen.queryByTestId("handover-notice")).toBeNull();
  });

});

/**
 * BP-727, BP-728. Every requirement at once, the board's own among them, each naming who fixes it
 * — and, when nothing is missing, a line saying what it is waiting for instead of silence. BP-763:
 * who fixes it is a role, never the people holding it.
 */
describe("the hand-over notice, with the board judged too", () => {
  const OWNER = { _id: "u1", username: "owner", fullName: "Owner Name" } as ApiUser;
  const AGENT = [{ _id: "a1", name: "Default" }] as React.ComponentProps<
    typeof PropertyRail
  >["agents"];
  const READY: NonNullable<React.ComponentProps<typeof PropertyRail>["board"]> = {
    repositoryUrl: "https://github.com/acme/orbit",
    workerEnabled: true,
    lockedByInstance: false,
    permissions: [],
    columns: BOARD.map((c) => ({ role: c.role })),
    machine: "live",
    bindingError: "",
    haltedBy: null,
  };

  function withBoard(
    board: Partial<typeof READY> | null,
    stored: Partial<Omit<ApiTask, "status">> & { status?: string } = {},
    over: Partial<React.ComponentProps<typeof PropertyRail>> = {}
  ) {
    const assignee = "assignee" in stored ? stored.assignee : OWNER;
    renderRail({
      agents: AGENT,
      columns: BOARD,
      board: board === null ? null : { ...READY, ...board },
      draft: { ...draft, agent: "a1", assignee: assignee?.username ?? null },
      stored: {
        agent: "a1",
        assignee: OWNER,
        assignedBy: { ...OWNER },
        status: "ready",
        ...stored,
      } as ApiTask,
      ...over,
    });
  }

  const notice = () => screen.getByTestId("handover-notice");
  const problems = () => screen.getAllByTestId("handover-problem").map((li) => li.dataset.reason);

  it("lists a backlog task with nobody on it as two problems at once", () => {
    withBoard(READY, { status: "someday", assignee: null });

    expect(problems()).toEqual(["not-approved-yet", "unassigned"]);
    expect(notice().textContent).toMatch(/^Nothing will run this yet:/);
  });

  // One problem is a sentence, not a one-item list
  it("keeps a single problem as one sentence", () => {
    withBoard(READY, { status: "someday" });

    expect(notice().tagName).toBe("P");
    expect(screen.queryAllByTestId("handover-problem")).toHaveLength(0);
    expect(notice().textContent).toMatch(/^Nothing will run this yet\. A machine only looks/);
  });

  it("names a board with no repository, and the board's owner as who can fix it", () => {
    withBoard({ repositoryUrl: "" });

    expect(notice().dataset.reason).toBe("no-repository");
    expect(notice().textContent).toContain(
      "This board names no repository, so no machine can match it; the board's owner can add one in Project settings → Integrations."
    );
  });

  it("names agent runs switched off, and the board's owner as who can switch them on", () => {
    withBoard({ workerEnabled: false });

    expect(notice().dataset.reason).toBe("runs-off");
    expect(notice().textContent).toContain(
      "Agent runs are off for this board; the board's owner can switch them on in Project settings → Workers."
    );
  });

  // An answer from a server that still sends names must not put them on screen
  it("names no owner even when the readiness answer carries names", () => {
    withBoard({ repositoryUrl: "", workerEnabled: false, owners: ["Marta Kowalczyk"] } as never);

    expect(notice().textContent).not.toContain("Marta");
    expect(screen.getAllByTestId("handover-problem").map((li) => li.textContent)).toEqual([
      expect.stringContaining("; the board's owner can add one"),
      expect.stringContaining("; the board's owner can switch them on"),
    ]);
  });

  // Only an instance admin lifts the lock: never the owners, and "you" only for an instance admin
  it("names a lock on agent runs as an admin's, not the owners'", () => {
    withBoard({ lockedByInstance: true });

    expect(notice().dataset.reason).toBe("runs-locked");
    expect(notice().textContent).toBe(
      "Nothing will run this yet. An admin has locked agent runs off for this board; an admin can lift the lock in Project settings → Workers."
    );
    expect(notice().textContent).not.toContain("owner");
    expect(screen.queryByTestId("handover-waiting")).toBeNull();
  });

  it("tells an owner the lock is not theirs to lift", () => {
    withBoard({ lockedByInstance: true, permissions: ["worker.manage"] });

    expect(notice().textContent).toContain("; an admin can lift the lock");
  });

  // Off and locked: both said, the lock first, and the owners' switch only after the lock
  it("names both a lock and runs switched off, in that order", () => {
    withBoard({ lockedByInstance: true, workerEnabled: false });

    expect(problems()).toEqual(["runs-locked", "runs-off"]);
    expect(screen.getAllByTestId("handover-problem")[1].textContent).toBe(
      "Agent runs are also off; once the lock is lifted, the board's owner can switch them on in Project settings → Workers."
    );
  });

  it("tells an admin they can lift the lock", () => {
    withBoard({ lockedByInstance: true }, {}, { viewerIsInstanceAdmin: true });

    expect(notice().textContent).toContain("; you can lift the lock");
  });

  // Owners and instance admins alike may change the board's settings
  it("tells a reader who may change the board that they can fix it themselves", () => {
    withBoard({ repositoryUrl: "", workerEnabled: false, permissions: ["integration.manage", "worker.manage"] });

    expect(screen.getAllByTestId("handover-problem").map((li) => li.textContent)).toEqual([
      expect.stringContaining("; you can add one"),
      expect.stringContaining("; you can switch them on"),
    ]);
  });

  // BP-1181. Each fix is its own permission: a role may hold one and not the other
  it("says who fixes each problem by the permission that fix needs", () => {
    withBoard({ repositoryUrl: "", workerEnabled: false, permissions: ["integration.manage"] });

    expect(screen.getAllByTestId("handover-problem").map((li) => li.textContent)).toEqual([
      expect.stringContaining("; you can add one"),
      expect.stringContaining("; the board's owner can switch them on"),
    ]);
  });

  it("lists the task's problems and the board's together", () => {
    withBoard({ repositoryUrl: "", workerEnabled: false }, { assignee: null });

    expect(problems()).toEqual(["unassigned", "no-repository", "runs-off"]);
  });

  it("tells the assignee they have no machine, with where to get one", () => {
    withBoard({ machine: "none" });

    expect(notice().dataset.reason).toBe("no-machine");
    expect(notice().textContent).toContain("You have no machine connected");
    expect(screen.getByRole("link", { name: "How to Connect One" }).getAttribute("href")).toBe("/settings/machines");
  });

  it("tells the assignee their machine has gone quiet, with where to look", () => {
    withBoard({ machine: "stale" });

    expect(notice().dataset.reason).toBe("machine-stale");
    // Switched off by an instance admin has its own sentence since BP-762
    expect(notice().textContent).toBe(
      "Nothing will run this yet. Your machine with this board's repository has not reported in for over five minutes. Check it is running"
    );
    expect(screen.getByRole("link", { name: "Check it is running" }).getAttribute("href")).toBe(
      "https://board-planner.com/docs/ai/execution-workers/#setting-one-up"
    );
  });

  // A pause or stop comes only from the fleet console, which only an instance admin can open —
  // telling anyone else to resume it there would send them to a page that turns them away. The
  // menubar app's Resume lifts it too, which is the one thing the assignee can do themselves.
  it.each([
    ["paused", "machine-paused"],
    ["stopped", "machine-stopped"],
  ] as const)("tells a non-admin assignee their machine was %s by an admin, and how they can resume it", (state, reason) => {
    withBoard({ machine: state });

    expect(notice().dataset.reason).toBe(reason);
    expect(notice().textContent).toBe(
      `Nothing will run this yet. An admin ${state} your machine. Resume it from its menubar app, or ask an admin to.`
    );
    expect(screen.queryByRole("link", { name: "Settings → Workers" })).toBeNull();
    expect(screen.queryByTestId("handover-waiting")).toBeNull();
  });

  it.each(["paused", "stopped"] as const)(
    "tells an admin their %s machine can be resumed in Settings → Workers",
    (state) => {
      withBoard({ machine: state }, {}, { viewerIsInstanceAdmin: true });

      expect(notice().textContent).toBe(
        `Nothing will run this yet. Your machine is ${state}. Resume it in Settings → Workers or from its menubar app.`
      );
      expect(screen.getByRole("link", { name: "Settings → Workers" }).getAttribute("href")).toBe(
        "/settings/workers"
      );
    }
  );

  it.each([
    ["paused", "machine-paused"],
    ["stopped", "machine-stopped"],
  ] as const)(
    "tells the assignee a machine %s at the machine itself is resumed there, not by an admin",
    (state, reason) => {
      withBoard({ machine: state, haltedBy: "machine" }, {}, { viewerIsInstanceAdmin: true });

      expect(notice().dataset.reason).toBe(reason);
      expect(notice().textContent).toBe(
        `Nothing will run this yet. Your machine was ${state} on the machine itself. Resume it from its menubar app.`
      );
      expect(screen.queryByRole("link", { name: "Settings → Workers" })).toBeNull();
    }
  );

  // BP-762. Switched off by an instance admin, it is refused its heartbeat and went stale, and the
  // task told its owner to check it was running — which they cannot fix.
  it("tells a non-admin their machine was switched off by an admin, with no advice they cannot take", () => {
    withBoard({ machine: "disabled" });

    expect(notice().dataset.reason).toBe("machine-disabled");
    expect(notice().textContent).toBe(
      "Nothing will run this yet. An admin switched your machine off. Ask an admin to switch it back on."
    );
    expect(screen.queryByRole("link", { name: "Check it is running" })).toBeNull();
  });

  it("tells an admin where their switched-off machine is switched back on", () => {
    withBoard({ machine: "disabled" }, {}, { viewerIsInstanceAdmin: true });

    expect(notice().textContent).toBe(
      "Nothing will run this yet. Your machine is switched off. Switch it back on in Settings → Workers."
    );
    expect(screen.getByRole("link", { name: "Settings → Workers" }).getAttribute("href")).toBe(
      "/settings/workers"
    );
  });

  // BP-777. A machine whose checkout the worker refuses reported in like any other, and the task
  // said it was waiting for it.
  it("says why the assignee's machine refuses its checkout, in what to do about it", () => {
    withBoard({
      machine: "unbound",
      bindingError: "/private/tmp/recurro is under the sensitive directory /private/tmp",
    });

    expect(notice().dataset.reason).toBe("machine-unbound");
    expect(notice().textContent).toBe(
      "Nothing will run this yet. Your machine is connected but not taking work for this board: its checkout is in /private/tmp, a directory the worker refuses to work in. Move the checkout somewhere else, such as your home folder, and update repos.json on that machine."
    );
    expect(screen.queryByTestId("handover-waiting")).toBeNull();
  });

  // BP-989
  it("tells a member their machine waits on the Free plan's one machine, and that an admin can upgrade", () => {
    withBoard({ machine: "held" });

    expect(notice().dataset.reason).toBe("machine-held");
    expect(notice().textContent).toBe(
      "Nothing will run this yet. The Free plan runs one machine per organisation, and another one was connected first. An admin can upgrade to Pro."
    );
    expect(screen.queryByRole("link", { name: "Upgrade to Pro" })).toBeNull();
  });

  it("gives an admin whose machine waits on the Free plan the way to upgrade", () => {
    withBoard({ machine: "held" }, {}, { viewerIsInstanceAdmin: true });

    expect(notice().textContent).toBe(
      "Nothing will run this yet. The Free plan runs one machine per organisation, and another one was connected first. Upgrade to Pro."
    );
    expect(screen.getByRole("link", { name: "Upgrade to Pro" }).getAttribute("href")).toBe("/settings/organisation");
  });

  // A failed check that stops the claim itself, such as the sandbox's
  it("says a machine whose sandbox check failed is not taking work", () => {
    withBoard({ machine: "failing" });

    expect(notice().dataset.reason).toBe("machine-failing");
    expect(notice().textContent).toContain(
      "Your machine is connected but not taking work: a check it needs is failing."
    );
  });

  // The board's own columns, as the readiness read answered them rather than as the page loaded
  it("names a board missing columns a run needs, as a list of their labels", () => {
    withBoard({ columns: [{ role: "approved" }, { role: "active" }] });

    expect(notice().dataset.reason).toBe("missing-columns");
    expect(notice().textContent).toContain(
      "This board has no Awaiting review or Done column, so no machine can run work on it; the board's owner can give a column that role in Project settings → Board."
    );
  });

  it("names three missing roles as a list", () => {
    withBoard({ columns: [{ role: "active" }] });

    expect(notice().textContent).toContain("no Ready to pick up, Awaiting review or Done column");
  });

  // No advice about the board could make it run, so none is listed beside it
  it("names spent attempts alone, however unready the board", () => {
    withBoard({ repositoryUrl: "", workerEnabled: false, machine: "none" }, { attemptsExhausted: true });

    expect(notice().dataset.reason).toBe("attempts-exhausted");
    expect(screen.queryAllByTestId("handover-problem")).toHaveLength(0);
  });

  it("names a task machines have given up on, instead of waiting for one", () => {
    withBoard(READY, { attemptsExhausted: true });

    expect(notice().dataset.reason).toBe("attempts-exhausted");
    expect(notice().textContent).toContain("so none will take it again; a person has to finish it");
    expect(screen.queryByTestId("handover-waiting")).toBeNull();
  });

  it("reads the reasons out as they change", () => {
    withBoard({ repositoryUrl: "" });

    const live = screen.getByTestId("handover-live");
    expect(live.getAttribute("aria-live")).toBe("polite");
    expect(live.contains(notice())).toBe(true);
  });

  it("names unfinished blockers by key", () => {
    withBoard(
      READY,
      {
        blockedBy: [
          { _id: "b3", taskNumber: 3, title: "", status: "doing" },
          { _id: "b4", taskNumber: 4, title: "", status: "shipped" },
        ],
      } as never,
      { projectKey: "TP" }
    );

    expect(notice().dataset.reason).toBe("blocked");
    expect(notice().textContent).toContain(
      "It waits on an unfinished blocker, TP-3; a machine takes it once that is done."
    );
    expect(screen.queryByTestId("handover-waiting")).toBeNull();
  });

  it("says it is waiting for the assignee's own machine when everything is in place", () => {
    withBoard(READY);

    expect(screen.queryByTestId("handover-notice")).toBeNull();
    expect(screen.getByTestId("handover-waiting").textContent).toBe(
      "Waiting for your machine to take it."
    );
  });

  // The reader's own machine state is all the server tells anyone; a colleague's task never
  // reads it, whatever it says, and waits on their machine by name
  it.each(["none", "stale", "live"] as const)(
    "waits for a colleague's machine by name, whatever the reader's own is (%s)",
    (machine) => {
      withBoard({ machine }, {}, { currentUsername: "claude" });

      expect(screen.queryByTestId("handover-notice")).toBeNull();
      expect(screen.getByTestId("handover-waiting").textContent).toBe(
        "Waiting for Owner Name's machine."
      );
    }
  );

  // Not read yet, or the read failed: nothing about the board is claimed either way
  it("judges only the task until the board has been read", () => {
    withBoard(null, { status: "someday" });

    expect(notice().dataset.reason).toBe("not-approved-yet");
    expect(screen.queryByTestId("handover-waiting")).toBeNull();
  });

  it("says nothing more when the board is unread and the task is sound", () => {
    withBoard(null);

    expect(screen.queryByTestId("handover-notice")).toBeNull();
    expect(screen.queryByTestId("handover-waiting")).toBeNull();
  });

  // Past the approved column the machine has had its chance; a run may hold it right now
  it.each(["doing", "shipped"])("judges no board gap on a task in %s", (status) => {
    withBoard({ repositoryUrl: "", workerEnabled: false, machine: "none" }, { status });

    expect(screen.queryByTestId("handover-notice")).toBeNull();
    expect(screen.queryByTestId("handover-waiting")).toBeNull();
  });

  // Nor the task's own: a finished task with nobody on it is not one that "nothing will run yet"
  it.each(["doing", "shipped"])("says nothing of the task's own gaps in %s either", (status) => {
    withBoard(READY, { status, assignee: null });

    expect(screen.queryByTestId("handover-notice")).toBeNull();
  });

  // A machine has had its chance at it; "waiting" would claim one is about to
  it.each([
    ["doing", "owner"],
    ["shipped", "owner"],
    ["doing", "claude"],
    ["shipped", "claude"],
  ])("does not wait for a machine on a task in %s, read by %s", (status, viewer) => {
    withBoard({ machine: "live" }, { status }, { currentUsername: viewer });

    expect(screen.queryByTestId("handover-waiting")).toBeNull();
  });

  it("says nothing about the board on a task with no agent", () => {
    withBoard({ repositoryUrl: "" }, { agent: null }, { draft: { ...draft, assignee: "owner" } });

    expect(screen.queryByTestId("handover-notice")).toBeNull();
    expect(screen.queryByTestId("handover-waiting")).toBeNull();
  });
});

describe("the Agent row explains itself", () => {
  const MERGER = {
    _id: "a1",
    name: "Ships it",
    description: "Implements, opens a pull request and merges it.",
    scope: "global",
    composition: {
      analysis: [],
      implementation: [{ key: "implement" }],
      verification: [],
      delivery: [{ key: "push" }, { key: "pull-request" }, { key: "merge" }],
    },
  };
  const PROPOSER = {
    _id: "a2",
    name: "Proposes",
    description: "Opens a pull request for a person to merge.",
    scope: "global",
    composition: {
      analysis: [],
      implementation: [{ key: "implement" }],
      verification: [],
      delivery: [{ key: "push" }, { key: "pull-request" }],
    },
  };
  const BARE = { ...PROPOSER, _id: "a3", name: "Bare", description: "" };
  const SILENT_MERGER = { ...MERGER, _id: "a4", name: "Quiet merger", description: "" };
  const LONG = {
    ...PROPOSER,
    _id: "a5",
    name: "Talkative",
    description:
      "Reads the task, writes a plan, implements it in small steps, runs the tests after each, opens a pull request and leaves a summary of every decision for the reviewer.",
  };
  const agents = [MERGER, PROPOSER, BARE, SILENT_MERGER, LONG] as unknown as React.ComponentProps<
    typeof PropertyRail
  >["agents"];

  function option(name: string) {
    return screen.getAllByRole("option").find((o) => o.id && o.textContent?.startsWith(name))!;
  }

  it("shows each agent's description under its name", async () => {
    renderRail({ agents });
    await openRow("Agent");

    expect(option("Ships it").textContent).toContain("Implements, opens a pull request and merges it.");
    expect(option("Proposes").textContent).toContain("Opens a pull request for a person to merge.");
  });

  it("marks the agent with a Merge step, and only that one", async () => {
    renderRail({ agents });
    await openRow("Agent");

    expect(option("Ships it").textContent).toContain("Merges without a person");
    expect(option("Proposes").textContent).not.toContain("Merges without a person");
  });

  // The name stays the name; the description and marker are read as its description
  const textOf = (ids: string | null) =>
    (ids ?? "")
      .split(" ")
      .filter(Boolean)
      .map((id) => document.getElementById(id)!.textContent)
      .join(" ");

  // Merging without a person changes what choosing this option does, so it is part of its name
  it("names a merging agent with its marker, and describes it with its description", async () => {
    renderRail({ agents });
    await openRow("Agent");

    const ships = option("Ships it");
    expect(textOf(ships.getAttribute("aria-labelledby"))).toBe("Ships it Merges without a person");
    expect(textOf(ships.getAttribute("aria-describedby"))).toBe(MERGER.description);
  });

  it("names an agent that does not merge by its name alone", async () => {
    renderRail({ agents });
    await openRow("Agent");

    const proposes = option("Proposes");
    expect(textOf(proposes.getAttribute("aria-labelledby"))).toBe("Proposes");
    expect(textOf(proposes.getAttribute("aria-describedby"))).toBe(PROPOSER.description);
  });

  it("names an option with a marker and no description, and describes nothing", async () => {
    renderRail({ agents });
    await openRow("Agent");

    const quiet = option("Quiet merger");
    expect(textOf(quiet.getAttribute("aria-labelledby"))).toBe("Quiet merger Merges without a person");
    expect(quiet.hasAttribute("aria-describedby")).toBe(false);
  });

  // Clamped so one talkative agent cannot push the others out of the list; the whole text is kept
  it("clamps a long description, keeping the whole text in the DOM and its title", async () => {
    renderRail({ agents });
    await openRow("Agent");

    const description = option("Talkative").querySelector('[data-testid="option-description"]')!;
    expect(description.textContent).toBe(LONG.description);
    expect(description.getAttribute("title")).toBe(LONG.description);
    expect(description.className).toMatch(/line-clamp-3/);
  });

  it("shows the marker on the closed field when the chosen agent merges", () => {
    renderRail({
      agents,
      draft: { ...draft, agent: "a1" },
      stored: { agent: "a1", assignee: null, assignedBy: null, status: "todo" },
    });

    const trigger = screen.getByRole("combobox", { name: "Agent" });
    expect(trigger.querySelector('[data-testid="agent-marker"]')?.textContent).toBe(
      "Merges without a person"
    );
  });

  it("shows no marker on the closed field for an agent that does not merge", () => {
    renderRail({
      agents,
      draft: { ...draft, agent: "a2" },
      stored: { agent: "a2", assignee: null, assignedBy: null, status: "todo" },
    });

    expect(screen.getByRole("combobox", { name: "Agent" }).textContent).toContain("Proposes");
    expect(screen.queryByTestId("agent-marker")).toBeNull();
  });

  it("leaves an option with nothing to describe exactly as it was", async () => {
    renderRail({ agents });
    await openRow("Agent");

    expect(option("Bare").hasAttribute("aria-describedby")).toBe(false);
    expect(option("Bare").hasAttribute("aria-labelledby")).toBe(false);
  });

  it("still picks an agent with a description by keyboard", async () => {
    const set = renderRail({ agents });
    await openRow("Agent");

    const list = screen.getByRole("listbox");
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "Enter" });
    expect(set).toHaveBeenCalledWith("agent", "a1");
  });

  it("offers the hand-over rules and the docs beside the field, collapsed", () => {
    renderRail({ agents });

    const rules = screen.getByTestId("handover-rules") as HTMLDetailsElement;
    expect(rules.open).toBe(false);
    expect(rules.querySelector("summary")?.textContent).toBe("How Handing Work to an Agent Works");
    expect(rules.querySelectorAll("li")).toHaveLength(3);
    expect(rules.querySelector("a")?.getAttribute("href")).toBe(
      "https://board-planner.com/docs/ai/execution-workers/"
    );
  });
});

describe("PropertyRail dates, read west of UTC", () => {
  pinTimezone("America/Los_Angeles");

  it("shows the due day that was picked", () => {
    expect(new Date(2026, 9, 15).getTimezoneOffset(), "the timezone did not actually change").toBe(420);
    renderRail({ draft: { ...draft, dueDate: "2026-10-15" } });
    expect(screen.getByText("Oct 15, 2026")).toBeTruthy();
    expect(screen.queryByText("Oct 14, 2026")).toBeNull();
  });

  it("shows the day a series stops on", () => {
    renderRail({
      draft: { ...draft, recurrence: { frequency: "weekly", interval: 1, endDate: "2026-12-31" } },
    });
    expect(screen.getByText("Every week until Dec 31, 2026")).toBeTruthy();
  });
});

describe("PropertyRail before the agent list has answered", () => {
  const carrying = {
    agent: { _id: "a1", name: "Board default" },
    assignee: null,
    assignedBy: null,
    status: "todo",
  } as unknown as ApiTask;
  const agentRow = () =>
    [...screen.queryAllByRole("combobox")].find((el) => (el.textContent || "").startsWith("Agent"));

  describe("while it loads", () => {
    it("names the agent the task carries without calling it somebody else's", () => {
      renderRail({ agentsStatus: "loading", draft: { ...draft, agent: "a1" }, stored: carrying });

      expect(screen.queryByText(/Not yours to choose/)).toBeNull();
      expect(screen.queryByTestId("agent-not-offered-reason")).toBeNull();
      expect(screen.getByTestId("agent-unread").textContent).toBe("Board default");
      expect(agentRow()).toBeUndefined();
    });

    // "No agent" is read off the task itself, which the list has no say in
    it("says a task with no agent has none, and that the row is still busy", () => {
      renderRail({ agentsStatus: "loading" });

      const row = screen.getByTestId("agent-unread");
      expect(row.textContent).toBe("No agent");
      expect(row.getAttribute("aria-busy")).toBe("true");
      expect(screen.queryByTestId("agents-unread")).toBeNull();
    });

    it("says there is an agent when the task carries one it cannot name", () => {
      renderRail({
        agentsStatus: "loading",
        draft: { ...draft, agent: "a1" },
        stored: { ...carrying, agent: "a1" } as unknown as ApiTask,
      });

      const row = screen.getByTestId("agent-unread");
      expect(row.textContent).toBe("An agent");
      expect(row.querySelector(".text-text-muted"), "styled as a value, not as an empty one").toBeNull();
    });
  });

  describe("when it failed", () => {
    it("says the list could not be loaded, and offers the read again", async () => {
      const retry = vi.fn();
      renderRail({ agentsStatus: "failed", onRetryAgents: retry });

      const alert = screen.getByTestId("agents-unread");
      expect(alert.textContent).toMatch(/could not be loaded/);
      await act(async () => within(alert).getByRole("button", { name: "Retry" }).click());
      expect(retry).toHaveBeenCalledOnce();
      // The task's own value, beside the failure rather than instead of it
      expect(screen.getByTestId("agent-unread").textContent).toBe("No agent");
      expect(agentRow()).toBeUndefined();
    });

    it("keeps naming the agent the task carries, and never calls it somebody else's", () => {
      renderRail({ agentsStatus: "failed", draft: { ...draft, agent: "a1" }, stored: carrying });

      expect(screen.queryByText(/Not yours to choose/)).toBeNull();
      expect(screen.getByTestId("agent-unread").textContent).toBe("Board default");
      expect(screen.getByTestId("agents-unread")).toBeTruthy();
    });

    it("shows the retry as running while it runs", () => {
      renderRail({ agentsStatus: "failed", onRetryAgents: () => {}, retryingAgents: true });

      const button = within(screen.getByTestId("agents-unread")).getByRole("button");
      expect(button.textContent).toBe("Retrying…");
      expect((button as HTMLButtonElement).disabled).toBe(true);
    });
  });

  // The control: once the list has answered, the row is the picker again and no failure is claimed
  it("is the picker once the list has answered", () => {
    renderRail({ agentsStatus: "loaded" });

    expect(agentRow()).toBeTruthy();
    expect(screen.queryByTestId("agent-unread")).toBeNull();
    expect(screen.queryByTestId("agents-unread")).toBeNull();
  });
});

// BP-1070. A board that lists several repositories runs a task in all of them, so the reader is told
// what their own machine lacks instead of "waiting for your machine".
describe("a board that lists several repositories", () => {
  const OWNER = { _id: "u1", username: "owner", fullName: "Owner Name" } as ApiUser;
  const AGENT = [{ _id: "a1", name: "Default" }] as React.ComponentProps<typeof PropertyRail>["agents"];
  const board = (over: Record<string, unknown> = {}) => ({
    repositoryUrl: "https://github.com/acme/app",
    workerEnabled: true,
    lockedByInstance: false,
    permissions: [],
    columns: BOARD.map((c) => ({ role: c.role })),
    machine: "live" as const,
    bindingError: "",
    haltedBy: null,
    ...over,
  });
  const rail = (over: Record<string, unknown> = {}, currentUsername = "owner") =>
    renderRail({
      agents: AGENT,
      columns: BOARD,
      board: board(over),
      draft: { ...draft, agent: "a1", assignee: "owner" },
      stored: { agent: "a1", assignee: OWNER, assignedBy: OWNER, status: "ready" as never },
      currentUsername,
    });

  it("names the repositories the reader's machine has no checkout of", () => {
    rail({ machineMissing: ["site", "docs"] });

    expect(screen.getByTestId("handover-notice").textContent).toBe(
      "Nothing will run this yet. Your machine has no checkout of site or docs. Clone them there, next to the others."
    );
  });

  it("says it of one repository in the singular", () => {
    rail({ machineMissing: ["site"] });

    expect(screen.getByText(/has no checkout of site\. Clone it there, next to the others\.$/)).toBeTruthy();
  });

  it("says the worker is too old when the machine has them all", () => {
    rail({ machineNeedsUpdate: true });

    expect(screen.getByTestId("handover-notice").textContent).toBe(
      "Nothing will run this yet. Your machine's worker is too old for this board. Update it."
    );
  });

  it("says nothing of it for a board that lists one repository, and waits for the machine as it did", () => {
    rail({});

    expect(screen.queryByText(/has no checkout of/)).toBeNull();
    expect(screen.queryByText(/too old/)).toBeNull();
    expect(screen.getByTestId("handover-waiting")).toBeTruthy();
  });

  // Whose machine holds what is the reader's business only when the machine is the reader's to run it
  it("does not say it to somebody who is not the task's assignee", () => {
    rail({ machineMissing: ["site"], machineNeedsUpdate: true }, "claude");

    expect(screen.queryByText(/has no checkout of/)).toBeNull();
    expect(screen.queryByText(/too old/)).toBeNull();
  });
});

// BP-1094. A task whose agent runs on a coding CLI none of the reader's machines can run waits in the
// approved column for ever, and the claim says nothing; the task screen has to.
describe("an agent none of the reader's machines can run", () => {
  const OWNER = { _id: "u1", username: "owner", fullName: "Owner Name" } as ApiUser;
  const AGENT = [{ _id: "a1", name: "Codex review" }] as React.ComponentProps<typeof PropertyRail>["agents"];
  const board = (over: Record<string, unknown> = {}) => ({
    repositoryUrl: "https://github.com/acme/app",
    workerEnabled: true,
    lockedByInstance: false,
    permissions: [],
    columns: BOARD.map((c) => ({ role: c.role })),
    machine: "live" as const,
    bindingError: "",
    haltedBy: null,
    ...over,
  });
  const rail = (over: Record<string, unknown> = {}, currentUsername = "owner") =>
    renderRail({
      agents: AGENT,
      columns: BOARD,
      board: board(over),
      draft: { ...draft, agent: "a1", assignee: "owner" },
      stored: { agent: "a1", assignee: OWNER, assignedBy: OWNER, status: "ready" as never },
      currentUsername,
    });

  it("names the CLI, how to sign in to it, and the way out", () => {
    rail({ agentsOutOfReach: [{ agent: "a1", lacks: ["codex"] }] });

    const notice = screen.getByTestId("handover-notice");
    expect(notice.dataset.reason).toBe("machine-lacks-cli");
    expect(notice.textContent).toBe(
      "Nothing will run this yet. This task's agent needs Codex. Sign in on your machine (codex login) and restart its worker, or choose another agent."
    );
  });

  it("names Claude Code for a machine signed in only to Codex", () => {
    rail({ agentsOutOfReach: [{ agent: "a1", lacks: ["claude"] }] });

    expect(screen.getByTestId("handover-notice").textContent).toContain("needs Claude Code. Sign in");
    expect(screen.getByTestId("handover-notice").textContent).toContain("(claude auth login)");
  });

  it("says no machine runs both when each of the reader's machines runs one of them", () => {
    rail({ agentsOutOfReach: [{ agent: "a1", lacks: ["claude", "codex"], together: true }] });

    expect(screen.getByTestId("handover-notice").textContent).toBe(
      "Nothing will run this yet. This task's agent needs Claude Code and Codex on one machine. Sign in on your machine (claude auth login, codex login) and restart its worker, or choose another agent."
    );
  });

  it("says the worker is too old for the agent's Plan step (BP-1276)", () => {
    rail({ plansOutOfReach: ["a1"] });

    const notice = screen.getByTestId("handover-notice");
    expect(notice.dataset.reason).toBe("machine-cannot-plan");
    expect(notice.textContent).toBe(
      "Nothing will run this yet. Update the worker on your machine to use Codex review."
    );
  });

  it("says nothing of another agent out of reach, and waits for the machine", () => {
    rail({ agentsOutOfReach: [{ agent: "a2", lacks: ["codex"] }] });

    expect(screen.queryByTestId("handover-notice")).toBeNull();
    expect(screen.getByTestId("handover-waiting")).toBeTruthy();
  });

  it("does not say it to somebody who is not the task's assignee", () => {
    rail({ agentsOutOfReach: [{ agent: "a1", lacks: ["codex"] }] }, "claude");

    expect(screen.queryByText(/agent needs Codex/)).toBeNull();
  });

  // BP-1192. Each machine has a reason of its own, and neither alone explains why nothing takes it
  describe("that some of the machines lack a CLI for and the others refuse the gates of", () => {
    const split = (agent: string, reason = "no build script", lacks = ["codex"]) => ({ splitOutOfReach: [{ agent, lacks, reason }] });

    it("gives both reasons and the ways out", () => {
      rail(split("a1"));

      const notice = screen.getByTestId("handover-notice");
      expect(notice.dataset.reason).toBe("machines-split");
      expect(notice.textContent).toBe(
        "Nothing will run this yet. This task's agent needs Codex and its build or test gate on one machine. Where Codex runs, the gate does not: no build script. Fix that, sign in to Codex on another machine (codex login) and restart its worker, or choose another agent."
      );
    });

    it("reads whole when the machine gave no reason", () => {
      rail(split("a1", ""));

      expect(screen.getByTestId("handover-notice").textContent).toContain("the gate does not. Fix that, sign in");
    });

    it("says nothing for another agent, nor to somebody who is not the assignee", () => {
      rail(split("a2"));
      expect(screen.getByTestId("handover-waiting")).toBeTruthy();
      cleanup();
      rail(split("a1"), "claude");
      expect(screen.queryByText(/agent needs Codex/)).toBeNull();
    });
  });

  // BP-1165. The machine is live and takes other tasks, so only the screen can say why this one waits
  describe("whose checkout cannot run its build or test gate", () => {
    const refused = (agents: string[], reason = "no package-lock.json or build script") => ({
      gatesOutOfReach: { agents, reason },
    });

    it("says the machine cannot run them, in the checkout's own words", () => {
      rail(refused(["a1"]));

      const notice = screen.getByTestId("handover-notice");
      expect(notice.dataset.reason).toBe("machine-refuses-gates");
      expect(notice.textContent).toBe(
        "Nothing will run this yet. Your machine cannot run the build or test gate of this task's agent: no package-lock.json or build script. Fix that, or choose another agent."
      );
    });

    it("points at the checkouts when the machine gave no reason", () => {
      rail(refused(["a1"], ""));

      expect(screen.getByTestId("handover-notice").textContent).toContain(
        "the build or test gate of this task's agent. Fix its checkout, or choose another agent."
      );
    });

    it("says nothing for an agent without those gates, and waits for the machine", () => {
      rail(refused(["a2"]));

      expect(screen.queryByTestId("handover-notice")).toBeNull();
      expect(screen.getByTestId("handover-waiting")).toBeTruthy();
    });

    it("does not say it to somebody who is not the task's assignee", () => {
      rail(refused(["a1"]), "claude");

      expect(screen.queryByText(/cannot run the build or test gate/)).toBeNull();
    });
  });
});
