// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, act, within } from "@testing-library/react";
import { StrictMode } from "react";
import { PlanningView } from "./PlanningView";
import { ProjectBoard } from "@/hooks/use-project-board";
import { ApiProject, ApiSprint, ApiTask } from "@/types";

const { api, toast } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() },
  toast: vi.fn(),
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const project = {
  _id: "p1",
  key: "TP",
  name: "Test Project",
  columns: [
    { id: "todo", label: "To Do", color: "#3b82f6", role: "approved", order: 0 },
    // A done-role column under an id nothing hardcodes — pins that filtering goes through
    // columnIdsWithRole rather than a literal "done" comparison
    { id: "shipped", label: "Shipped", color: "#22c55e", role: "done", order: 1 },
  ],
  categories: [],
  customFields: [],
  taskTemplates: [],
} as unknown as ApiProject;

const sprints = [
  {
    _id: "s1",
    name: "Sprint 12",
    startDate: "2026-07-20T00:00:00Z",
    endDate: "2026-08-03T00:00:00Z",
    goal: "",
    status: "active",
    taskCount: 1,
    doneCount: 0,
  },
] as ApiSprint[];

const sprintTasks = [
  {
    _id: "t9",
    taskNumber: 9,
    title: "Ship the header",
    status: "todo",
    priority: "medium",
    category: "bug",
    order: 0,
    sprint: "s1",
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-01T00:00:00Z",
  },
] as ApiTask[];

const projectWithEstimate = {
  ...project,
  estimateFieldId: "f1",
  customFields: [{ _id: "f1", name: "Story points", fieldType: "number" }],
} as unknown as ApiProject;

// One of the three sits in the done-role column; while the filter box is empty it is the
// difference between this list's length and the "Backlog (2)" count the pane shows
const backlogTasks = [
  {
    _id: "t1",
    taskNumber: 1,
    title: "Fix the login redirect",
    status: "todo",
    priority: "medium",
    category: "bug",
    order: 0,
    sprint: null,
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-01T00:00:00Z",
  },
  {
    _id: "t2",
    taskNumber: 2,
    title: "Rename the export button",
    status: "todo",
    priority: "medium",
    category: "bug",
    order: 1,
    sprint: null,
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-01T00:00:00Z",
  },
  {
    _id: "t3",
    taskNumber: 3,
    title: "Already shipped",
    status: "shipped",
    priority: "medium",
    category: "bug",
    order: 2,
    sprint: null,
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-01T00:00:00Z",
  },
] as ApiTask[];

// Every field the hook exposes; PlanningView only reads project/tasks/sprints/applySprintChange,
// but it is typed to take the whole ProjectBoard
function makeBoard(overrides: Partial<ProjectBoard> = {}): ProjectBoard {
  return {
    project,
    tasks: sprintTasks,
    sprints,
    assignableUsers: [],
    loading: false,
    loadError: false,
    reload: vi.fn(),
    viewMode: "board",
    setViewMode: vi.fn(),
    showNewTask: false,
    setShowNewTask: vi.fn(),
    scope: "s1",
    loadedScope: "s1",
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

// Only "text/plain" carries the dragged task's id, mirroring the one key PlanningPane
// actually reads — a stub that answers every key alike would never notice the source
// asking for the wrong one.
function dataTransferFor(taskId: string) {
  return { getData: (key: string) => (key === "text/plain" ? taskId : "") };
}

async function renderPlanning(overrides: Partial<ProjectBoard> = {}) {
  api.get.mockImplementation((url: string) => {
    if (url === "/api/projects/p1/tasks?sprint=backlog&view=board") {
      return Promise.resolve(backlogTasks.map((t) => ({ ...t })));
    }
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });

  const board = makeBoard(overrides);
  const view = render(<PlanningView projectId="p1" board={board} sprintId="s1" />);
  // The backlog fetch is the async part; everything else is already on `board`
  await screen.findByText("Backlog (2)");
  return view;
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  toast.mockReset();
});
afterEach(cleanup);

describe("PlanningView", () => {
  it("loads the backlog with the existing filter rather than a new one", async () => {
    await renderPlanning();
    expect(api.get).toHaveBeenCalledWith("/api/projects/p1/tasks?sprint=backlog&view=board");
  });

  it("shows a count on each pane", async () => {
    await renderPlanning();
    expect(screen.getByText("Backlog (2)")).toBeTruthy();
    expect(screen.getByText("Sprint 12 (1)")).toBeTruthy();
  });

  it("narrows the backlog with the text filter", async () => {
    await renderPlanning();
    fireEvent.change(screen.getByPlaceholderText("Filter backlog"), {
      target: { value: "login" },
    });
    expect(screen.getByText("Fix the login redirect")).toBeTruthy();
    expect(screen.queryByText("Rename the export button")).toBeNull();
  });

  it("hides a task sitting in a done column until something is typed", async () => {
    await renderPlanning();
    expect(screen.queryByText("Already shipped")).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("Filter backlog"), {
      target: { value: "shipped" },
    });
    expect(screen.getByText("Already shipped")).toBeTruthy();
  });

  it("sets the sprint when a task is added", async () => {
    await renderPlanning();
    fireEvent.click(screen.getByRole("button", { name: "Add Fix the login redirect to the sprint" }));
    expect(api.put).toHaveBeenCalledWith("/api/projects/p1/tasks/t1", { sprint: "s1" });
  });

  it("clears the sprint when a task is removed", async () => {
    await renderPlanning();
    fireEvent.click(screen.getByRole("button", { name: "Remove Ship the header from the sprint" }));
    expect(api.put).toHaveBeenCalledWith("/api/projects/p1/tasks/t9", { sprint: null });
  });

  it("moves the row across before the server answers", async () => {
    let settle: (v: unknown) => void = () => {};
    api.put.mockImplementation(() => new Promise((r) => { settle = r; }));
    await renderPlanning();
    fireEvent.click(screen.getByRole("button", { name: /Add Fix the login redirect/ }));
    expect(screen.getByText("Backlog (1)")).toBeTruthy();
    settle({});
  });

  it("returns the task to the pane it came from when adding fails", async () => {
    api.put.mockRejectedValue(new Error("nope"));
    await renderPlanning();
    fireEvent.click(screen.getByRole("button", { name: /Add Fix the login redirect/ }));
    await waitFor(() => expect(screen.getByText("Backlog (2)")).toBeTruthy());
    expect(screen.getByText("Fix the login redirect")).toBeTruthy();
    expect(toast).toHaveBeenCalledWith("Failed to move task", "error");
  });

  // The clicked button unmounts the instant its task leaves the pane, dropping focus to
  // <body> — this pins that PlanningPane sends it somewhere useful instead
  it("moves focus to the next action button when a move unmounts the one that had it", async () => {
    await renderPlanning();
    const firstButton = screen.getByRole("button", {
      name: "Add Fix the login redirect to the sprint",
    });
    firstButton.focus();
    fireEvent.click(firstButton);

    const nextButton = await screen.findByRole("button", {
      name: "Add Rename the export button to the sprint",
    });
    await waitFor(() => expect(document.activeElement).toBe(nextButton));
  });

  it("returns the task to the pane it came from when removing fails", async () => {
    api.put.mockRejectedValue(new Error("nope"));
    await renderPlanning();
    fireEvent.click(screen.getByRole("button", { name: /Remove Ship the header/ }));
    await waitFor(() => expect(screen.getByText("Sprint 12 (1)")).toBeTruthy());
    expect(screen.getByText("Ship the header")).toBeTruthy();
    expect(toast).toHaveBeenCalledWith("Failed to move task", "error");
  });

  it("drops a dragged task into the sprint pane", async () => {
    await renderPlanning();
    fireEvent.drop(screen.getByTestId("planning-pane-sprint"), {
      dataTransfer: dataTransferFor("t1"),
    });
    expect(api.put).toHaveBeenCalledWith("/api/projects/p1/tasks/t1", { sprint: "s1" });
  });

  it("drops a dragged task into the backlog pane", async () => {
    await renderPlanning();
    fireEvent.drop(screen.getByTestId("planning-pane-backlog"), {
      dataTransfer: dataTransferFor("t9"),
    });
    expect(api.put).toHaveBeenCalledWith("/api/projects/p1/tasks/t9", { sprint: null });
  });

  it("keeps a task dropped into the backlog while the backlog is still loading", async () => {
    let answer: (tasks: ApiTask[]) => void = () => {};
    api.get.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    api.put.mockResolvedValue({});
    render(<PlanningView projectId="p1" board={makeBoard()} sprintId="s1" />);

    fireEvent.drop(screen.getByTestId("planning-pane-backlog"), {
      dataTransfer: dataTransferFor("t9"),
    });
    // What the server read before the move reached it
    await act(async () => answer(backlogTasks.map((t) => ({ ...t }))));

    expect(await screen.findByText("Backlog (3)")).toBeTruthy();
    expect(within(screen.getByTestId("planning-pane-backlog")).getByText("Ship the header")).toBeTruthy();
  });

  it("keeps a task dropped while the backlog had failed, once Retry loads it", async () => {
    const answers: { ok: (tasks: ApiTask[]) => void; fail: (e: Error) => void }[] = [];
    api.get.mockImplementation(() => new Promise((ok, fail) => answers.push({ ok, fail })));
    api.put.mockImplementation(() => new Promise(() => {}));
    render(<PlanningView projectId="p1" board={makeBoard()} sprintId="s1" />);

    await act(async () => answers[0].fail(new Error("offline")));
    fireEvent.drop(screen.getByTestId("planning-pane-backlog"), {
      dataTransfer: dataTransferFor("t9"),
    });
    fireEvent.click(await screen.findByRole("button", { name: /Retry/ }));
    // The server read before the still-pending PUT reached it
    await act(async () => answers[1].ok(backlogTasks.map((t) => ({ ...t }))));

    expect(await screen.findByText("Backlog (3)")).toBeTruthy();
  });

  // StrictMode runs the fetch effect twice; the first request's answer must not land last
  it("ignores a superseded backlog response that answers late", async () => {
    const answers: ((tasks: ApiTask[]) => void)[] = [];
    api.get.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    render(
      <StrictMode>
        <PlanningView projectId="p1" board={makeBoard()} sprintId="s1" />
      </StrictMode>
    );
    expect(answers).toHaveLength(2);

    await act(async () => answers[1](backlogTasks.map((t) => ({ ...t }))));
    expect(await screen.findByText("Backlog (2)")).toBeTruthy();

    await act(async () => answers[0]([]));
    expect(screen.getByText("Backlog (2)")).toBeTruthy();
  });

  it("writes nothing when a task is dropped back onto the pane it is already in", async () => {
    await renderPlanning();
    fireEvent.drop(screen.getByTestId("planning-pane-backlog"), {
      dataTransfer: dataTransferFor("t1"),
    });
    fireEvent.drop(screen.getByTestId("planning-pane-sprint"), {
      dataTransfer: dataTransferFor("t9"),
    });
    expect(api.put).not.toHaveBeenCalled();
  });

  // PlanningPane's onDrop reads the id off "text/plain" specifically; a stub that answers
  // any key would never notice the source asking for a different one
  it("ignores a drop whose payload sits under a key the pane never asked for", async () => {
    await renderPlanning();
    fireEvent.drop(screen.getByTestId("planning-pane-sprint"), {
      dataTransfer: { getData: (key: string) => (key === "application/x-other" ? "t1" : "") },
    });
    expect(api.put).not.toHaveBeenCalled();
  });

  // onDragOver must call preventDefault, or the browser's native HTML5 DnD contract never
  // permits a drop at that position in the first place — fireEvent returns false exactly
  // when the default was prevented, mirroring Board.test.tsx:221's own drag-over check
  it("prevents the default drag-over so a drop can land", async () => {
    await renderPlanning();
    const notPrevented = fireEvent.dragOver(screen.getByTestId("planning-pane-sprint"));
    expect(notPrevented).toBe(false);
  });

  it("does not show the previous sprint's tasks under the new sprint's name mid-switch", async () => {
    const { rerender } = await renderPlanning();
    expect(screen.getByText("Sprint 12 (1)")).toBeTruthy();

    const otherSprints = [
      ...sprints,
      {
        _id: "s2",
        name: "Sprint 13",
        startDate: "2026-08-04T00:00:00Z",
        endDate: "2026-08-17T00:00:00Z",
        goal: "",
        status: "planned",
        taskCount: 0,
        doneCount: 0,
      },
    ] as ApiSprint[];

    // loadedScope still says "s1": board.tasks has not caught up with the new sprint yet
    rerender(
      <PlanningView
        projectId="p1"
        board={makeBoard({ sprints: otherSprints, loadedScope: "s1" })}
        sprintId="s2"
      />
    );

    expect(screen.queryByText("Ship the header")).toBeNull();
    expect(screen.getByText("Sprint 13")).toBeTruthy();
    expect(screen.queryByText("Sprint 13 (1)")).toBeNull();
  });

  it("shows the backlog as loading rather than claiming it is empty while its fetch is in flight", async () => {
    let resolveBacklog: (tasks: ApiTask[]) => void = () => {};
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/p1/tasks?sprint=backlog&view=board") {
        return new Promise((resolve) => {
          resolveBacklog = resolve;
        });
      }
      return Promise.reject(new Error(`unexpected GET ${url}`));
    });

    render(<PlanningView projectId="p1" board={makeBoard()} sprintId="s1" />);

    expect(screen.getByText("Backlog")).toBeTruthy();
    expect(screen.queryByText("No tasks in the backlog")).toBeNull();

    await act(async () => {
      resolveBacklog(backlogTasks.map((t) => ({ ...t })));
    });
    expect(await screen.findByText("Backlog (2)")).toBeTruthy();
  });

  it("offers a retry rather than pretending the backlog is empty when its fetch fails", async () => {
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/p1/tasks?sprint=backlog&view=board") {
        return Promise.reject(new Error("500"));
      }
      return Promise.reject(new Error(`unexpected GET ${url}`));
    });

    render(<PlanningView projectId="p1" board={makeBoard()} sprintId="s1" />);

    expect(await screen.findByText("Couldn't load the backlog.")).toBeTruthy();
    expect(screen.queryByText("No tasks in the backlog")).toBeNull();
  });

  it("retries the backlog fetch when asked", async () => {
    api.get.mockImplementationOnce((url: string) =>
      url === "/api/projects/p1/tasks?sprint=backlog&view=board"
        ? Promise.reject(new Error("500"))
        : Promise.reject(new Error(`unexpected GET ${url}`))
    );
    render(<PlanningView projectId="p1" board={makeBoard()} sprintId="s1" />);
    await screen.findByRole("button", { name: "Retry" });

    api.get.mockImplementation((url: string) =>
      url === "/api/projects/p1/tasks?sprint=backlog&view=board"
        ? Promise.resolve(backlogTasks.map((t) => ({ ...t })))
        : Promise.reject(new Error(`unexpected GET ${url}`))
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("Backlog (2)")).toBeTruthy();
  });
});

describe("PlanningView with archived tasks shown on the board", () => {
  it("keeps an archived task out of the sprint column and out of the counts it reports", async () => {
    const onTasksChange = vi.fn();
    api.get.mockImplementation(() => Promise.resolve(backlogTasks.map((t) => ({ ...t }))));
    const archived = { ...sprintTasks[0], _id: "t10", taskNumber: 10, title: "Old header", archivedAt: "2026-10-05T10:00:00.000Z" } as ApiTask;

    render(
      <PlanningView
        projectId="p1"
        board={makeBoard({ tasks: [...sprintTasks, archived], showArchived: true })}
        sprintId="s1"
        onTasksChange={onTasksChange}
      />
    );
    await screen.findByText("Backlog (2)");

    expect(screen.getByText("Ship the header")).toBeTruthy();
    expect(screen.queryByText("Old header")).toBeNull();
    expect(onTasksChange).toHaveBeenLastCalledWith([sprintTasks[0]]);
  });
});

describe("PlanningView estimate", () => {
  it("shows nothing about the estimate when the project designates no field", async () => {
    await renderPlanning();
    expect(screen.getByText("Sprint 12 (1)")).toBeTruthy();
    expect(screen.queryByText(/Story points/)).toBeNull();
  });

  it("shows the scope pane's estimate total beside its count, labelled with the designated field's own name, and leaves the backlog pane alone", async () => {
    const tasksWithEstimate = [{ ...sprintTasks[0], customFieldValues: { f1: 5 } }] as ApiTask[];
    await renderPlanning({ project: projectWithEstimate, tasks: tasksWithEstimate });
    expect(screen.getByText("Sprint 12 (1) · 5 Story points")).toBeTruthy();
    expect(screen.getByText("Backlog (2)")).toBeTruthy();
  });

  it("shows a designated field's zero total on the scope pane rather than hiding it", async () => {
    const tasksWithoutValue = [sprintTasks[0]] as ApiTask[];
    await renderPlanning({ project: projectWithEstimate, tasks: tasksWithoutValue });
    expect(screen.getByText("Sprint 12 (1) · 0 Story points")).toBeTruthy();
  });

  // Reachable through a migration, a bulk import, or a direct database edit — never through
  // the API, which clears estimateFieldId along with the field — but a task can still carry
  // a leftover value under the dangling id. That must not paint a blank-labelled total.
  it("shows nothing about the estimate when the designated field no longer exists on the project", async () => {
    const projectWithDanglingEstimate = {
      ...project,
      estimateFieldId: "gone",
      customFields: [],
    } as unknown as ApiProject;
    const tasksWithLeftoverValue = [
      { ...sprintTasks[0], customFieldValues: { gone: 5 } },
    ] as ApiTask[];
    await renderPlanning({ project: projectWithDanglingEstimate, tasks: tasksWithLeftoverValue });
    expect(screen.getByText("Sprint 12 (1)")).toBeTruthy();
    expect(screen.queryByText(/Sprint 12 \(1\) ·/)).toBeNull();
  });

  it("moves the scope pane's estimate total the instant a task is added or removed, before the server answers", async () => {
    const backlogWithEstimate = [{ ...backlogTasks[0], customFieldValues: { f1: 3 } }] as ApiTask[];
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/p1/tasks?sprint=backlog&view=board") {
        return Promise.resolve(backlogWithEstimate.map((t) => ({ ...t })));
      }
      return Promise.reject(new Error(`unexpected GET ${url}`));
    });
    let settle: (v: unknown) => void = () => {};
    api.put.mockImplementation(() => new Promise((r) => { settle = r; }));

    const tasksWithEstimate = [{ ...sprintTasks[0], customFieldValues: { f1: 5 } }] as ApiTask[];
    const board = makeBoard({ project: projectWithEstimate, tasks: tasksWithEstimate });
    render(<PlanningView projectId="p1" board={board} sprintId="s1" />);
    await screen.findByText("Sprint 12 (1) · 5 Story points");

    const addButton = await screen.findByRole("button", {
      name: "Add Fix the login redirect to the sprint",
    });
    fireEvent.click(addButton);

    expect(screen.getByText("Sprint 12 (2) · 8 Story points")).toBeTruthy();

    // "Fix the login redirect" now lives in PlanningView's own sprintOverlay state (it was
    // never part of the static board.tasks fixture), so removing it here is real local state
    // changing, not the mocked board.applySprintChange no-op the removal-only case would hit
    fireEvent.click(
      screen.getByRole("button", { name: "Remove Fix the login redirect from the sprint" })
    );

    expect(screen.getByText("Sprint 12 (1) · 5 Story points")).toBeTruthy();
    settle({});
  });
});
