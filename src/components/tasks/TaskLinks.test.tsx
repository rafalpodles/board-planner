// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { subscribeBoardRefresh } from "@/lib/board-refresh";
import { TaskLinks } from "./TaskLinks";
import { ApiTask, ApiTaskLink } from "@/types";

const { api } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() },
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-open-task", () => ({ useOpenTask: () => vi.fn() }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

function linked(id: string, taskNumber: number, title = `Task ${taskNumber}`): ApiTaskLink {
  return { _id: id, taskNumber, title, status: "todo" };
}

function baseTask(overrides: Partial<ApiTask> = {}): ApiTask {
  return {
    _id: "self",
    project: "p1",
    taskKey: "TP-1",
    taskNumber: 1,
    title: "The task under test",
    description: "",
    priority: "medium",
    category: "bug",
    status: "todo",
    assignee: null,
    dueDate: null,
    checklist: [],
    linkedPRs: [],
    blockedBy: [],
    blocking: [],
    relations: [],
    relatedFrom: [],
    watchers: [],
    sprint: null,
    customFieldValues: {},
    recurrence: null,
    createdBy: { _id: "u1", username: "rafal", fullName: "Rafal" },
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-01T00:00:00Z",
    ...overrides,
  } as ApiTask;
}

beforeEach(() => {
  api.get.mockReset();
  api.del.mockReset();
  api.del.mockResolvedValue({});
  api.post.mockReset();
  api.post.mockResolvedValue({});
});

afterEach(cleanup);

// BP-657: an incoming "Relates to" row is stored on the OTHER task's document, and asking this
// task's own endpoint to drop it was a no-op the toast still called a success.
describe("removing an incoming Relates to link", () => {
  it("addresses the DELETE to the end that actually holds the relation", async () => {
    const other = linked("other", 3, "The other task");
    const task = baseTask({ relatedFrom: [{ task: other, type: "relates" }] });
    render(
      <TaskLinks projectId="p1" projectKey="TP" task={task} onChanged={() => {}} />
    );

    fireEvent.click(screen.getByRole("button", { name: /unlink tp-3/i }));

    expect(api.del).toHaveBeenCalledWith("/api/projects/p1/tasks/other/links", {
      taskId: "self",
      type: "relates",
    });
  });

  it("still addresses the DELETE to this task for an outgoing Relates to link", async () => {
    const other = linked("other", 3, "The other task");
    const task = baseTask({ relations: [{ task: other, type: "relates" }] });
    render(
      <TaskLinks projectId="p1" projectKey="TP" task={task} onChanged={() => {}} />
    );

    fireEvent.click(screen.getByRole("button", { name: /unlink tp-3/i }));

    expect(api.del).toHaveBeenCalledWith("/api/projects/p1/tasks/self/links", {
      taskId: "other",
      type: "relates",
    });
  });
});

// BP-657 checklist: a pair linked from both directions must render once, not twice with a
// colliding React key.
describe("a pair related from both directions", () => {
  it("renders one row under Relates to, not two", () => {
    const other = linked("other", 3, "The other task");
    const task = baseTask({
      relations: [{ task: other, type: "relates" }],
      relatedFrom: [{ task: other, type: "relates" }],
    });
    render(
      <TaskLinks projectId="p1" projectKey="TP" task={task} onChanged={() => {}} />
    );

    expect(screen.getAllByText("TP-3")).toHaveLength(1);
  });

  // Review finding: removing only the displayed (outgoing) copy left the incoming one in place,
  // and the row reappeared from that surviving direction after the refetch — reporting a removal
  // that only half happened, the same symptom this ticket was filed for in the first place.
  it("removes both directions, not just the one displayed", () => {
    const other = linked("other", 3, "The other task");
    const task = baseTask({
      relations: [{ task: other, type: "relates" }],
      relatedFrom: [{ task: other, type: "relates" }],
    });
    render(
      <TaskLinks projectId="p1" projectKey="TP" task={task} onChanged={() => {}} />
    );

    fireEvent.click(screen.getByRole("button", { name: /unlink tp-3/i }));

    expect(api.del).toHaveBeenCalledWith("/api/projects/p1/tasks/self/links", {
      taskId: "other",
      type: "relates",
    });
    expect(api.del).toHaveBeenCalledWith("/api/projects/p1/tasks/other/links", {
      taskId: "self",
      type: "relates",
    });
    expect(api.del).toHaveBeenCalledTimes(2);
  });
});

// BP-691: the picker used to offer a task that already relates to this one from the other end,
// and adding it there stored a second, mirrored relation.
describe("the add-dependency picker", () => {
  async function openPicker(task: ApiTask, tasks: unknown[]) {
    api.get.mockResolvedValue(tasks);
    render(
      <TaskLinks projectId="p1" projectKey="TP" task={task} onChanged={() => {}} />
    );
    fireEvent.click(screen.getByRole("button", { name: "+ Add Dependency" }));
    // The list loads from an effect keyed on the picker opening
    await screen.findByRole("textbox", { name: /search tasks to link/i });
  }

  it("does not offer a task this one already relates to from the other end", async () => {
    const relatedFromOther = linked("x", 3, "Related from X");
    const task = baseTask({ relatedFrom: [{ task: relatedFromOther, type: "relates" }] });
    await openPicker(task, [
      { _id: "x", taskNumber: 3, title: "Related from X", status: "todo" },
      { _id: "y", taskNumber: 4, title: "Not linked yet", status: "todo" },
    ]);

    // The title also renders in the "Relates to" row above the picker, in a plain span — only the
    // picker's own entries are actual buttons, so scoping by role is what tells the two apart.
    expect(screen.queryByRole("button", { name: /related from x/i })).toBeNull();
    expect(screen.getByRole("button", { name: /not linked yet/i })).toBeTruthy();
  });

  // Documented decision (BP-691): "duplicates" is not folded in — the two directions are
  // different claims, not the same relation stored twice.
  it("still offers a task that duplicates this one from the other end", async () => {
    const duplicatedByOther = linked("x", 3, "Duplicates this one");
    const task = baseTask({ relatedFrom: [{ task: duplicatedByOther, type: "duplicates" }] });
    await openPicker(task, [
      { _id: "x", taskNumber: 3, title: "Duplicates this one", status: "todo" },
    ]);

    expect(screen.getByRole("button", { name: /duplicates this one/i })).toBeTruthy();
  });
});

describe("an epic's progress on the task page", () => {
  const children = [linked("k1", 2, "First slice"), linked("k2", 3, "Second slice")];

  it("sits under the Children heading, with the children listed beneath it", () => {
    const task = baseTask({
      relations: children.map((child) => ({ task: child, type: "parent_of" as const })),
      progress: { total: 2, done: 1, byStatus: { done: 1, todo: 1 } },
    });
    render(<TaskLinks projectId="p1" projectKey="TP" task={task} onChanged={() => {}} />);

    expect(screen.getByText("Children")).toBeTruthy();
    expect(screen.getByText("1 of 2 done")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "Children done" }).getAttribute("aria-valuenow")).toBe("1");
    expect(screen.getByRole("button", { name: "TP-2" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "TP-3" })).toBeTruthy();
  });

  it("is not drawn for a task whose children are not counted, nor for a plain task", () => {
    const uncounted = baseTask({
      relations: children.map((child) => ({ task: child, type: "parent_of" as const })),
    });
    const { unmount } = render(<TaskLinks projectId="p1" projectKey="TP" task={uncounted} onChanged={() => {}} />);
    expect(screen.getByText("Children")).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
    unmount();

    render(<TaskLinks projectId="p1" projectKey="TP" task={baseTask()} onChanged={() => {}} />);
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("marks an archived child beside the bar that does not count it", () => {
    const archivedChild = { ...linked("k3", 4, "Dropped slice"), archivedAt: "2026-10-05T10:00:00.000Z" };
    const task = baseTask({
      relations: [...children, archivedChild].map((child) => ({ task: child, type: "parent_of" as const })),
      progress: { total: 2, done: 1, byStatus: { done: 1, todo: 1 } },
    });
    render(<TaskLinks projectId="p1" projectKey="TP" task={task} onChanged={() => {}} />);

    const badges = screen.getAllByTestId("link-archived");
    expect(badges).toHaveLength(1);
    expect(badges[0].textContent).toBe("Archived");
    expect(badges[0].closest("div")?.textContent).toContain("Dropped slice");
  });
});

const PALETTE = [
  { _id: "c1", name: "bug", color: "#100001" },
  { _id: "c2", name: "doc", color: "#100002" },
  { _id: "c3", name: "Spike", color: "#100003" },
  { _id: "c4", name: "user-story", color: "#100004" },
  { _id: "c5", name: "idea", color: "#100005" },
  { _id: "c6", name: "epic", color: "#100006" },
];

describe("the type of each linked task", () => {
  it("names the category on every kind of row, in the project's colour", () => {
    const withCategory = (id: string, n: number, category: string): ApiTaskLink => ({
      ...linked(id, n),
      category,
    });
    const task = baseTask({
      blockedBy: [withCategory("a", 2, "bug")],
      blocking: [withCategory("b", 3, "doc")],
      relations: [
        { task: withCategory("c", 4, "Spike"), type: "relates" },
        { task: withCategory("d", 5, "user-story"), type: "duplicates" },
        { task: withCategory("e", 6, "bug"), type: "parent_of" },
      ],
      relatedFrom: [
        { task: withCategory("f", 7, "idea"), type: "duplicates" },
        { task: withCategory("g", 8, "epic"), type: "parent_of" },
      ],
    });
    render(
      <TaskLinks
        projectId="p1"
        projectKey="TP"
        task={task}
        categories={PALETTE}
        onChanged={() => {}}
      />
    );

    const types = screen.getAllByTestId("link-type");
    expect(types.map((t) => t.textContent)).toEqual([
      "bug",
      "doc",
      "Spike",
      "user-story",
      "idea",
      "bug",
      "epic",
    ]);
    const dots = types.map((t) => (t.querySelector("[aria-hidden]") as HTMLElement).style.backgroundColor);
    expect(dots).toEqual(
      ["bug", "doc", "Spike", "user-story", "idea", "bug", "epic"].map(
        (name) => PALETTE.find((c) => c.name === name)!.color
      )
    );
  });

  it("shows no type on a row whose task carries none", () => {
    const task = baseTask({ blockedBy: [linked("a", 2)] });
    render(<TaskLinks projectId="p1" projectKey="TP" task={task} onChanged={() => {}} />);
    expect(screen.queryByTestId("link-type")).toBeNull();
  });
});

describe("a child's parent", () => {
  it("can be unlinked from the child, addressed to the parent that holds the link", () => {
    const parent = linked("parent", 7, "The epic");
    const task = baseTask({ relatedFrom: [{ task: parent, type: "parent_of" }] });
    render(<TaskLinks projectId="p1" projectKey="TP" task={task} onChanged={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: /unlink tp-7/i }));

    expect(api.del).toHaveBeenCalledWith("/api/projects/p1/tasks/parent/links", {
      taskId: "self",
      type: "parent_of",
    });
  });

  it("can be chosen from the child with Child of, written on the parent", async () => {
    api.get.mockResolvedValue([{ _id: "epic", taskNumber: 9, title: "Pick me as parent", status: "todo" }]);
    render(<TaskLinks projectId="p1" projectKey="TP" task={baseTask()} onChanged={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "+ Add Dependency" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Link type" }), { target: { value: "child_of" } });

    fireEvent.click(await screen.findByRole("button", { name: /pick me as parent/i }));

    expect(api.post).toHaveBeenCalledWith("/api/projects/p1/tasks/epic/links", {
      taskId: "self",
      type: "parent_of",
    });
  });

  it("is not offered again as a parent or a child, but still as a blocker", async () => {
    const parent = linked("parent", 7, "Current parent");
    api.get.mockResolvedValue([
      { _id: "parent", taskNumber: 7, title: "Current parent", status: "todo" },
      { _id: "other", taskNumber: 8, title: "Some other task", status: "todo" },
    ]);
    const task = baseTask({ relatedFrom: [{ task: parent, type: "parent_of" }] });
    render(<TaskLinks projectId="p1" projectKey="TP" task={task} onChanged={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "+ Add Dependency" }));

    fireEvent.change(screen.getByRole("combobox", { name: "Link type" }), { target: { value: "child_of" } });
    await screen.findByRole("button", { name: /some other task/i });
    expect(screen.queryByRole("button", { name: /current parent/i })).toBeNull();

    fireEvent.change(screen.getByRole("combobox", { name: "Link type" }), { target: { value: "parent_of" } });
    expect(screen.queryByRole("button", { name: /current parent/i })).toBeNull();

    fireEvent.change(screen.getByRole("combobox", { name: "Link type" }), { target: { value: "blocked_by" } });
    expect(screen.getByRole("button", { name: /current parent/i })).toBeTruthy();
  });
});

describe("the assignee of each linked task", () => {
  it("is named on a child row, and an unassigned child says so", () => {
    const assigned = { ...linked("a", 2, "Assigned child"), assignee: { _id: "u2", username: "ola", fullName: "Ola Nowak" } };
    const unassigned = { ...linked("b", 3, "Unassigned child"), assignee: null };
    const task = baseTask({
      relations: [
        { task: assigned, type: "parent_of" },
        { task: unassigned, type: "parent_of" },
      ],
    });
    render(<TaskLinks projectId="p1" projectKey="TP" task={task} onChanged={() => {}} />);

    const cells = screen.getAllByTestId("link-assignee");
    expect(cells.map((c) => c.getAttribute("title"))).toEqual(["Ola Nowak", "Unassigned"]);
    expect(cells[0].textContent).toContain("ON");
  });

  it("is named on every other kind of row too", () => {
    const ola = { _id: "u2", username: "ola", fullName: "Ola Nowak" };
    const at = (id: string, n: number) => ({ ...linked(id, n), assignee: ola });
    const task = baseTask({
      blockedBy: [at("b1", 2)],
      blocking: [at("b2", 3)],
      relations: [
        { task: at("r1", 4), type: "relates" },
        { task: at("r2", 5), type: "duplicates" },
      ],
      relatedFrom: [
        { task: at("f1", 6), type: "duplicates" },
        { task: at("f2", 7), type: "parent_of" },
      ],
    });
    render(<TaskLinks projectId="p1" projectKey="TP" task={task} onChanged={() => {}} />);

    const cells = screen.getAllByTestId("link-assignee");
    expect(cells).toHaveLength(6);
    expect(cells.every((c) => c.getAttribute("title") === "Ola Nowak")).toBe(true);
  });
});

describe("for a reader who may edit only the tasks they created (BP-1184)", () => {
  const mine = (other: { createdBy?: unknown }) =>
    !!other.createdBy && typeof other.createdBy === "object" && (other.createdBy as { _id: string })._id === "u1";

  it("offers as parent or child only tasks they may edit, and any task for a link kept on this one", async () => {
    api.get.mockResolvedValue([
      { _id: "own", taskNumber: 4, title: "One of mine", status: "planned", createdBy: { _id: "u1" } },
      { _id: "theirs", taskNumber: 5, title: "Somebody else's", status: "planned", createdBy: { _id: "u2" } },
    ]);
    render(<TaskLinks projectId="p1" projectKey="TP" task={baseTask()} onChanged={() => {}} mayEditTask={mine} />);
    fireEvent.click(screen.getByRole("button", { name: "+ Add Dependency" }));

    for (const type of ["child_of", "parent_of"]) {
      fireEvent.change(screen.getByRole("combobox", { name: "Link type" }), { target: { value: type } });
      await screen.findByRole("button", { name: /one of mine/i });
      expect(screen.queryByRole("button", { name: /somebody else's/i }), type).toBeNull();
    }

    fireEvent.change(screen.getByRole("combobox", { name: "Link type" }), { target: { value: "relates" } });
    expect(screen.getByRole("button", { name: /somebody else's/i })).toBeTruthy();
  });

  it("offers no unlink on a link stored on somebody else's task, and still on one stored here", () => {
    const task = baseTask({
      relatedFrom: [
        { task: linked("parent", 7, "Their epic"), type: "parent_of" },
        { task: linked("rel", 8, "Relates from theirs"), type: "relates" },
      ],
      relations: [{ task: linked("child", 9, "A child here"), type: "parent_of" }],
    });
    render(<TaskLinks projectId="p1" projectKey="TP" task={task} onChanged={() => {}} mayEditTask={mine} />);

    expect(screen.queryByRole("button", { name: /unlink tp-7/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /unlink tp-8/i })).toBeNull();
    expect(screen.getByRole("button", { name: /unlink tp-9/i })).toBeTruthy();
  });
});

describe("editing a linked task from its row (BP-1187)", () => {
  const columns = [
    { id: "todo", label: "To Do", color: "#888" },
    { id: "in_progress", label: "In Progress", color: "#00f" },
  ];
  const categories = [
    { _id: "c1", name: "bug", color: "#f00" },
    { _id: "c2", name: "user-story", color: "#0f0" },
  ];
  const users = [
    { _id: "u1", username: "rafal", fullName: "Rafal Podles" },
    { _id: "u2", username: "ola", fullName: "Ola Nowak" },
  ];
  const child = { ...linked("child", 4), category: "bug" };
  const withChild = () => baseTask({ relations: [{ task: child, type: "parent_of" }] });

  beforeEach(() => {
    api.put.mockReset();
    api.put.mockResolvedValue({});
    api.patch.mockReset();
    api.patch.mockResolvedValue({});
  });

  function renderRow(props: Partial<Parameters<typeof TaskLinks>[0]> = {}) {
    const onChanged = vi.fn();
    render(
      <TaskLinks
        projectId="p1"
        projectKey="TP"
        task={withChild()}
        columns={columns}
        categories={categories}
        users={users}
        onChanged={onChanged}
        {...props}
      />
    );
    return onChanged;
  }

  it("assigns an unassigned linked task", async () => {
    const onChanged = renderRow();

    fireEvent.click(screen.getByRole("combobox", { name: "Assignee of TP-4: Unassigned" }));
    fireEvent.click(await screen.findByRole("option", { name: /Ola Nowak/ }));

    expect(api.put).toHaveBeenCalledWith("/api/projects/p1/tasks/child", { assignee: "ola" });
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it("moves a linked task to another column", async () => {
    renderRow();

    fireEvent.click(screen.getByRole("combobox", { name: "Status of TP-4: To Do" }));
    fireEvent.click(await screen.findByRole("option", { name: /In Progress/ }));

    expect(api.patch).toHaveBeenCalledWith("/api/projects/p1/tasks/child/status", { status: "in_progress" });
  });

  it("changes a linked task's type", async () => {
    renderRow();

    fireEvent.click(screen.getByRole("combobox", { name: "Type of TP-4: bug" }));
    fireEvent.click(await screen.findByRole("option", { name: /user-story/ }));

    expect(api.put).toHaveBeenCalledWith("/api/projects/p1/tasks/child", { category: "user-story" });
  });

  it("asks before taking a linked task off a worker, and forces only on confirm", async () => {
    api.patch.mockRejectedValueOnce(
      Object.assign(new Error("held"), {
        status: 409,
        body: { runConflict: { workerId: "w1", workerName: "mac", phase: "implementing" } },
      })
    );
    renderRow();

    fireEvent.click(screen.getByRole("combobox", { name: "Status of TP-4: To Do" }));
    fireEvent.click(await screen.findByRole("option", { name: /In Progress/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Move Anyway" }));

    await vi.waitFor(() =>
      expect(api.patch).toHaveBeenLastCalledWith("/api/projects/p1/tasks/child/status", {
        status: "in_progress",
        force: true,
      })
    );
  });

  it("shows the assignee as an avatar alone, the name only on hover", () => {
    const assigned = { ...child, assignee: { _id: "u1", username: "rafal", fullName: "Rafal Podles" } };
    render(
      <TaskLinks
        projectId="p1"
        projectKey="TP"
        task={baseTask({ relations: [{ task: assigned, type: "parent_of" }] })}
        columns={columns}
        users={users}
        onChanged={() => {}}
      />
    );

    const cell = screen.getByTestId("link-assignee");
    expect(cell.getAttribute("title")).toBe("Rafal Podles");
    expect(cell.textContent).toBe("RP");
  });

  it("offers no controls on a linked task the reader may not edit or move", () => {
    renderRow({ mayEditTask: () => false, mayMoveTask: () => false });

    expect(screen.queryByRole("combobox", { name: /Assignee of TP-4/ })).toBeNull();
    expect(screen.queryByRole("combobox", { name: /Status of TP-4/ })).toBeNull();
    expect(screen.queryByRole("combobox", { name: /Type of TP-4/ })).toBeNull();
    expect(screen.getByTestId("link-assignee").getAttribute("title")).toBe("Unassigned");
  });

  it("offers the status but not the assignee or type to a reader who may only move it", () => {
    renderRow({ mayEditTask: () => false, mayMoveTask: () => true });

    expect(screen.getByRole("combobox", { name: /Status of TP-4/ })).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: /Assignee of TP-4/ })).toBeNull();
    expect(screen.queryByRole("combobox", { name: /Type of TP-4/ })).toBeNull();
  });

  it("offers no controls on an archived linked task", () => {
    renderRow({
      task: baseTask({ relations: [{ task: { ...child, archivedAt: "2026-12-01T00:00:00Z" }, type: "parent_of" }] }),
    });

    expect(screen.getByTestId("link-archived")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: /Status of TP-4/ })).toBeNull();
    expect(screen.queryByRole("combobox", { name: /Assignee of TP-4/ })).toBeNull();
    expect(screen.queryByRole("combobox", { name: /Type of TP-4/ })).toBeNull();
  });

  it("offers no controls on an archived blocker, and marks it archived", () => {
    renderRow({
      task: baseTask({ blockedBy: [{ ...child, archivedAt: "2026-12-01T00:00:00Z" }] }),
    });

    expect(screen.getByTestId("link-archived")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: /Status of TP-4/ })).toBeNull();
    expect(screen.queryByRole("combobox", { name: /Assignee of TP-4/ })).toBeNull();
  });

  it("shows a read-only assignee as an avatar alone too", () => {
    const assigned = { ...child, assignee: { _id: "u1", username: "rafal", fullName: "Rafal Podles" } };
    render(
      <TaskLinks
        projectId="p1"
        projectKey="TP"
        task={baseTask({ relations: [{ task: assigned, type: "parent_of" }] })}
        mayEditTask={() => false}
        onChanged={() => {}}
      />
    );

    const cell = screen.getByTestId("link-assignee");
    expect(cell.getAttribute("title")).toBe("Rafal Podles");
    expect(cell.querySelector(":scope > span:not(.sr-only)")?.textContent).toBe("RP");
    expect([...cell.children].filter((c) => !c.classList.contains("sr-only"))).toHaveLength(1);
  });

  it("sends one write when a second pick lands before the first has answered", async () => {
    api.put.mockReturnValueOnce(new Promise(() => {}));
    renderRow();
    const trigger = screen.getByRole("combobox", { name: "Assignee of TP-4: Unassigned" });

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("option", { name: /Ola Nowak/ }));
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("option", { name: /Rafal Podles/ }));

    expect(api.put).toHaveBeenCalledTimes(1);
  });

  it("keeps keyboard focus on the picker while its write is in flight", async () => {
    api.patch.mockReturnValueOnce(new Promise(() => {}));
    renderRow();
    const trigger = screen.getByRole("combobox", { name: "Status of TP-4: To Do" });

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("option", { name: /In Progress/ }));

    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    expect((trigger as HTMLButtonElement).disabled).toBe(false);
  });

  it("says what a linked task is missing for its column, and moves it past that with a reason", async () => {
    api.patch.mockRejectedValueOnce(Object.assign(new Error("TP-4 cannot move: no pull request is linked to it"), {
      status: 409,
      body: { ruleConflict: { column: { id: "in_progress", label: "In Progress" }, missing: [{ rule: "merged", reason: "no_pull_request", text: "no pull request is linked to it" }] } },
    }));
    const onChanged = renderRow({ mayOverride: true });
    const refreshed = vi.fn();
    const unsubscribe = subscribeBoardRefresh("p1", refreshed);

    fireEvent.click(screen.getByRole("combobox", { name: "Status of TP-4: To Do" }));
    fireEvent.click(await screen.findByRole("option", { name: /In Progress/ }));
    const dialog = await screen.findByRole("dialog", { name: "TP-4 Not Moved: 1 Thing Missing" });
    expect(dialog.textContent).toContain("No pull request");
    expect(onChanged).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Shipped by hand" } });
    fireEvent.click(screen.getByRole("button", { name: "Move Anyway" }));

    await vi.waitFor(() =>
      expect(api.patch).toHaveBeenLastCalledWith("/api/projects/p1/tasks/child/status", { status: "in_progress", overrideReason: "Shipped by hand" })
    );
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(refreshed).toHaveBeenCalledOnce());
    unsubscribe();
  });

  it("does not force a held linked task when the dialog is cancelled", async () => {
    api.patch.mockRejectedValueOnce(
      Object.assign(new Error("held"), {
        status: 409,
        body: { runConflict: { workerId: "w1", workerName: "mac", phase: "implementing" } },
      })
    );
    renderRow();

    fireEvent.click(screen.getByRole("combobox", { name: "Status of TP-4: To Do" }));
    fireEvent.click(await screen.findByRole("option", { name: /In Progress/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Move Anyway" })).toBeNull());
    expect(api.patch).toHaveBeenCalledTimes(1);
  });
});
