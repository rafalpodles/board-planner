// @vitest-environment happy-dom
import { PRESET_ROLES } from "@/lib/permissions";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, act } from "@testing-library/react";
import { ProjectBoardView } from "./ProjectBoardView";
import { ProjectBoard } from "@/hooks/use-project-board";
import { ApiProject, ApiTask } from "@/types";
import { OWNS_ITS_KEYS } from "@/lib/keyboard-scope";

const { api, toast } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() },
  toast: vi.fn(),
}));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { username: "owner", collapseEmptyColumns: false }, isAdmin: false }),
}));
const search = vi.hoisted(() => ({ value: "" }));
const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "p1" }),
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams(search.value),
}));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const project = {
  _id: "p1",
  key: "TP",
  name: "Test Project",
  permissions: [...PRESET_ROLES.member],
  columns: [{ id: "todo", label: "To Do", color: "#3b82f6", role: "approved", order: 0 }],
  categories: [],
  customFields: [],
  taskTemplates: [],
} as unknown as ApiProject;

const tasks = [
  {
    _id: "t1",
    taskNumber: 1,
    title: "A bug",
    status: "todo",
    priority: "medium",
    category: "bug",
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-01T00:00:00Z",
  },
] as ApiTask[];

// Every field the hook exposes; individual tests override only what they need
function makeBoard(overrides: Partial<ProjectBoard> = {}): ProjectBoard {
  return {
    project,
    tasks: [],
    sprints: [],
    assignableUsers: [],
    loading: false,
    loadError: false,
    reload: vi.fn(),
    viewMode: "board",
    loadedScope: "all",
    setViewMode: vi.fn(),
    showNewTask: false,
    setShowNewTask: vi.fn(),
    scope: "all",
    selectedTasks: new Set(),
    setSelectedTasks: vi.fn(),
    selectionMode: false,
    setSelectionMode: vi.fn(),
    confirmBulkDelete: false,
    setConfirmBulkDelete: vi.fn(),
    bulkDeleting: false,
    deleting: false,
    confirmContextDelete: null,
    setConfirmContextDelete: vi.fn(),
    moveQuestions: { question: null, sending: false, error: "", ask: () => false, answer: async () => {}, close: () => {} },
    bulkMoveResult: null,
    setBulkMoveResult: () => {},
    heldDelete: null,
    setHeldDelete: () => {},
    forceHeldDelete: async () => {},
    forcing: false,
    handleStatusChange: vi.fn(),
    handleTaskDrop: vi.fn(),
    handleReorder: vi.fn(),
    handleBulkMove: vi.fn(),
    handleBulkSprint: vi.fn(),
    handleBulkDelete: vi.fn(),
    applySprintChange: vi.fn(),
    patchTask: vi.fn(),
    handleAssigneeChange: vi.fn(),
    handleFieldValueChange: vi.fn(),
    handleRowSprintChange: vi.fn(),
    handleContextDuplicate: vi.fn(),
    handleContextDelete: vi.fn(),
    showArchived: false,
    setShowArchived: vi.fn(),
    heldArchive: null,
    setHeldArchive: vi.fn(),
    forceHeldArchive: vi.fn(),
    handleContextArchive: vi.fn(),
    handleContextRestore: vi.fn(),
    handleBulkArchive: vi.fn(),
    ...overrides,
  };
}

afterEach(cleanup);

describe("A read-only ProjectBoardView", () => {
  it("does not offer the empty-state Create Task button", () => {
    render(<ProjectBoardView board={makeBoard({ tasks: [] })} readOnly />);
    expect(screen.queryByRole("button", { name: "Create Task" })).toBeNull();
  });

  it("still offers the Create Task button when not read-only", () => {
    render(<ProjectBoardView board={makeBoard({ tasks: [] })} />);
    expect(screen.getByRole("button", { name: "Create Task" })).toBeTruthy();
  });

  it("does not carry a selection made elsewhere into a read-only render", () => {
    render(
      <ProjectBoardView
        board={makeBoard({ tasks, selectedTasks: new Set(["t1"]) })}
        readOnly
      />
    );
    const card = screen.getByRole("link", { name: /A bug/i });
    expect(card.className).not.toContain("border-primary");
  });

  it("paints the card as selected outside read-only mode", () => {
    render(<ProjectBoardView board={makeBoard({ tasks, selectedTasks: new Set(["t1"]) })} />);
    const card = screen.getByRole("link", { name: /A bug/i });
    expect(card.className).toContain("border-primary");
  });
});

describe("A read-only ProjectBoardView's other write paths", () => {
  it("does not offer the Select control", () => {
    render(<ProjectBoardView board={makeBoard({ tasks })} readOnly />);
    expect(screen.queryByRole("button", { name: /^Select/ })).toBeNull();
  });

  it("still offers the Select control when not read-only", () => {
    render(<ProjectBoardView board={makeBoard({ tasks })} />);
    expect(screen.getByRole("button", { name: /^Select/ })).toBeTruthy();
  });

  /**
   * The call rather than the modal: readOnly withholds the modal at the render too, so an
   * assertion that only looks for it stays green with the handler's own `!readOnly` deleted.
   * A test that did exactly that stood here and was removed with this one's arrival — measured,
   * not reasoned about: no single mutation could turn it red, the render gate included, which
   * "never mounts the new-task modal, even if showNewTask is already true" pins on its own.
   */
  it("does not even ask for the new-task modal on the n shortcut", () => {
    const setShowNewTask = vi.fn();
    render(<ProjectBoardView board={makeBoard({ tasks, setShowNewTask })} readOnly />);
    fireEvent.keyDown(document, { key: "n" });
    expect(setShowNewTask).not.toHaveBeenCalled();
  });

  it("opens the new-task modal on the n shortcut when not read-only", () => {
    const setShowNewTask = vi.fn();
    render(<ProjectBoardView board={makeBoard({ tasks, setShowNewTask })} />);
    fireEvent.keyDown(document, { key: "n" });
    expect(setShowNewTask).toHaveBeenCalledWith(true);
  });

  it("never mounts the new-task modal, even if showNewTask is already true", () => {
    render(<ProjectBoardView board={makeBoard({ tasks, showNewTask: true })} readOnly />);
    expect(screen.queryByRole("heading", { name: "New Task" })).toBeNull();
  });

  it("does not open the context menu on right-click", () => {
    render(<ProjectBoardView board={makeBoard({ tasks })} readOnly />);
    const card = screen.getByRole("link", { name: /A bug/i });
    fireEvent.contextMenu(card);
    expect(screen.queryByText("Duplicate")).toBeNull();
  });

  it("still opens the context menu on right-click when not read-only", () => {
    render(<ProjectBoardView board={makeBoard({ tasks })} />);
    const card = screen.getByRole("link", { name: /A bug/i });
    fireEvent.contextMenu(card);
    expect(screen.getByText("Duplicate")).toBeTruthy();
  });

  // A sprint can complete while the menu from an earlier, still-open right-click is on
  // screen; onTaskContextMenu being withheld only stops a NEW menu from opening.
  it("closes an already-open context menu once readOnly turns on", () => {
    const { rerender } = render(<ProjectBoardView board={makeBoard({ tasks })} />);
    const card = screen.getByRole("link", { name: /A bug/i });
    fireEvent.contextMenu(card);
    expect(screen.getByText("Duplicate")).toBeTruthy();

    rerender(<ProjectBoardView board={makeBoard({ tasks })} readOnly />);
    expect(screen.queryByText("Duplicate")).toBeNull();
  });

  it("closes an already-open delete confirmation once readOnly turns on", () => {
    const { rerender } = render(
      <ProjectBoardView board={makeBoard({ tasks, confirmContextDelete: "t1" })} />
    );
    expect(screen.getByRole("heading", { name: /^Delete [A-Z][A-Z0-9]*-\d+\?$/ })).toBeTruthy();

    rerender(
      <ProjectBoardView board={makeBoard({ tasks, confirmContextDelete: "t1" })} readOnly />
    );
    expect(screen.queryByRole("heading", { name: /^Delete [A-Z][A-Z0-9]*-\d+\?$/ })).toBeNull();
  });

  it("closes an already-open bulk-delete confirmation once readOnly turns on", () => {
    const { rerender } = render(
      <ProjectBoardView board={makeBoard({ tasks, confirmBulkDelete: true })} />
    );
    expect(screen.getByRole("heading", { name: /^Delete \d+ Tasks\?$/ })).toBeTruthy();

    rerender(
      <ProjectBoardView board={makeBoard({ tasks, confirmBulkDelete: true })} readOnly />
    );
    expect(screen.queryByRole("heading", { name: /^Delete \d+ Tasks\?$/ })).toBeNull();
  });
});

describe("ProjectBoardView's pinViewMode prop", () => {
  it("renders the board even when the stored preference is list", () => {
    const { container } = render(
      <ProjectBoardView board={makeBoard({ tasks, viewMode: "list" })} pinViewMode="board" />
    );
    expect(screen.getByTestId("column-todo")).toBeTruthy();
    expect(container.querySelector("table")).toBeNull();
  });

  it("renders list view when the stored preference is list and nothing is pinned", () => {
    const { container } = render(<ProjectBoardView board={makeBoard({ tasks, viewMode: "list" })} />);
    expect(container.querySelector("table")).toBeTruthy();
    expect(screen.queryByTestId("column-todo")).toBeNull();
  });

  it("leaves the view alone when v is pressed on a pinned board", () => {
    const setViewMode = vi.fn();
    render(<ProjectBoardView board={makeBoard({ tasks, setViewMode })} pinViewMode="board" />);
    fireEvent.keyDown(document, { key: "v" });
    expect(setViewMode).not.toHaveBeenCalled();
  });

  it("switches the view on v when nothing is pinned", () => {
    const setViewMode = vi.fn();
    render(<ProjectBoardView board={makeBoard({ tasks, setViewMode })} />);
    fireEvent.keyDown(document, { key: "v" });
    expect(setViewMode).toHaveBeenCalledWith("list");
  });
});

/**
 * The tag test stands on its own rather than being folded into one shortcut's test: the handler
 * reads the three tags on a single line, and dropping one of them leaves the other two green.
 */
/**
 * BP-654. A non-modal panel is on screen without being a layer, so `openLayerCount()` does not see
 * it and every board shortcut stayed live behind the PM chat. The rule is the subtree, not the
 * component: the board asks `ownsItsKeys`, and whatever sets the attribute is answered for.
 */
describe("ProjectBoardView and a surface that owns its keys", () => {
  it("fires no shortcut from inside one", () => {
    const setShowNewTask = vi.fn();
    const setViewMode = vi.fn();
    const reload = vi.fn();
    const { container } = render(
      <ProjectBoardView board={makeBoard({ tasks, setShowNewTask, setViewMode, reload })} />
    );
    const panel = container.appendChild(document.createElement("div"));
    panel.setAttribute(OWNS_ITS_KEYS, "");
    const button = panel.appendChild(document.createElement("button"));

    for (const key of ["v", "r", "n", "?"]) fireEvent.keyDown(button, { key });

    expect(setShowNewTask).not.toHaveBeenCalled();
    expect(setViewMode).not.toHaveBeenCalled();
    // `r` is in the loop above, so it is asserted here rather than left as a key nobody watches
    expect(reload).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "Keyboard Shortcuts" })).toBeNull();
  });

  // The control, and the point of the whole design: the board keeps its keys while the panel is
  // open, because the panel is not a layer
  it("fires them from a button that is not inside one", () => {
    const setShowNewTask = vi.fn();
    const { container } = render(
      <ProjectBoardView board={makeBoard({ tasks, setShowNewTask })} />
    );
    const elsewhere = container.appendChild(document.createElement("button"));

    fireEvent.keyDown(elsewhere, { key: "n" });

    expect(setShowNewTask).toHaveBeenCalledWith(true);
  });

  it("leaves Escape to the board when it was pressed outside one", () => {
    const setSelectedTasks = vi.fn();
    const { container } = render(
      <ProjectBoardView board={makeBoard({ tasks, setSelectedTasks })} />
    );
    const panel = container.appendChild(document.createElement("div"));
    panel.setAttribute(OWNS_ITS_KEYS, "");

    fireEvent.keyDown(panel, { key: "Escape" });
    expect(setSelectedTasks).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(setSelectedTasks).toHaveBeenCalled();
  });
});

describe("ProjectBoardView's typed-field guard", () => {
  for (const tag of ["input", "textarea", "select"] as const) {
    it(`fires no shortcut from a ${tag}`, () => {
      const setShowNewTask = vi.fn();
      const setViewMode = vi.fn();
      const { container } = render(
        <ProjectBoardView board={makeBoard({ tasks, setShowNewTask, setViewMode })} />
      );
      const target = container.appendChild(document.createElement(tag));

      fireEvent.keyDown(target, { key: "n" });
      fireEvent.keyDown(target, { key: "v" });
      fireEvent.keyDown(target, { key: "?" });

      expect(setShowNewTask).not.toHaveBeenCalled();
      expect(setViewMode).not.toHaveBeenCalled();
      expect(screen.queryByRole("heading", { name: "Keyboard Shortcuts" })).toBeNull();
    });
  }

  // BP-656: the arm the board's own copy of this rule was missing, before both call sites moved
  // to `isTypingTarget`. No product surface is contentEditable today, so this is the test that
  // keeps the rule the docs promise from rotting before the first rich-text field arrives.
  it("fires no shortcut from a contentEditable element", () => {
    const setShowNewTask = vi.fn();
    const setViewMode = vi.fn();
    const { container } = render(
      <ProjectBoardView board={makeBoard({ tasks, setShowNewTask, setViewMode })} />
    );
    const target = container.appendChild(document.createElement("div"));
    target.setAttribute("contenteditable", "true");

    fireEvent.keyDown(target, { key: "n" });
    fireEvent.keyDown(target, { key: "v" });
    fireEvent.keyDown(target, { key: "?" });

    expect(setShowNewTask).not.toHaveBeenCalled();
    expect(setViewMode).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "Keyboard Shortcuts" })).toBeNull();
  });

  // The control: the same three keys, dispatched anywhere else, all land
  it("fires every one of them from outside a field", () => {
    const setShowNewTask = vi.fn();
    const setViewMode = vi.fn();
    render(<ProjectBoardView board={makeBoard({ tasks, setShowNewTask, setViewMode })} />);

    fireEvent.keyDown(document, { key: "n" });
    fireEvent.keyDown(document, { key: "v" });
    fireEvent.keyDown(document, { key: "?" });

    expect(setShowNewTask).toHaveBeenCalledWith(true);
    expect(setViewMode).toHaveBeenCalledWith("list");
    expect(screen.getByRole("heading", { name: "Keyboard Shortcuts" })).toBeTruthy();
  });
});

describe("ProjectBoardView's loadedScope gate", () => {
  // board.tasks still holds the previous scope's list until its own request lands;
  // showing them under the new scope would be the board stating something untrue
  it("shows a spinner instead of stale cards while the new scope's tasks are in flight", () => {
    render(
      <ProjectBoardView board={makeBoard({ tasks, scope: "sprint-2", loadedScope: "sprint-1" })} />
    );
    expect(screen.queryByText("A bug")).toBeNull();
    expect(screen.getByRole("status", { name: "Loading tasks" })).toBeTruthy();
  });

  it("keeps the filter bar visible while the task area is blank", () => {
    render(
      <ProjectBoardView board={makeBoard({ tasks, scope: "sprint-2", loadedScope: "sprint-1" })} />
    );
    expect(screen.getByRole("button", { name: /^Select/ })).toBeTruthy();
  });

  it("renders the tasks once loadedScope catches up to scope", () => {
    render(<ProjectBoardView board={makeBoard({ tasks, scope: "sprint-2", loadedScope: "sprint-2" })} />);
    expect(screen.getByText("A bug")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Loading tasks" })).toBeNull();
  });

  it("does not blank the board on an ordinary poll that returns the same scope", () => {
    const { rerender } = render(
      <ProjectBoardView board={makeBoard({ tasks, scope: "all", loadedScope: "all" })} />
    );
    expect(screen.getByText("A bug")).toBeTruthy();

    rerender(<ProjectBoardView board={makeBoard({ tasks, scope: "all", loadedScope: "all" })} />);
    expect(screen.getByText("A bug")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Loading tasks" })).toBeNull();
  });
});

describe("ProjectBoardView's emptyState prop", () => {
  it("renders nothing when emptyState is explicitly null", () => {
    render(<ProjectBoardView board={makeBoard({ tasks: [] })} emptyState={null} />);
    expect(screen.queryByText("No tasks yet")).toBeNull();
    expect(screen.queryByRole("button", { name: "Create Task" })).toBeNull();
  });

  it("renders the project's own default when emptyState is omitted", () => {
    render(<ProjectBoardView board={makeBoard({ tasks: [] })} />);
    expect(screen.getByText("No tasks yet")).toBeTruthy();
  });

  /**
   * BP-588 review. `ConfirmDialog` hard-coded "Deleting…" as its busy label, and this was the first
   * change to give the *move* dialog a busy state — so a forced move announced itself as a delete,
   * beside a message saying the task's work would be lost.
   */
  it("says what a forced move is doing, not what a delete would be", () => {
    render(
      <ProjectBoardView
        board={makeBoard({
          tasks,
          moveQuestions: {
            question: { id: 1, taskKey: "TP-1", run: { workerName: "mac", phase: "agent" } as never, answers: {}, write: async () => {} },
            sending: true,
            error: "",
            ask: () => false,
            answer: async () => {},
            close: () => {},
          },
        })}
      />
    );

    expect(screen.getByRole("button", { name: "Moving…" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Deleting…" })).toBeNull();
  });
});

const twoColumns = {
  ...project,
  columns: [
    { id: "todo", label: "To Do", color: "#3b82f6", role: "approved", order: 0 },
    { id: "shipped", label: "Shipped", color: "#22c55e", role: "done", order: 1 },
  ],
} as unknown as ApiProject;

describe("The list view with a filter that matches nothing", () => {
  // The panel's open state is persisted; without this the next click closes it
  beforeEach(() => localStorage.clear());

  function renderList() {
    return render(
      <ProjectBoardView
        board={makeBoard({ project: twoColumns, tasks, viewMode: "list" })}
        pinViewMode="list"
      />
    );
  }

  function filterToNothing() {
    fireEvent.click(screen.getByText("Filters"));
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "done" } });
  }

  it("shows the rows while nothing is filtered", () => {
    renderList();
    expect(screen.getByText("A bug")).toBeTruthy();
    expect(screen.queryByText("No tasks match the filters")).toBeNull();
  });

  it("says so instead of rendering a blank page", () => {
    renderList();
    filterToNothing();

    expect(screen.queryByText("A bug")).toBeNull();
    expect(screen.getByText("No tasks match the filters")).toBeTruthy();
  });

  it("says search when a search is all that narrowed it", () => {
    renderList();
    fireEvent.change(screen.getByPlaceholderText(/Search tasks/), {
      target: { value: "nothing here matches" },
    });

    expect(screen.getByText("No tasks match the search")).toBeTruthy();
    expect(screen.queryByText("No tasks match the filters")).toBeNull();
    expect(screen.getByRole("button", { name: "Clear Search" })).toBeTruthy();
  });

  it("offers a way back that actually brings the rows back", () => {
    renderList();
    fireEvent.change(screen.getByPlaceholderText(/Search tasks/), {
      target: { value: "nothing here matches" },
    });
    filterToNothing();

    fireEvent.click(screen.getByRole("button", { name: "Clear Filters" }));

    expect(screen.getByText("A bug")).toBeTruthy();
    expect(screen.queryByText("No tasks match the filters")).toBeNull();
  });
});

describe("The Now view (BP-1247)", () => {
  beforeEach(() => {
    localStorage.clear();
    api.get.mockResolvedValue([]);
  });
  afterEach(() => localStorage.clear());

  const now = async (over: Partial<ProjectBoard>) => {
    render(<ProjectBoardView board={makeBoard({ project: twoColumns, viewMode: "list", ...over })} />);
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    fireEvent.click(await screen.findByRole("button", { name: "Now" }));
  };
  const headings = () => screen.getAllByTestId("list-group-header").map((row) => row.textContent);

  it("leaves out a task in no group, and says of each empty group that it is", async () => {
    await now({ tasks });
    expect(screen.queryByText("A bug")).toBeNull();
    expect(screen.queryByText(/No tasks match/)).toBeNull();
    expect(headings()).toEqual(["Being Worked On0", "Waiting for a Person0", "Gone Quiet0"]);
    expect(screen.getAllByTestId("list-group-empty").map((row) => row.textContent)).toEqual([
      "Nothing is being worked on.",
      "Nothing waits for a person.",
      "Nothing has gone quiet.",
    ]);
  });

  it("puts a task under its group with what it waits for, and leaves only Title, Key and Assignee beside it", async () => {
    await now({ tasks: [{ ...tasks[0], waitingFor: { reason: "verdict" } }] as never });
    expect(headings()[1]).toBe("Waiting for a Person1");
    expect(screen.getByTestId("activity-line").textContent).toBe("A refused change waits for an answer");
    expect(screen.getAllByRole("columnheader").map((th) => th.textContent?.trim())).toEqual(["Key", "Title", "Assignee"]);
  });

  it("does not say nothing waits while a sprint or another filter hides what does", async () => {
    await now({ tasks, scope: "backlog", loadedScope: "backlog" });
    expect(screen.getAllByTestId("list-group-empty").map((row) => row.textContent)).toEqual(Array(3).fill("Nothing here matches the filters."));
    cleanup();
    localStorage.clear();

    await now({ tasks: [{ ...tasks[0], waitingFor: { reason: "verdict" } }, { ...tasks[0], _id: "t2", taskNumber: 2, title: "Another", waitingFor: { reason: "verdict" } }] as never });
    expect(screen.getAllByText("Nothing is being worked on.")).toHaveLength(1);
    fireEvent.change(screen.getByPlaceholderText(/Search tasks/), { target: { value: "Another" } });
    expect(screen.queryByText("Nothing is being worked on.")).toBeNull();
    expect(screen.getAllByText("Nothing here matches the filters.")).toHaveLength(2);
  });

  it.each([["Priority", "low"], ["Category", "chore"]])("says so under a %s filter as well", async (label, value) => {
    const waitingFor = { reason: "verdict" };
    const kept = { ...tasks[0], priority: "low", category: "chore", waitingFor };
    const hidden = { ...kept, _id: "t2", taskNumber: 2, title: "Hidden", priority: "high", category: "bug" };
    await now({ tasks: [kept, hidden] as never, project: { ...twoColumns, categories: [{ name: "bug" }, { name: "chore" }] } as never });
    expect(screen.getAllByTestId("list-group-empty").map((row) => row.textContent)).toEqual(["Nothing is being worked on.", "Nothing has gone quiet."]);

    fireEvent.click(screen.getByText("Filters"));
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    expect(screen.getAllByTestId("row-title").map((title) => title.textContent)).toEqual(["A bug"]);
    expect(screen.getAllByTestId("list-group-empty").map((row) => row.textContent)).toEqual(Array(2).fill("Nothing here matches the filters."));
  });

  it("leaves one heading once one group is chosen in the filter", async () => {
    await now({ tasks });
    fireEvent.click(screen.getByText("Filters"));
    fireEvent.change(screen.getByLabelText("Activity"), { target: { value: "quiet" } });
    expect(headings()).toEqual(["Gone Quiet0"]);
  });

  it("opens the task J went to, and nothing else, after an assignee was picked in another row", async () => {
    let release!: () => void;
    const list = [1, 2].map((n) => ({ ...tasks[0], _id: `t${n}`, taskNumber: n, title: `Task ${n}` }));
    const anna = { _id: "u9", username: "anna", fullName: "Anna" };
    render(
      <ProjectBoardView
        board={makeBoard({ project: twoColumns, viewMode: "list", tasks: list as never, assignableUsers: [anna] as never, handleAssigneeChange: () => new Promise<void>((r) => (release = r)) })}
      />
    );
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
    const trigger = screen.getByRole("combobox", { name: /Assignee for .*Task 1/ });
    fireEvent.click(trigger);
    await act(async () => screen.getAllByRole("option").find((o) => o.textContent?.includes("Anna"))!.click());
    expect(document.activeElement).toBe(trigger);

    press("j");
    press("j");
    await act(async () => release());
    push.mockClear();
    press("Enter");

    expect(push.mock.calls).toEqual([[expect.stringMatching(/2$/)]]);
    expect(screen.queryByRole("listbox")).toBeNull();

    act(() => trigger.focus());
    press("Enter");
    expect(push).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("listbox")).toBeTruthy();
  });

  it("filters the plain list by one group, with the line under each title and a chip for the filter", async () => {
    const waiting = { ...tasks[0], waitingFor: { reason: "verdict" } };
    const held = { ...tasks[0], _id: "t2", taskNumber: 2, title: "Held", hold: { user: null, client: "Claude Code", session: null, since: "2026-08-01T00:00:00Z", quiet: false } };
    render(<ProjectBoardView board={makeBoard({ project: twoColumns, viewMode: "list", tasks: [waiting, held] as never })} />);
    expect(screen.queryByTestId("activity-line")).toBeNull();

    fireEvent.click(screen.getByText("Filters"));
    fireEvent.change(screen.getByLabelText("Activity"), { target: { value: "waiting" } });

    expect(screen.getAllByTestId("row-title").map((title) => title.textContent)).toEqual(["A bug"]);
    expect(screen.queryByTestId("list-group-header")).toBeNull();
    expect(screen.getByTestId("activity-line").textContent).toBe("A refused change waits for an answer");

    fireEvent.click(screen.getByRole("button", { name: /Waiting for a Person/ }));
    expect(screen.getAllByTestId("row-title")).toHaveLength(2);

    fireEvent.change(screen.getByLabelText("Activity"), { target: { value: "any" } });
    expect(screen.getByRole("button", { name: /In Any Group/ })).toBeTruthy();
    expect(screen.getAllByTestId("row-title")).toHaveLength(2);
  });

  it("opens from a ?view=now link, without asking for the saved views", async () => {
    window.history.replaceState(null, "", "/projects/TP?view=now");
    api.get.mockClear();
    const fields = [{ _id: "f1", name: "Team", fieldType: "text", showInList: true, archived: false }];
    const board = makeBoard({ project: null as never, viewMode: "list", tasks });
    const { rerender } = render(<ProjectBoardView board={board} />);
    rerender(<ProjectBoardView board={{ ...board, project: { ...twoColumns, customFields: fields } as never }} />);

    await waitFor(() => expect(headings()).toHaveLength(3));
    expect(window.location.search).toBe("");
    expect(api.get).not.toHaveBeenCalledWith("/api/projects/p1/views");
    expect(toast).not.toHaveBeenCalledWith(expect.anything(), "error");
    expect(screen.getAllByRole("columnheader").map((th) => th.textContent?.trim())).toEqual(["Key", "Title", "Assignee"]);
  });

  it("says the filters match nothing when more than the activity is filtered", async () => {
    await now({ tasks });
    fireEvent.change(screen.getByPlaceholderText(/Search tasks/), { target: { value: "nothing here" } });
    expect(screen.getByText("No tasks match the filters")).toBeTruthy();
  });
});

describe("J and K in the list while other people change the board (BP-1284)", () => {
  const row = (n: number, order: number) => ({ ...tasks[0], _id: `t${n}`, taskNumber: n, title: `Task ${n}`, order }) as ApiTask;
  const view = (...shown: number[]) => (
    <ProjectBoardView board={makeBoard({ tasks: shown.map(row), viewMode: "list" })} />
  );
  const press = (key: string) => fireEvent.keyDown(document, { key });
  const ringed = () => [...document.querySelectorAll("tr.ring-2")].map((el) => el.textContent?.match(/Task \d/)?.[0]);
  const scrolled = vi.spyOn(HTMLElement.prototype, "scrollIntoView");

  beforeEach(() => {
    localStorage.clear();
    push.mockClear();
    scrolled.mockClear();
  });

  it("stays on the task, not on its place, so Enter opens what the reader chose, and scrolls nothing", () => {
    const { rerender } = render(view(1, 2, 3));
    press("j");
    press("j");
    expect(ringed()).toEqual(["Task 2"]);
    const before = scrolled.mock.calls.length;

    rerender(view(9, 1, 2, 3));
    expect(ringed()).toEqual(["Task 2"]);
    expect(scrolled.mock.calls.length).toBe(before);
    press("Enter");
    expect(push.mock.calls).toEqual([["/projects/p1/tasks/2"]]);
  });

  it.each([
    ["j", "Task 3"],
    ["k", "Task 1"],
  ])("opens nothing once the task has left, and %s goes on from where it was", (key, next) => {
    const { rerender } = render(view(8, 9, 1, 2, 3));
    for (let i = 0; i < 4; i++) press("j");
    expect(ringed()).toEqual(["Task 2"]);
    rerender(view(9, 1, 2, 3));
    rerender(view(9, 1, 3));
    expect(ringed()).toEqual([]);
    press("Enter");
    expect(push).not.toHaveBeenCalled();

    press(key);
    expect(ringed()).toEqual([next]);
  });

  it("stops at either end", () => {
    render(view(1, 2));
    press("k");
    expect(ringed()).toEqual(["Task 1"]);
    press("k");
    for (let i = 0; i < 4; i++) press("j");
    expect(ringed()).toEqual(["Task 2"]);
  });

  it("goes to the last task when the one in focus was last and has left", () => {
    const { rerender } = render(view(1, 2, 3));
    for (let i = 0; i < 3; i++) press("j");
    rerender(view(1, 2));
    press("j");
    expect(ringed()).toEqual(["Task 2"]);
  });
});

describe("The board view with a filter that matches nothing", () => {
  beforeEach(() => localStorage.clear());

  it("filters the cards away without the list's empty state", () => {
    render(<ProjectBoardView board={makeBoard({ project: twoColumns, tasks, viewMode: "board" })} />);
    expect(screen.getByText("A bug")).toBeTruthy();

    fireEvent.click(screen.getByText("Filters"));
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "done" } });

    expect(screen.queryByText("A bug")).toBeNull();
    expect(screen.queryByText(/No tasks match/)).toBeNull();
    expect(screen.getByText("To Do")).toBeTruthy();
  });
});

describe("ProjectBoardView and a ?view= link", () => {
  const savedView = (over: Record<string, unknown> = {}) => ({
    _id: "v1",
    name: "Urgent list",
    shared: true,
    mine: false,
    canEdit: false,
    filters: {},
    search: "",
    sortField: "manual",
    sortDir: "asc",
    viewMode: "list",
    groupBy: "",
    sprintScope: "all",
    hiddenColumns: [],
    ...over,
  });

  const at = (url: string) => window.history.replaceState(null, "", url);

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    api.get.mockResolvedValue([]);
    at("/projects/TP");
  });

  it("applies the view it names, and takes the parameter off the address, keeping the rest", async () => {
    api.get.mockResolvedValue([savedView({ viewMode: "list", sprintScope: "s9" })]);
    at("/projects/TP?sprint=s9&view=v1#top");
    const setViewMode = vi.fn();
    const onScopeChange = vi.fn();

    render(
      <ProjectBoardView
        board={makeBoard({ tasks, setViewMode, sprints: [{ _id: "s9" } as never] })}
        onScopeChange={onScopeChange}
      />
    );

    await waitFor(() => expect(setViewMode).toHaveBeenCalledWith("list"));
    expect(onScopeChange).toHaveBeenCalledWith("s9");
    expect(window.location.search).toBe("?sprint=s9");
    expect(window.location.hash).toBe("#top");
    expect(api.get).toHaveBeenCalledWith("/api/projects/p1/views");
  });

  it("asks for the list once, however often it renders", async () => {
    at("/projects/TP?view=v1");
    const { rerender } = render(<ProjectBoardView board={makeBoard({ tasks })} />);
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));
    // The address is clean now, so only the ref can stop a second read: put the parameter back
    at("/projects/TP?view=v1");
    rerender(<ProjectBoardView board={makeBoard({ tasks })} />);
    rerender(<ProjectBoardView board={makeBoard({ tasks })} />);
    await act(async () => {});

    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it("says so, and still cleans the address, when the view is gone or not for this reader", async () => {
    api.get.mockResolvedValue([savedView({ _id: "other" })]);
    at("/projects/TP?view=v1");

    render(<ProjectBoardView board={makeBoard({ tasks })} />);

    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining("gone"), "error"));
    expect(window.location.search).toBe("");
  });

  it("says so when the views could not be read", async () => {
    api.get.mockRejectedValue(new Error("down"));
    at("/projects/TP?view=v1");

    render(<ProjectBoardView board={makeBoard({ tasks })} />);

    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining("could not be opened"), "error"));
  });

  it("does nothing without the parameter", async () => {
    render(<ProjectBoardView board={makeBoard({ tasks })} />);
    await act(async () => {});
    expect(api.get).not.toHaveBeenCalled();
  });

  it("leaves a pinned host alone, address included", async () => {
    at("/projects/TP?view=v1");

    render(<ProjectBoardView board={makeBoard({ tasks })} pinViewMode="board" readOnly />);
    await act(async () => {});

    expect(api.get).not.toHaveBeenCalled();
    expect(window.location.search).toBe("?view=v1");
    expect(screen.queryByRole("button", { name: "Views" })).toBeNull();
  });

  it("offers the Views menu on the board's own page", () => {
    render(<ProjectBoardView board={makeBoard({ tasks })} />);
    expect(screen.getByRole("button", { name: "Views" })).toBeTruthy();
  });

  it("moves to the view's sprint scope when the sprint exists, and to all when it does not", async () => {
    api.get.mockResolvedValue([savedView({ sprintScope: "ghost" })]);
    at("/projects/TP?view=v1");
    const onScopeChange = vi.fn();

    render(
      <ProjectBoardView board={makeBoard({ tasks, scope: "backlog" })} onScopeChange={onScopeChange} />
    );

    await waitFor(() => expect(onScopeChange).toHaveBeenCalledWith("all"));
  });

  it("leaves the scope alone when the view is already on it", async () => {
    api.get.mockResolvedValue([savedView({ sprintScope: "backlog" })]);
    at("/projects/TP?view=v1");
    const onScopeChange = vi.fn();
    const setViewMode = vi.fn();

    render(
      <ProjectBoardView board={makeBoard({ tasks, scope: "backlog", setViewMode })} onScopeChange={onScopeChange} />
    );

    await waitFor(() => expect(setViewMode).toHaveBeenCalled());
    expect(onScopeChange).not.toHaveBeenCalled();
  });
});

describe("ProjectBoardView's rows on the board", () => {
  const stored = (groupBy: string) => localStorage.setItem("board-filters:p1", JSON.stringify({ groupBy }));
  const manyTasks = [
    { ...tasks[0], _id: "t1", taskNumber: 1, priority: "urgent" },
    { ...tasks[0], _id: "t2", taskNumber: 2, priority: "low" },
  ] as ApiTask[];

  beforeEach(() => localStorage.clear());

  it("draws a row per priority on the board once the grouping is stored", async () => {
    stored("priority");
    render(<ProjectBoardView board={makeBoard({ tasks: manyTasks })} />);

    await waitFor(() => expect(screen.getAllByTestId("board-lane-header")).toHaveLength(2));
    expect(screen.getByLabelText("Group tasks by")).toHaveProperty("value", "priority");
  });

  it("draws no rows for a grouping the board cannot lay out, and offers the three it can", async () => {
    stored("status");
    render(<ProjectBoardView board={makeBoard({ tasks: manyTasks })} />);

    const select = (await screen.findByLabelText("Group tasks by")) as HTMLSelectElement;
    expect(screen.queryAllByTestId("board-lane-header")).toHaveLength(0);
    expect([...select.options].map((o) => o.text)).toEqual(["No Grouping", "Group: Assignee", "Group: Priority", "Group: Category"]);
    expect(select.value).toBe("");
  });

  it("draws no rows where the view is pinned, whatever is stored", async () => {
    stored("priority");
    render(<ProjectBoardView board={makeBoard({ tasks: manyTasks })} pinViewMode="board" readOnly />);

    await act(async () => {});
    expect(screen.queryAllByTestId("board-lane-header")).toHaveLength(0);
    expect(screen.queryByLabelText("Group tasks by")).toBeNull();
  });

  it("folding a row drops its tasks from the selection", async () => {
    stored("priority");
    const setSelectedTasks = vi.fn();
    render(<ProjectBoardView board={makeBoard({ tasks: manyTasks, selectedTasks: new Set(["t1", "t2"]), setSelectedTasks })} />);
    await waitFor(() => expect(screen.getAllByTestId("board-lane-header")).toHaveLength(2));

    fireEvent.click(screen.getAllByTestId("board-lane-header")[0].querySelector("button")!);

    const update = setSelectedTasks.mock.calls.at(-1)![0] as (prev: Set<string>) => Set<string>;
    expect([...update(new Set(["t1", "t2"]))]).toEqual(["t2"]);
  });
});

// BP-1034: the setup guide links to ?new=1, often from this very board, so the address is watched
describe("?new=1 on the address", () => {
  afterEach(() => {
    search.value = "";
    window.history.replaceState(null, "", "/");
  });

  it("opens the new-task modal and takes the parameter off the address", () => {
    search.value = "new=1";
    window.history.replaceState(null, "", "/projects/TP?new=1");
    const setShowNewTask = vi.fn();

    render(<ProjectBoardView board={makeBoard({ tasks, setShowNewTask })} />);

    expect(setShowNewTask).toHaveBeenCalledWith(true);
    expect(window.location.search).toBe("");
  });

  it("opens it again for a second arrival on a board that is already showing", () => {
    const setShowNewTask = vi.fn();
    const { rerender } = render(<ProjectBoardView board={makeBoard({ tasks, setShowNewTask })} />);
    expect(setShowNewTask).not.toHaveBeenCalled();

    search.value = "new=1";
    rerender(<ProjectBoardView board={makeBoard({ tasks, setShowNewTask })} />);

    expect(setShowNewTask).toHaveBeenCalledWith(true);
  });

  it("asks for nothing on a read-only board", () => {
    search.value = "new=1";
    const setShowNewTask = vi.fn();

    render(<ProjectBoardView board={makeBoard({ tasks, setShowNewTask })} readOnly />);

    expect(setShowNewTask).not.toHaveBeenCalled();
  });
});

describe("ProjectBoardView and the reader's role (BP-1180)", () => {
  const as = (permissions: readonly string[], over: Partial<ProjectBoard> = {}) =>
    makeBoard({ project: { ...project, permissions: [...permissions] } as ApiProject, ...over });

  it("offers a viewer no Select, no Create Task and no n shortcut", () => {
    const setShowNewTask = vi.fn();
    render(<ProjectBoardView board={as([...PRESET_ROLES.viewer], { tasks: [], setShowNewTask })} />);
    expect(screen.queryByRole("button", { name: /^Select/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create Task" })).toBeNull();
    fireEvent.keyDown(document, { key: "n" });
    expect(setShowNewTask).not.toHaveBeenCalled();
  });

  it("offers a commenter no Select either", () => {
    render(<ProjectBoardView board={as([...PRESET_ROLES.commenter], { tasks })} />);
    expect(screen.queryByRole("button", { name: /^Select/ })).toBeNull();
  });

  it("withholds New task from a role that may edit and move but not create", () => {
    const setShowNewTask = vi.fn();
    render(
      <ProjectBoardView
        board={as(["project.read", "task.edit", "task.move"], { tasks: [], setShowNewTask })}
      />
    );
    expect(screen.queryByRole("button", { name: "Create Task" })).toBeNull();
    fireEvent.keyDown(document, { key: "n" });
    expect(setShowNewTask).not.toHaveBeenCalled();
  });

  it.each([
    ["viewer", PRESET_ROLES.viewer, false],
    ["commenter", PRESET_ROLES.commenter, false],
    ["member", PRESET_ROLES.member, true],
  ] as const)("on an empty board asks a %s to create a task only where the role may", (_role, permissions, creates) => {
    render(<ProjectBoardView board={as([...permissions], { tasks: [] })} />);
    expect(!!screen.queryByText("Create your first task to get started")).toBe(creates);
    expect(!!screen.queryByText("Tasks will appear here once someone adds them")).toBe(!creates);
  });

  it.each([
    ["viewer", PRESET_ROLES.viewer, false],
    ["member", PRESET_ROLES.member, true],
  ] as const)("offers a %s the Views menu, with Save view only where the role may save one", async (_role, permissions, saves) => {
    api.get.mockResolvedValue([]);
    render(<ProjectBoardView board={as([...permissions], { tasks })} />);
    fireEvent.click(screen.getByRole("button", { name: "Views" }));
    await screen.findByRole("dialog", { name: "Views" });
    expect(!!screen.queryByRole("button", { name: "Save View" })).toBe(saves);
  });

  it("offers a member every one of them", () => {
    const setShowNewTask = vi.fn();
    render(<ProjectBoardView board={as([...PRESET_ROLES.member], { tasks, setShowNewTask })} />);
    expect(screen.getByRole("button", { name: /^Select/ })).toBeTruthy();
    fireEvent.keyDown(document, { key: "n" });
    expect(setShowNewTask).toHaveBeenCalledWith(true);
  });
});

