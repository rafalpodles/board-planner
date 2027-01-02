// @vitest-environment happy-dom
//
// The read-only flag reaches Board and ListView through roughly a dozen independent
// ternaries in ProjectBoardView, one per write-carrying prop. Nothing stops a fifteenth
// prop, added later, from being wired straight through and forgotten. This test does not
// know the list in advance: it captures every prop ProjectBoardView actually passes and
// requires each one to be named on a small read-safe allowlist, or be undefined under
// readOnly. An unlisted write prop fails loudly instead of shipping quietly.
import { PRESET_ROLES } from "@/lib/permissions";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, cleanup, screen, act } from "@testing-library/react";
import { ProjectBoardView } from "./ProjectBoardView";
import { ProjectBoard } from "@/hooks/use-project-board";
import { ApiProject, ApiTask } from "@/types";

let boardProps: Record<string, unknown> | null = null;
let listProps: Record<string, unknown> | null = null;

vi.mock("./Board", () => ({
  Board: (props: Record<string, unknown>) => {
    boardProps = props;
    return null;
  },
}));
vi.mock("./ListView", () => ({
  ListView: (props: Record<string, unknown>) => {
    listProps = props;
    return null;
  },
}));
vi.mock("@/hooks/use-api", () => ({
  useApi: () => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }),
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { _id: "u1", username: "owner", collapseEmptyColumns: false }, isAdmin: false }),
}));
const search = vi.hoisted(() => ({ value: "" }));
vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "p1" }),
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(search.value),
}));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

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

function makeBoard(overrides: Partial<ProjectBoard> = {}): ProjectBoard {
  return {
    project,
    tasks,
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

// Everything ProjectBoardView hands down that is not a write. A prop must be named here
// on purpose; anything else has to come back undefined once readOnly is set.
const BOARD_READ_SAFE_PROPS = new Set([
  "tasks",
  "projectKey",
  "customFields",
  "projectCategories",
  "columns",
  "collapseEmptyColumns",
  "lanes",
  "laneGroupBy",
  "collapsedLanes",
  "onToggleLane",
  "doneWindow",
  "onToggleDoneWindow",
  "onTaskClick",
  "readOnly",
]);

const LIST_READ_SAFE_PROPS = new Set([
  "tasks",
  "projectKey",
  "projectId",
  "customFields",
  "sprints",
  "categories",
  "columns",
  "focusedIndex",
  "sortField",
  "sortDir",
  "onSortChange",
  "hiddenColumns",
  "assignableUsers",
  "onTaskClick",
  "groups",
  "collapsedGroups",
  "onToggleGroup",
  "showActivity",
]);

afterEach(() => {
  cleanup();
  boardProps = null;
  listProps = null;
});

describe("ProjectBoardView's read-only contract with Board", () => {
  it("withholds every prop not on the read-safe allowlist", () => {
    render(<ProjectBoardView board={makeBoard()} readOnly pinViewMode="board" />);
    expect(boardProps).toBeTruthy();
    for (const [key, value] of Object.entries(boardProps!)) {
      if (BOARD_READ_SAFE_PROPS.has(key)) continue;
      expect(value, `Board prop "${key}" must be withheld when readOnly`).toBeUndefined();
    }
  });

  it("still supplies those props when not read-only, so the gate is real", () => {
    render(<ProjectBoardView board={makeBoard()} pinViewMode="board" />);
    for (const key of Object.keys(boardProps!)) {
      if (BOARD_READ_SAFE_PROPS.has(key)) continue;
      expect(boardProps![key], `Board prop "${key}" should be supplied outside readOnly`).toBeDefined();
    }
  });
});

describe("ProjectBoardView's read-only contract with ListView", () => {
  it("withholds every prop not on the read-safe allowlist", () => {
    render(<ProjectBoardView board={makeBoard()} readOnly pinViewMode="list" />);
    expect(listProps).toBeTruthy();
    for (const [key, value] of Object.entries(listProps!)) {
      if (LIST_READ_SAFE_PROPS.has(key)) continue;
      expect(value, `ListView prop "${key}" must be withheld when readOnly`).toBeUndefined();
    }
  });

  it("still supplies those props when not read-only, so the gate is real", () => {
    render(<ProjectBoardView board={makeBoard()} pinViewMode="list" />);
    for (const key of Object.keys(listProps!)) {
      if (LIST_READ_SAFE_PROPS.has(key)) continue;
      expect(listProps![key], `ListView prop "${key}" should be supplied outside readOnly`).toBeDefined();
    }
  });
});

describe("ProjectBoardView for a role that may only read or comment (BP-1180)", () => {
  const as = (permissions: Iterable<string>) =>
    makeBoard({ project: { ...project, permissions: [...permissions] } as ApiProject });

  for (const role of ["viewer", "commenter"] as const) {
    it(`withholds every write prop from Board and ListView for a ${role}, with no readOnly passed`, () => {
      render(<ProjectBoardView board={as(PRESET_ROLES[role])} pinViewMode="board" />);
      for (const [key, value] of Object.entries(boardProps!)) {
        if (BOARD_READ_SAFE_PROPS.has(key)) continue;
        expect(value, `Board prop "${key}" must be withheld from a ${role}`).toBeUndefined();
      }
      cleanup();
      render(<ProjectBoardView board={as(PRESET_ROLES[role])} pinViewMode="list" />);
      for (const [key, value] of Object.entries(listProps!)) {
        if (LIST_READ_SAFE_PROPS.has(key)) continue;
        expect(value, `ListView prop "${key}" must be withheld from a ${role}`).toBeUndefined();
      }
    });
  }
});


describe("ProjectBoardView for a role that may act only on the tasks it created (BP-1184)", () => {
  const reporter = [...PRESET_ROLES.commenter, "task.create", "task.edit.own", "task.delete.own"];
  const columns = [
    { id: "inbox", label: "Inbox", color: "#3b82f6", role: "backlog", order: 0 },
    ...(project.columns ?? []),
  ];
  const own = { ...tasks[0], _id: "mine", status: "inbox", createdBy: "u1" } as unknown as ApiTask;
  const ownTakenOn = { ...tasks[0], _id: "mine-taken", createdBy: "u1" } as ApiTask;
  const others = { ...tasks[0], _id: "theirs", status: "inbox", createdBy: { _id: "u2", username: "ann", fullName: "Ann" } } as unknown as ApiTask;
  const board = () =>
    makeBoard({ project: { ...project, permissions: reporter, columns } as ApiProject, tasks: [own, ownTakenOn, others] });

  it("offers the card menu on its own cards only, and nothing that drags, selects or moves in place", () => {
    render(<ProjectBoardView board={board()} pinViewMode="board" />);

    const menuOnTask = boardProps!.menuOnTask as (task: ApiTask) => boolean;
    expect(menuOnTask(own)).toBe(true);
    expect(menuOnTask(others)).toBe(false);
    for (const [key, value] of Object.entries(boardProps!)) {
      if (BOARD_READ_SAFE_PROPS.has(key) || key === "onTaskContextMenu" || key === "menuOnTask") continue;
      expect(value, `Board prop "${key}" must be withheld from a reporter`).toBeUndefined();
    }
  });

  it("opens the menu on its own task, with what it may do there, and not on somebody else's", () => {
    render(<ProjectBoardView board={board()} pinViewMode="board" />);
    const open = boardProps!.onTaskContextMenu as (taskId: string, x: number, y: number) => void;

    act(() => open("theirs", 10, 10));
    expect(screen.queryByTestId("task-context-menu")).toBeNull();

    act(() => open("mine", 10, 10));
    expect(screen.getByTestId("task-context-menu")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Archive" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
  });

  it("lets the list view offer the menu on its own rows only", () => {
    render(<ProjectBoardView board={board()} pinViewMode="list" />);

    const menuOnTask = listProps!.menuOnTask as (task: ApiTask) => boolean;
    expect(menuOnTask(own)).toBe(true);
    expect(menuOnTask(others)).toBe(false);
  });

  it("offers no delete once its own task has left the backlog", () => {
    render(<ProjectBoardView board={board()} pinViewMode="board" />);

    act(() => (boardProps!.onTaskContextMenu as (taskId: string, x: number, y: number) => void)("mine-taken", 10, 10));
    expect(screen.getByRole("button", { name: "Archive" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });
});

describe("ProjectBoardView for a role that may act only on the tasks assigned to it (BP-1185)", () => {
  const contractor = [...PRESET_ROLES.commenter, "task.edit.assigned"];
  const theirs = { _id: "u2", username: "ann", fullName: "Ann" };
  const inMyHands = { ...tasks[0], _id: "mine", createdBy: theirs, assignee: { _id: "u1", username: "me", fullName: "Me" } } as unknown as ApiTask;
  const inTheirHands = { ...tasks[0], _id: "theirs", createdBy: theirs, assignee: theirs } as unknown as ApiTask;
  const board = () =>
    makeBoard({ project: { ...project, permissions: contractor } as ApiProject, tasks: [inMyHands, inTheirHands] });

  it("opens the card menu on a task in the person's hands only, with no delete", () => {
    render(<ProjectBoardView board={board()} pinViewMode="board" />);
    const open = boardProps!.onTaskContextMenu as (taskId: string, x: number, y: number) => void;

    act(() => open("theirs", 10, 10));
    expect(screen.queryByTestId("task-context-menu")).toBeNull();

    act(() => open("mine", 10, 10));
    expect(screen.getByTestId("task-context-menu")).toBeTruthy();
    expect(screen.getByText("Move to")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Archive" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("lets the list view offer the menu on those rows only", () => {
    render(<ProjectBoardView board={board()} pinViewMode="list" />);

    const menuOnTask = listProps!.menuOnTask as (task: ApiTask) => boolean;
    expect(menuOnTask(inMyHands)).toBe(true);
    expect(menuOnTask(inTheirHands)).toBe(false);
  });
});
