// @vitest-environment happy-dom
import { PRESET_ROLES } from "@/lib/permissions";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, act, within, fireEvent } from "@testing-library/react";
import { TaskDetail } from "./TaskDetail";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { APP_NAME } from "@/lib/brand";
import { emitBoardRefresh } from "@/lib/board-refresh";

const { api, auth, toast } = vi.hoisted(() => ({
  toast: vi.fn(),
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() },
  auth: { user: { _id: "u1", username: "owner", fullName: "Owner Name" }, isAdmin: false },
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => auth }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  // useOpenTask asks where the reader is before it decides how to leave (BP-540)
  usePathname: () => "/projects/TP",
}));
vi.mock("@/lib/board-refresh", () => ({
  subscribeBoardRefresh: () => () => {},
  emitBoardRefresh: vi.fn(),
}));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/components/tasks/detail/MobileCommentBar", () => ({
  MobileCommentBar: ({ onPosted }: { onPosted: () => void }) => <button onClick={onPosted}>stub: post from the phone bar</button>,
}));

// The self-fetching panels are stubbed; this spec is about the assembly
vi.mock("./TaskActivityPanel", () => ({
  TaskActivityPanel: ({ commentRefreshKey, historyRefreshKey, canComment, canMakeRules, questions }: { commentRefreshKey?: number; historyRefreshKey?: number; canComment?: boolean; canMakeRules?: boolean; questions?: { id: string }[] }) => (
    <div data-testid="activity-panel" data-comment-key={commentRefreshKey} data-history-key={historyRefreshKey} data-can-comment={String(canComment)} data-can-make-rules={String(canMakeRules)} data-questions={questions?.map((q) => q.id).join()} />
  ),
}));
vi.mock("./TaskLinks", () => ({
  TaskLinks: ({ mayEditTask, mayOverride }: { mayEditTask?: (other: { createdBy?: unknown; status: string }) => boolean; mayOverride?: boolean }) => (
    <div
      data-testid="task-links"
      data-may-override={String(mayOverride)}
      data-edits-mine={String(mayEditTask?.({ createdBy: { _id: "u1" }, status: "todo" }))}
      data-edits-theirs={String(mayEditTask?.({ createdBy: { _id: "u2" }, status: "todo" }))}
    />
  ),
}));
vi.mock("./GitlabActivity", () => ({ GitlabActivity: () => <div data-testid="gitlab" /> }));
// The form is stubbed, but it keeps the one part the dialog around it depends on: the write it
// reports upwards, which is what tells that dialog to stay put (BP-565).
vi.mock("./TaskForm", () => ({
  TaskForm: ({ onBusyChange, onSaved, mayOverride }: { onBusyChange?: (busy: boolean) => void; onSaved?: () => void; mayOverride?: boolean }) => (
    <div data-testid="task-form" data-may-override={String(mayOverride)}>
      <button onClick={() => onSaved?.()}>stub: saved</button>
      <button onClick={() => onBusyChange?.(true)}>stub: start the write</button>
      <button onClick={() => onBusyChange?.(false)}>stub: finish the write</button>
    </div>
  ),
}));
vi.mock("@/components/ui/MarkdownEditor", () => ({
  MarkdownEditor: ({ value }: { value: string }) => <div data-testid="md">{value}</div>,
}));

const task = {
  _id: "t1",
  taskNumber: 6,
  title: "Recurring one",
  description: "Some description",
  status: "todo",
  priority: "high",
  difficulty: "L",
  category: "idea",
  component: "",
  assignee: null,
  dueDate: null,
  checklist: [
    { _id: "c1", text: "First criterion", done: true },
    { _id: "c2", text: "Second criterion", done: false },
  ],
  labels: [],
  watchers: [],
  linkedPRs: [],
  relations: [],
  blockedBy: [],
  customFieldValues: { f1: "XL" },
  recurrence: null,
  sprint: null,
  createdBy: { _id: "u2", username: "claude", fullName: "Claude Code" },
  createdAt: "2026-08-01T00:00:00Z",
  updatedAt: "2026-08-01T00:00:00Z",
};

const project = {
  _id: "p1",
  key: "TP",
  name: "Test Project",
  canAdmin: true,
  permissions: [...PRESET_ROLES.owner],
  components: [],
  categories: [{ name: "idea" }],
  columns: [],
  labels: [],
  customFields: [],
};

beforeEach(() => {
  api.get.mockReset();
  api.put.mockReset();
  api.del.mockReset();
  api.put.mockResolvedValue({});
  api.get.mockImplementation((url: string) => {
    if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
    if (url.startsWith("/api/agent")) return Promise.resolve([]);
    if (url.includes("/tasks/")) return Promise.resolve(task);
    if (url.includes("/sprints")) return Promise.resolve([]);
    return Promise.resolve(project);
  });
});

afterEach(cleanup);

function renderDetail(over: Partial<React.ComponentProps<typeof TaskDetail>> = {}) {
  return render(<TaskDetail projectId="TP" taskId="6" onClose={() => {}} {...over} />);
}

async function loaded() {
  await waitFor(() => expect(screen.getByTestId("activity-panel")).toBeTruthy());
}

describe("TaskDetail", () => {
  it("renders every panel, not a subset", async () => {
    renderDetail();
    await loaded();
    expect(screen.getByTestId("task-links")).toBeTruthy();
    expect(screen.getByTestId("gitlab")).toBeTruthy();
    expect(screen.getByText("Linked Work")).toBeTruthy();
    expect(screen.getByText("Acceptance Criteria")).toBeTruthy();
    expect(screen.getByText("Description")).toBeTruthy();
  });

  it("says beside a proof what a ticked criterion is worth, and how the last run ended", async () => {
    const claim = "Nothing checks these ticks.";
    renderDetail();
    await loaded();
    expect(screen.queryByText(claim)).toBeNull();
    expect(screen.queryByTestId("last-run")).toBeNull();
    cleanup();

    const lastRunWithoutPullRequest = { outcome: "refused", refusedBy: "review", mergeRefused: false, fromWorker: true, machine: "build-mini", owner: "ann", at: new Date().toISOString() };
    const proven = { ...task, proof: { pullRequests: [], expectsReports: true, lastRunWithoutPullRequest } };
    const answer = api.get.getMockImplementation()!;
    api.get.mockImplementation((url: string) => (url.includes("/tasks/") ? Promise.resolve(proven) : answer(url)));
    renderDetail();
    await loaded();
    expect(screen.getByText(claim)).toBeTruthy();
    expect(screen.getByTestId("last-run").textContent).toContain("build-mini (ann)");
  });

  it("shows an approval that was saved though the task could not be read again, and leaves those of its other pull requests", async () => {
    const link = (number: number) => ({ _id: `l${number}`, provider: "github", number, title: "A change", url: `https://github.com/acme/app/pull/${number}`, state: "open", headSha: `${number}`.padEnd(40, "a"), baseBranch: "main" });
    const given = (number: number, fullName: string) => ({ url: link(number).url, commit: link(number).headSha, baseBranch: "main", outOfDate: false, by: { _id: "u9", username: "x", fullName }, at: "2027-01-02T12:15:00.000Z" });
    const read = api.get.getMockImplementation()!;
    let broken = false;
    api.get.mockImplementation((url: string) => {
      if (!url.includes("/tasks/")) return read(url);
      return broken ? Promise.reject(new Error("offline")) : Promise.resolve({ ...task, linkedPRs: [link(10), link(11)], approvals: [{ ...given(10, "Old Hand"), outOfDate: true }, given(11, "Ada Other")] });
    });
    api.post.mockResolvedValue({ approvals: [given(10, "Maya Lin")] });
    renderDetail();
    await loaded();
    broken = true;
    await act(async () => screen.getByRole("button", { name: /^Approve #10 / }).click());
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Failed to load task", "error"));
    const lines = screen.getAllByTestId("pr-approval").map((line) => line.textContent);
    expect(lines[0]).toContain("Approved by Maya Lin");
    expect(lines[1]).toContain("Approved by Ada Other");
  });

  it("shows both approvals of two pull requests approved before either was answered", async () => {
    const link = (number: number) => ({ _id: `l${number}`, provider: "github", number, title: "A change", url: `https://github.com/acme/app/pull/${number}`, state: "open", headSha: `${number}`.padEnd(40, "a"), baseBranch: "main" });
    const read = api.get.getMockImplementation()!;
    let broken = false;
    api.get.mockImplementation((url: string) => {
      if (!url.includes("/tasks/")) return read(url);
      return broken ? Promise.reject(new Error("offline")) : Promise.resolve({ ...task, linkedPRs: [link(10), link(11)], approvals: [] });
    });
    const answers = new Map<string, () => void>();
    api.post.mockImplementation((_route: string, { url, commit }: { url: string; commit: string }) =>
      new Promise((resolve) => answers.set(url, () => resolve({ approvals: [{ url, commit, baseBranch: "main", outOfDate: false, by: { _id: "u9", username: "x", fullName: "Maya Lin" }, at: "2027-01-02T12:15:00.000Z" }] })))
    );
    renderDetail();
    await loaded();
    broken = true;
    await act(async () => screen.getByRole("button", { name: /^Approve #10 / }).click());
    await act(async () => screen.getByRole("button", { name: /^Approve #11 / }).click());
    await act(async () => answers.get(link(10).url)!());
    await act(async () => answers.get(link(11).url)!());
    await waitFor(() => expect(screen.getAllByTestId("pr-approval").map((line) => /Approved by Maya Lin/.test(line.textContent!))).toEqual([true, true]));
  });

  it.each([
    ["in review", "in_review", "feature", true],
    ["done", "done", "feature", false],
    ["of a category the rule does not name", "in_review", "docs", false],
  ])("offers a merged pull request for approval only while the done column asks for it: a task %s", async (_what, status, category, offered) => {
    const merged = { _id: "l1", provider: "github", number: 10, title: "A change", url: "https://github.com/acme/app/pull/10", state: "merged", headSha: "a".repeat(40), baseBranch: "main" };
    const read = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (url: string) => {
      if (url.includes("/tasks/")) return { ...task, status, category, linkedPRs: [merged], approvals: [] };
      const answer = await read(url);
      return answer?.key ? { ...answer, columnRules: [{ column: "done", rule: "approved", categories: ["feature"] }] } : answer;
    });
    renderDetail();
    await loaded();
    expect(screen.queryAllByRole("button", { name: "Approve #10 into main" })).toHaveLength(offered ? 1 : 0);
    expect(screen.queryAllByTestId("pr-approval")).toHaveLength(offered ? 1 : 0);
  });

  it("asks for no other merged pull request once the one the done column needs is approved", async () => {
    const merged = (number: number) => ({ _id: `l${number}`, provider: "github", number, title: "A change", url: `https://github.com/acme/app/pull/${number}`, state: "merged", headSha: "a".repeat(40), baseBranch: "main" });
    const given = { url: merged(10).url, commit: "a".repeat(40), baseBranch: "main", outOfDate: false, by: null, at: "2027-01-02T12:15:00.000Z" };
    const read = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (url: string) => {
      if (url.includes("/tasks/")) return { ...task, status: "in_review", category: "feature", linkedPRs: [merged(10), merged(11)], approvals: [given] };
      const answer = await read(url);
      return answer?.key ? { ...answer, repositoryUrl: "https://github.com/acme/app", columnRules: [{ column: "done", rule: "approved", categories: ["feature"] }] } : answer;
    });
    renderDetail();
    await loaded();
    expect(screen.getAllByTestId("pr-approval")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /^Approve #11/ })).toBeNull();
  });

  // typeof null === "object", so a deleted creator used to take the populated branch and throw
  it("renders a task whose creator was deleted", async () => {
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
    if (url.startsWith("/api/agent")) return Promise.resolve([]);
      if (url.includes("/tasks/")) return Promise.resolve({ ...task, createdBy: null });
      if (url.includes("/sprints")) return Promise.resolve([]);
      return Promise.resolve(project);
    });

    renderDetail();
    await loaded();

    expect(screen.getByLabelText("Task title")).toBeTruthy();
    // Said, not left out: a task with no reporter reads as if nobody made it
    expect(screen.getAllByText(/Deleted user/).length).toBeGreaterThan(0);
  });

  it("puts the title in an editable field rather than a heading", async () => {
    renderDetail();
    await loaded();
    const title = screen.getByLabelText("Task title") as HTMLTextAreaElement;
    expect(title.value).toBe("Recurring one");
  });

  it("offers the status as a picker carrying the column label", async () => {
    renderDetail();
    await loaded();
    // "todo" is the seeded column's id; the pill shows its label
    const pill = screen.getByRole("combobox", { name: "Status" });
    expect(pill.textContent).toMatch(/To Do/i);
    await act(async () => pill.click());
    expect(screen.getByRole("listbox", { name: "Status" })).toBeTruthy();
  });

  it("tells the history panel a status change wrote to it", async () => {
    api.patch.mockResolvedValue({});
    renderDetail();
    await loaded();
    const key = () => Number(screen.getByTestId("activity-panel").dataset.historyKey);
    const before = key();

    await act(async () => screen.getByRole("combobox", { name: "Status" }).click());
    await act(async () => screen.getByRole("option", { name: /In Progress/i }).click());

    expect(key()).toBeGreaterThan(before);
  });

  it("tells the board behind it to refresh after a status change, so its epic's progress follows", async () => {
    api.patch.mockResolvedValue({});
    renderDetail();
    await loaded();
    vi.mocked(emitBoardRefresh).mockClear();

    await act(async () => screen.getByRole("combobox", { name: "Status" }).click());
    await act(async () => screen.getByRole("option", { name: /In Progress/i }).click());

    expect(emitBoardRefresh).toHaveBeenCalledWith("TP");
  });

  it("does not let a read that was in flight when somebody started watching take the watch back (BP-994)", async () => {
    api.patch.mockResolvedValue({});
    renderDetail();
    await loaded();
    const base = api.get.getMockImplementation()!;
    let server = { ...task } as typeof task;
    let release: (t: typeof task) => void = () => {};
    const stale = new Promise<typeof task>((resolve) => (release = resolve));
    let taskReads = 0;
    api.get.mockImplementation((url: string) => {
      if (url !== "/api/projects/TP/tasks/6") return base(url);
      taskReads += 1;
      return taskReads === 1 ? stale : Promise.resolve(server);
    });
    api.post.mockImplementation(async () => {
      server = { ...server, watchers: ["u1"] } as typeof task;
      return { watching: true };
    });

    await act(async () => screen.getByRole("combobox", { name: "Status" }).click());
    await act(async () => screen.getByRole("option", { name: /In Progress/i }).click());
    await act(async () => screen.getAllByRole("button", { name: /^Watch$/ })[0].click());
    expect(screen.getAllByRole("button", { name: /Watching/ }).length).toBeGreaterThan(0);

    await act(async () => release({ ...task } as typeof task));

    expect(screen.getAllByRole("button", { name: /Watching/ }).length).toBeGreaterThan(0);
    expect(screen.queryAllByRole("button", { name: /^Watch$/ })).toHaveLength(0);
    expect(taskReads).toBe(2);
  });

  it("does not let a read that was in flight when a criterion autosaved put the old criterion back (BP-1086)", async () => {
    api.patch.mockResolvedValue({});
    renderDetail();
    await loaded();
    const base = api.get.getMockImplementation()!;
    let server = { ...task } as typeof task;
    let release: (t: typeof task) => void = () => {};
    const stale = new Promise<typeof task>((resolve) => (release = resolve));
    let taskReads = 0;
    api.get.mockImplementation((url: string) => {
      if (url !== "/api/projects/TP/tasks/6") return base(url);
      taskReads += 1;
      return taskReads === 1 ? stale : Promise.resolve(server);
    });
    api.put.mockImplementation(async (_url: string, body: Partial<typeof task>) => {
      server = { ...server, ...body } as typeof task;
      return server;
    });

    await act(async () => screen.getByRole("combobox", { name: "Status" }).click());
    await act(async () => screen.getByRole("option", { name: /In Progress/i }).click());
    const second = () => screen.getByRole<HTMLInputElement>("checkbox", { name: "Second criterion" });
    await act(async () => second().click());
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1), { timeout: 2_000 });
    await act(async () => {});
    expect(second().checked).toBe(true);

    await act(async () => release({ ...task } as typeof task));

    expect(second().checked).toBe(true);
    expect(taskReads).toBe(2);
  });

  it("moves status changes through the endpoint that runs the transition", async () => {
    api.patch.mockResolvedValue({});
    renderDetail();
    await loaded();

    await act(async () => screen.getByRole("combobox", { name: "Status" }).click());
    await act(async () => screen.getByRole("option", { name: /In Progress/i }).click());

    expect(api.patch).toHaveBeenCalledWith("/api/projects/TP/tasks/t1/status", {
      status: "in_progress",
    });
  });

  /**
   * BP-588 review found this one still live three lines above the delete it fixed: the forced
   * *status* change closed its dialog on the click too, and was never given `loading` at all.
   */
  it("keeps the forced-move confirmation up, and busy, while it runs", async () => {
    let release!: () => void;
    api.patch
      .mockRejectedValueOnce({
        status: 409,
        body: { runConflict: { workerName: "mac", phase: "agent" } },
      })
      .mockReturnValueOnce(
        new Promise((resolve) => {
          release = () => resolve({});
        })
      );
    renderDetail();
    await loaded();

    await act(async () => screen.getByRole("combobox", { name: "Status" }).click());
    await act(async () => screen.getByRole("option", { name: /In Progress/i }).click());
    expect(screen.getByText("This Task Is Being Executed")).toBeTruthy();

    await act(async () => {
      screen.getByRole("button", { name: "Move Anyway" }).click();
    });

    expect(screen.queryByText("This Task Is Being Executed")).not.toBeNull();
    // And it says what it is doing: this dialog moves a task, it does not delete one
    const confirm = screen.getByRole("button", { name: "Moving…" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      release();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByText("This Task Is Being Executed")).toBeNull());
  });

  it("counts the acceptance criteria that are done", async () => {
    renderDetail();
    await loaded();
    expect(screen.getByText("1/2")).toBeTruthy();
    expect(screen.getByRole("progressbar")).toBeTruthy();
  });

  it("shows the property rail and the mobile way into it", async () => {
    renderDetail();
    await loaded();
    expect(screen.getAllByText("Details").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Assignee").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "All Details" })).toBeTruthy();
  });

  it("opens the details sheet from the mobile summary", async () => {
    renderDetail();
    await loaded();
    await act(async () => screen.getByRole("button", { name: "All Details" }).click());
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  describe("a role that reads the board (BP-1180)", () => {
    function serveAs(permissions: readonly string[], board: object = {}) {
      api.get.mockImplementation((url: string) => {
        if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
        if (url.startsWith("/api/agent")) return Promise.resolve([]);
        if (url.includes("/tasks/")) return Promise.resolve(task);
        if (url.includes("/sprints")) return Promise.resolve([]);
        return Promise.resolve({ ...project, ...board, canAdmin: false, permissions: [...permissions] });
      });
    }

    it("shows a viewer the task and no control that changes it", async () => {
      serveAs([...PRESET_ROLES.viewer]);
      renderDetail();
      await loaded();

      expect(screen.getByTestId("status-read-only")).toBeTruthy();
      expect(screen.queryByRole("combobox", { name: "Status" })).toBeNull();
      expect((screen.getByRole("textbox", { name: "Task title" }) as HTMLTextAreaElement).readOnly).toBe(true);
      expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
      expect(screen.queryByRole("textbox", { name: "Add criterion" })).toBeNull();
      expect(screen.queryByRole("button", { name: /^Watch/ })).toBeNull();
      expect(screen.queryByRole("button", { name: "Duplicate" })).toBeNull();
      expect(screen.queryAllByRole("button", { name: "Archive Task" })).toHaveLength(0);
      expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
      expect(screen.queryByText("stub: post from the phone bar")).toBeNull();
      expect(screen.getByTestId("activity-panel").dataset.canComment).toBe("false");
      const fieldsets = [...document.querySelectorAll("fieldset")];
      expect(fieldsets.length).toBeGreaterThan(0);
      expect(fieldsets.every((f) => f.disabled)).toBe(true);
      expect(screen.getByRole("combobox", { name: "Assignee" }).closest("fieldset")?.disabled).toBe(true);
      expect(screen.queryByText("All changes saved")).toBeNull();
      expect(screen.queryByText("Linked Work")).toBeNull();
    });

    it.each([
      ["somebody who may manage the agents of a board that workers run", ["project.read", "agent.manage"], { enabled: true }, "true"],
      ["somebody who may not", ["project.read", "task.comment"], { enabled: true }, "false"],
      ["a board that no worker runs", ["project.read", "agent.manage"], { enabled: false }, "false"],
      ["a board whose workers the instance turned off", ["project.read", "agent.manage"], { enabled: true, lockedByInstance: true }, "false"],
    ])("decides on making a comment a rule for %s", async (_who, permissions, worker, offered) => {
      serveAs(permissions, { worker });
      renderDetail();
      await loaded();
      expect(screen.getByTestId("activity-panel").dataset.canMakeRules).toBe(offered);
    });

    it("lets a commenter comment and watch, and still not edit or move the task", async () => {
      serveAs([...PRESET_ROLES.commenter]);
      renderDetail();
      await loaded();

      expect(screen.getByTestId("activity-panel").dataset.canComment).toBe("true");
      expect(screen.getByText("stub: post from the phone bar")).toBeTruthy();
      expect(screen.getByRole("button", { name: /^Watch/ })).toBeTruthy();
      expect(screen.getByTestId("status-read-only")).toBeTruthy();
      expect((screen.getByRole("textbox", { name: "Task title" }) as HTMLTextAreaElement).readOnly).toBe(true);
      expect(screen.queryByRole("button", { name: "Duplicate" })).toBeNull();
    });

    it("offers Find duplicates only to a role that may spend the AI allowance", async () => {
      serveAs([...PRESET_ROLES.member].filter((p) => p !== "ai.use"));
      renderDetail();
      await loaded();
      expect(screen.queryByTestId("duplicates-check")).toBeNull();
      cleanup();

      serveAs([...PRESET_ROLES.member]);
      renderDetail();
      await loaded();
      expect(screen.getByTestId("duplicates-check")).toBeTruthy();
    });

    it("tells a machine owner who is now a viewer why they cannot answer its refused change", async () => {
      const decision = {
        gate: "protected-paths", fileCount: 1, protectedFiles: ["package.json"], protectedFileCount: 1,
        patch: "", patchTruncated: false, commit: "a1b2c3d4", workerId: "w1", workerName: "mac",
        workerLastSeenAt: new Date().toISOString(), taskKey: "TP-1", title: "t", acceptable: true,
        unacceptableReason: "", canDecide: true, state: "pending", decidedBy: null, decidedAt: null,
        prUrl: "", prUrlNamesRepo: true, error: "", createdAt: new Date().toISOString(),
      };
      const withDecision = (permissions: readonly string[]) => {
        serveAs(permissions);
        const served = api.get.getMockImplementation()!;
        api.get.mockImplementation((url: string) =>
          url === "/api/projects/TP/tasks/6" ? Promise.resolve({ ...task, decision }) : served(url)
        );
      };

      withDecision([...PRESET_ROLES.viewer]);
      renderDetail();
      await loaded();
      expect(screen.getByTestId("decision-role-cannot")).toBeTruthy();
      cleanup();

      withDecision([...PRESET_ROLES.member]);
      renderDetail();
      await loaded();
      expect(screen.getByTestId("decision-panel")).toBeTruthy();
      expect(screen.queryByTestId("decision-role-cannot")).toBeNull();
    });

    it("leaves every control to a member", async () => {
      serveAs([...PRESET_ROLES.member]);
      renderDetail();
      await loaded();

      expect(screen.queryByTestId("status-read-only")).toBeNull();
      expect((screen.getByRole("textbox", { name: "Task title" }) as HTMLTextAreaElement).readOnly).toBe(false);
      expect(screen.getByRole("button", { name: "Duplicate" })).toBeTruthy();
      expect(screen.getByTestId("activity-panel").dataset.canComment).toBe("true");
      expect(screen.getByText("All changes saved")).toBeTruthy();
      expect(screen.getByText("Linked Work")).toBeTruthy();
    });
  });

  describe("archiving and deleting (BP-915)", () => {
    function serve(over: { project?: Record<string, unknown>; task?: Record<string, unknown> }) {
      api.get.mockImplementation((url: string) => {
        if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
        if (url.startsWith("/api/agent")) return Promise.resolve([]);
        if (url.includes("/tasks/")) return Promise.resolve({ ...task, ...over.task });
        if (url.includes("/sprints")) return Promise.resolve([]);
        return Promise.resolve({ ...project, ...over.project });
      });
    }

    const overflow = async () => {
      await act(async () => screen.getByRole("button", { name: "More actions" }).click());
      return within(screen.getByRole("listbox", { name: "More actions" }));
    };

    it("does not render Delete for a member who is not the owner, in the rail or the overflow menu", async () => {
      serve({ project: { canAdmin: false, permissions: [...PRESET_ROLES.member] } });
      renderDetail();
      await loaded();

      expect(screen.queryAllByRole("button", { name: "Delete Task" })).toHaveLength(0);
      // The control: the same member still has the way out that is theirs
      expect(screen.getAllByRole("button", { name: "Archive Task" }).length).toBeGreaterThan(0);
      const menu = await overflow();
      expect(menu.queryByRole("option", { name: "Delete Task" })).toBeNull();
      expect(menu.getByRole("option", { name: "Archive Task" })).toBeTruthy();
    });

    it("renders Delete for the owner", async () => {
      renderDetail();
      await loaded();

      expect(screen.getAllByRole("button", { name: "Delete Task" }).length).toBeGreaterThan(0);
      expect((await overflow()).getByRole("option", { name: "Delete Task" })).toBeTruthy();
    });

    it("archives without a confirmation, shows the banner, and says so in History", async () => {
      api.post.mockResolvedValue({ archivedAt: "2026-10-05T10:00:00.000Z" });
      renderDetail();
      await loaded();
      expect(screen.queryByTestId("archived-banner")).toBeNull();
      const before = Number(screen.getByTestId("activity-panel").dataset.historyKey);

      await act(async () => screen.getAllByRole("button", { name: "Archive Task" })[0].click());

      expect(api.post).toHaveBeenCalledWith("/api/projects/TP/tasks/t1/archive", {});
      await waitFor(() => expect(screen.getByTestId("archived-banner")).toBeTruthy());
      expect(Number(screen.getByTestId("activity-panel").dataset.historyKey)).toBeGreaterThan(before);
      expect(toast).toHaveBeenCalledWith("Task archived", "success");
    });

    it("shows an archived task with its banner and restores it from there", async () => {
      serve({ task: { archivedAt: "2026-10-05T10:00:00.000Z" } });
      api.del.mockResolvedValue({ archivedAt: null });
      renderDetail();
      await loaded();

      const banner = screen.getByTestId("archived-banner");
      expect(banner.textContent).toMatch(/hidden from the board and every list/);
      expect(screen.queryByRole("button", { name: "Archive Task" })).toBeNull();

      await act(async () => within(banner).getByRole("button", { name: "Restore" }).click());

      expect(api.del).toHaveBeenCalledWith("/api/projects/TP/tasks/t1/archive");
      await waitFor(() => expect(screen.queryByTestId("archived-banner")).toBeNull());
    });

    it("keeps focus on the page when the banner it was clicked in goes away", async () => {
      serve({ task: { archivedAt: "2026-10-05T10:00:00.000Z" } });
      api.del.mockResolvedValue({ archivedAt: null });
      renderDetail();
      await loaded();

      await act(async () =>
        within(screen.getByTestId("archived-banner")).getByRole("button", { name: "Restore" }).click()
      );

      await waitFor(() => expect(screen.queryByTestId("archived-banner")).toBeNull());
      expect(document.activeElement).toBe(screen.getByTestId("task-scroll"));
    });

    it("leaves focus on Restore when the restore fails, so it can be tried again", async () => {
      serve({ task: { archivedAt: "2026-10-05T10:00:00.000Z" } });
      api.del.mockRejectedValue(new Error("boom"));
      renderDetail();
      await loaded();
      const restore = within(screen.getByTestId("archived-banner")).getByRole("button", { name: "Restore" });
      restore.focus();

      await act(async () => restore.click());

      await waitFor(() => expect(toast).toHaveBeenCalledWith("Failed to restore task", "error"));
      expect(document.activeElement).toBe(restore);
    });

    it("dates an old archive instead of printing a bare locale date after 'Archived'", async () => {
      serve({ task: { archivedAt: "2026-08-05T10:00:00.000Z" } });
      renderDetail();
      await loaded();

      const text = screen.getByTestId("archived-banner").textContent ?? "";
      expect(text).toMatch(/^Archived on .*2026\. This task is hidden/);
      expect(text).not.toMatch(/Archived \d/);
    });

    it("asks before taking a task from a running worker, and resends the archive with force", async () => {
      api.post
        .mockRejectedValueOnce({
          status: 409,
          body: { runConflict: { workerId: "w1", workerName: "mac", phase: "agent", phaseAt: null } },
        })
        .mockResolvedValueOnce({ archivedAt: "2026-10-05T10:00:00.000Z" });
      renderDetail();
      await loaded();

      await act(async () => screen.getAllByRole("button", { name: "Archive Task" })[0].click());
      expect(screen.getByText(/being executed by mac \(phase agent\)/)).toBeTruthy();
      expect(toast).not.toHaveBeenCalledWith("Failed to archive task", "error");

      await act(async () => screen.getByRole("button", { name: "Archive Anyway" }).click());

      expect(api.post).toHaveBeenLastCalledWith("/api/projects/TP/tasks/t1/archive", { force: true });
      await waitFor(() => expect(screen.getByTestId("archived-banner")).toBeTruthy());
    });
  });

  it("keeps delete out of the main surface and behind a confirmation", async () => {
    renderDetail();
    await loaded();
    const del = screen.getAllByRole("button", { name: "Delete Task" })[0];
    await act(async () => del.click());
    expect(screen.getByText(/can't be undone/)).toBeTruthy();
    expect(api.del).not.toHaveBeenCalled();
  });

  /**
   * BP-298. The property rail holding "Delete Task" only appears at lg, and below it the same
   * button sits at the foot of the "All Details" sheet, under every field on the task — so a
   * phone or a tablet had no delete anyone could find. The overflow menu is that affordance:
   * two taps from an open task, and through the same confirmation as the rail.
   */
  /**
   * BP-337. A delete the server refuses because a run holds the task is a question, not an error —
   * the same shape the status change already answers with a second dialog. A toast here would
   * report a failure for something the operator can simply say yes to, and the outcome is stronger
   * than a status change: the task and its comments are gone rather than moved.
   */
  it("asks again when a run holds the task, and resends the delete with force", async () => {
    api.del
      .mockRejectedValueOnce({
        status: 409,
        body: {
          runConflict: { workerId: "w1", workerName: "mac", phase: "agent", phaseAt: null },
        },
      })
      .mockResolvedValueOnce({});
    const onClose = vi.fn();
    renderDetail({ onClose });
    await loaded();

    await act(async () => screen.getByRole("button", { name: "More actions" }).click());
    const menu = within(screen.getByRole("listbox", { name: "More actions" }));
    await act(async () => menu.getByRole("option", { name: "Delete Task" }).click());
    await act(async () => screen.getByRole("button", { name: "Delete" }).click());

    // The refusal names the worker and its phase rather than saying the delete failed
    expect(screen.getByText(/being executed by mac \(phase agent\)/)).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => screen.getByRole("button", { name: "Delete Anyway" }).click());

    expect(api.del).toHaveBeenLastCalledWith("/api/projects/TP/tasks/t1", { force: true });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  /**
   * BP-588. The confirmation closed itself before calling the delete, so `deleting` never flipped
   * while it was mounted — `loading` and the `closeDisabled` gate BP-565 added could not apply to
   * it, and the forced delete ran with nothing on screen for its failure to land on.
   */
  it("keeps the forced-delete confirmation up while the delete runs", async () => {
    let release!: () => void;
    api.del
      .mockRejectedValueOnce({
        status: 409,
        body: { runConflict: { workerName: "mac", phase: "agent" } },
      })
      .mockReturnValueOnce(
        new Promise((resolve) => {
          release = () => resolve({});
        })
      );
    renderDetail({});
    await loaded();

    await act(async () => screen.getByRole("button", { name: "More actions" }).click());
    const menu = within(screen.getByRole("listbox", { name: "More actions" }));
    await act(async () => menu.getByRole("option", { name: "Delete Task" }).click());
    await act(async () => screen.getByRole("button", { name: "Delete" }).click());
    expect(screen.getByText("This Task Is Being Executed")).toBeTruthy();

    await act(async () => {
      screen.getByRole("button", { name: "Delete Anyway" }).click();
    });

    expect(
      screen.queryByText("This Task Is Being Executed"),
      "the dialog stays up for the write it started"
    ).not.toBeNull();
    // Up is not the point; busy is. Without `loading` reaching it the dialog would stay open and
    // still offer a second click, and Escape would take it away mid-write
    const confirm = screen.getByRole("button", { name: "Deleting…" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(screen.queryByText("This Task Is Being Executed")).not.toBeNull();

    await act(async () => {
      release();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByText("This Task Is Being Executed")).toBeNull());
  });

  // And it closes once the answer is in, rather than hanging over the task it did not delete.
  // The toast itself is not asserted: this file's `useToast` mock returns a fresh spy per call,
  // so an assertion on it could never fail
  it("closes once a failed forced delete has answered", async () => {
    api.del
      .mockRejectedValueOnce({
        status: 409,
        body: { runConflict: { workerName: "mac", phase: "agent" } },
      })
      .mockRejectedValueOnce(new Error("the worker would not let go"));
    renderDetail({});
    await loaded();

    await act(async () => screen.getByRole("button", { name: "More actions" }).click());
    const menu = within(screen.getByRole("listbox", { name: "More actions" }));
    await act(async () => menu.getByRole("option", { name: "Delete Task" }).click());
    await act(async () => screen.getByRole("button", { name: "Delete" }).click());

    await act(async () => {
      screen.getByRole("button", { name: "Delete Anyway" }).click();
    });

    expect(api.del).toHaveBeenLastCalledWith("/api/projects/TP/tasks/t1", { force: true });
    expect(screen.queryByText("This Task Is Being Executed")).toBeNull();
  });

  it("offers delete from the overflow menu, behind the same confirmation", async () => {
    api.del.mockResolvedValue({});
    const onClose = vi.fn();
    renderDetail({ onClose });
    await loaded();

    await act(async () => screen.getByRole("button", { name: "More actions" }).click());
    const menu = within(screen.getByRole("listbox", { name: "More actions" }));
    await act(async () => menu.getByRole("option", { name: "Delete Task" }).click());

    expect(api.del).not.toHaveBeenCalled();
    expect(screen.getByText(/can't be undone/)).toBeTruthy();

    await act(async () => screen.getByRole("button", { name: "Delete" }).click());

    expect(api.del).toHaveBeenCalledWith("/api/projects/TP/tasks/t1", undefined);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  // Cancelling is the whole point of the confirmation — the menu must not delete on its own
  it("leaves the task alone when the confirmation is dismissed", async () => {
    renderDetail();
    await loaded();

    await act(async () => screen.getByRole("button", { name: "More actions" }).click());
    const menu = within(screen.getByRole("listbox", { name: "More actions" }));
    await act(async () => menu.getByRole("option", { name: "Delete Task" }).click());
    await act(async () => screen.getByRole("button", { name: "Cancel" }).click());

    expect(api.del).not.toHaveBeenCalled();
    expect(screen.queryByText(/can't be undone/)).toBeNull();
  });

  // Columns are per project since CP-128, so sending a literal "planned" is a 400 in any
  // project that renamed or rebuilt its board — the server picks the backlog column itself
  it("duplicates without dictating a status, and carries the custom fields over", async () => {
    api.post.mockResolvedValue({ taskNumber: 7 });
    renderDetail();
    await loaded();

    await act(async () => screen.getByRole("button", { name: /^Duplicate$/ }).click());

    const [url, body] = api.post.mock.calls.at(-1)!;
    expect(url).toBe("/api/projects/TP/tasks");
    expect(body).not.toHaveProperty("status");
    expect(body.customFieldValues).toEqual(task.customFieldValues);
    expect(body.title).toBe("Copy of Recurring one");
  });

  // BP-462. The copy of a weekly task did not repeat, the copy of an urgent one was medium, and
  // the checklist came over still ticked — three fields decided by which six the POST happened
  // to name.
  it("duplicates the rhythm and the priority, and unticks the criteria", async () => {
    api.post.mockResolvedValue({ taskNumber: 7 });
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
      if (url.startsWith("/api/agent")) return Promise.resolve([]);
      if (url.includes("/tasks/"))
        return Promise.resolve({
          ...task,
          recurrence: { frequency: "weekly", interval: 2 },
          assignee: { _id: "u1", username: "owner", fullName: "Owner Name" },
          sprint: "s1",
          agent: { _id: "a1", name: "Default" },
        });
      if (url.includes("/sprints")) return Promise.resolve([]);
      return Promise.resolve(project);
    });

    renderDetail();
    await loaded();

    await act(async () => screen.getByRole("button", { name: /^Duplicate$/ }).click());

    const body = api.post.mock.calls.at(-1)![1];
    expect(body.recurrence).toEqual({ frequency: "weekly", interval: 2 });
    expect(body.priority).toBe("high");
    expect(body.checklist).toEqual([
      { text: "First criterion", done: false },
      { text: "Second criterion", done: false },
    ]);
    // The hand-over is not copied: the task screen navigates to the copy and a person decides
    for (const field of ["assignee", "sprint", "agent"]) {
      expect(body).not.toHaveProperty(field);
    }
  });

  it("closes rather than navigating when the top bar is dismissed", async () => {
    const onClose = vi.fn();
    renderDetail({ onClose });
    await loaded();
    await act(async () => screen.getByRole("button", { name: "Close task" }).click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("reports the loaded task so a container can title itself", async () => {
    const onLoaded = vi.fn();
    renderDetail({ onLoaded });
    await waitFor(() => expect(onLoaded).toHaveBeenCalled());
    const [loadedTask, loadedProject] = onLoaded.mock.calls.at(-1)!;
    expect(loadedTask.taskNumber).toBe(6);
    expect(loadedProject.key).toBe("TP");
  });

  it("loads the task, the project and its sprints", async () => {
    renderDetail();
    await loaded();
    const urls = api.get.mock.calls.map((c) => c[0]);
    expect(urls.some((u: string) => u.includes("/tasks/6"))).toBe(true);
    expect(urls.some((u: string) => u.endsWith("/sprints"))).toBe(true);
    expect(urls.some((u: string) => u === "/api/projects/TP/assignable-users")).toBe(true);
  });
});

// CP-235. The board asks before taking a task off a worker; this view reaches the same refusal
// through the same endpoint, and used to answer it with "Failed to update status" — an error
// message for something that is not an error, and no way to proceed.
describe("TaskDetail for a role that may act only on the tasks it created (BP-1184)", () => {
  const reporter = [...PRESET_ROLES.commenter, "task.create", "task.edit.own", "task.delete.own"];

  function serve(taskOver: Record<string, unknown>) {
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
      if (url.startsWith("/api/agent")) return Promise.resolve([]);
      if (url.includes("/tasks/")) return Promise.resolve({ ...task, ...taskOver });
      if (url.includes("/sprints")) return Promise.resolve([]);
      return Promise.resolve({ ...project, canAdmin: false, permissions: reporter });
    });
  }

  it("lets the reporter edit, move, archive and delete its own task while it is in the backlog", async () => {
    serve({ createdBy: { _id: "u1", username: "owner", fullName: "Owner Name" }, status: "planned" });
    renderDetail();
    await loaded();

    expect((screen.getByRole("textbox", { name: "Task title" }) as HTMLTextAreaElement).readOnly).toBe(false);
    expect(screen.queryByTestId("status-read-only")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Archive Task" }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: "Delete Task" }).length).toBeGreaterThan(0);
  });

  it("tells Linked work which other tasks the reporter may change links on: only its own", async () => {
    serve({ createdBy: { _id: "u1", username: "owner", fullName: "Owner Name" }, status: "planned" });
    renderDetail();
    await loaded();

    const links = await screen.findByTestId("task-links");
    expect(links.dataset.editsMine).toBe("true");
    expect(links.dataset.editsTheirs).toBe("false");
  });

  it("still lets it edit its own task once the team has taken it on, but no longer delete it", async () => {
    serve({ createdBy: { _id: "u1", username: "owner", fullName: "Owner Name" }, status: "in_progress" });
    renderDetail();
    await loaded();

    expect((screen.getByRole("textbox", { name: "Task title" }) as HTMLTextAreaElement).readOnly).toBe(false);
    expect(screen.queryAllByRole("button", { name: "Delete Task" })).toHaveLength(0);
  });

  it("shows somebody else's task read-only, with no archive or delete", async () => {
    serve({ status: "planned" });
    renderDetail();
    await loaded();

    await act(async () => screen.getByRole("button", { name: "More actions" }).click());
    const menu = within(screen.getByRole("listbox", { name: "More actions" }));
    expect(menu.getByRole("option", { name: /^Watch/ })).toBeTruthy();
    expect(menu.queryByRole("option", { name: "Add Subtask" })).toBeNull();

    expect((screen.getByRole("textbox", { name: "Task title" }) as HTMLTextAreaElement).readOnly).toBe(true);
    expect(screen.getByTestId("status-read-only")).toBeTruthy();
    expect(screen.queryAllByRole("button", { name: "Archive Task" })).toHaveLength(0);
    expect(screen.queryAllByRole("button", { name: "Delete Task" })).toHaveLength(0);
  });
});

describe("TaskDetail for a role that may act only on the tasks assigned to it (BP-1185)", () => {
  const contractor = [...PRESET_ROLES.commenter, "task.edit.assigned"];
  const somebodyElse = { _id: "u2", username: "claude", fullName: "Claude Code" };

  function serve(taskOver: Record<string, unknown>) {
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
      if (url.startsWith("/api/agent")) return Promise.resolve([]);
      if (url.includes("/tasks/")) return Promise.resolve({ ...task, createdBy: somebodyElse, ...taskOver });
      if (url.includes("/sprints")) return Promise.resolve([]);
      return Promise.resolve({ ...project, canAdmin: false, permissions: contractor });
    });
  }

  it("lets the assignee edit, move, hand on and archive the task, but never delete it", async () => {
    serve({ assignee: { _id: "u1", username: "owner", fullName: "Owner Name" }, status: "in_progress" });
    renderDetail();
    await loaded();

    expect((screen.getByRole("textbox", { name: "Task title" }) as HTMLTextAreaElement).readOnly).toBe(false);
    expect(screen.queryByTestId("status-read-only")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Assignee" }).closest("fieldset")?.disabled ?? false).toBe(false);
    expect(screen.getAllByRole("button", { name: "Archive Task" }).length).toBeGreaterThan(0);
    expect(screen.queryAllByRole("button", { name: "Delete Task" })).toHaveLength(0);
  });

  it("turns read-only, rather than lost, when somebody else took the task while it was open", async () => {
    const mine = { assignee: { _id: "u1", username: "owner", fullName: "Owner Name" }, status: "in_progress" };
    serve(mine);
    api.put.mockRejectedValue(Object.assign(new Error("Your role on this board does not let you edit this task."), { status: 403 }));
    renderDetail();
    await loaded();
    serve({ ...mine, assignee: somebodyElse });

    const title = screen.getByRole("textbox", { name: "Task title" }) as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(title, "Written after it was taken");
      title.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await waitFor(() => expect((screen.getByRole("textbox", { name: "Task title" }) as HTMLTextAreaElement).readOnly).toBe(true), { timeout: 3000 });
    expect(screen.getByText(/does not let you edit this task/)).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Assignee" }).closest("fieldset")?.disabled).toBe(true);
  });

  it("shows a task in somebody else's hands read-only", async () => {
    serve({ assignee: somebodyElse, status: "in_progress" });
    renderDetail();
    await loaded();

    expect((screen.getByRole("textbox", { name: "Task title" }) as HTMLTextAreaElement).readOnly).toBe(true);
    expect(screen.getByTestId("status-read-only")).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Assignee" }).closest("fieldset")?.disabled).toBe(true);
    expect(screen.queryAllByRole("button", { name: "Archive Task" })).toHaveLength(0);
  });
});

describe("TaskDetail, delivered work sent back (BP-1269)", () => {
  const PULL_REQUEST = { url: "https://github.com/acme/api/pull/12", number: 12, title: "Export them" };

  it("shows the task as it is once it was sent back, on the board and in History too", async () => {
    let now: object = { sendBack: { pullRequest: PULL_REQUEST, canSend: true } };
    const base = api.get.getMockImplementation()!;
    api.get.mockImplementation((url: string) => (url === "/api/projects/TP/tasks/6" ? Promise.resolve({ ...task, ...now }) : base(url)));
    renderDetail();
    await loaded();
    const history = screen.getByTestId("activity-panel").dataset.historyKey;
    const reply = { status: "todo", sendBack: { pullRequest: PULL_REQUEST, canSend: false, sent: { remarks: "Use the helper", by: null, at: "2027-01-01T10:00:00Z" } } };
    api.post.mockImplementation(async () => ({ ...task, ...(now = reply) }));

    fireEvent.click(screen.getByRole("button", { name: "Send Back with Remarks" }));
    fireEvent.change(screen.getByRole("textbox", { name: "What to Change" }), { target: { value: "Use the helper" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send Back" })));

    await waitFor(() => expect(screen.getByTestId("sent-back-remarks").textContent).toBe("Use the helper"));
    expect(emitBoardRefresh).toHaveBeenCalledWith("TP");
    expect(screen.getByTestId("activity-panel").dataset.historyKey).not.toBe(history);
  });
});

describe("TaskDetail, a question an agent asked (BP-1285)", () => {
  const COLUMNS = [
    { id: "todo", label: "To Do", role: "approved", order: 0 },
    { id: "checking", label: "Checking", role: "review", order: 1, triggersPmReview: true },
    { id: "done", label: "Done", role: "done", order: 2 },
  ];
  const asked = (over: object = {}) => ({
    id: "q2", kind: "question", askedBy: { kind: "worker", stepName: "Implement" }, text: "Which database?", reason: "", options: [], recommended: "", askedIn: "checking",
    state: "open", canAnswer: true, askedAt: "2027-01-01T09:00:00Z", answer: null, ...over,
  });
  const ANSWERED = asked({ state: "answered", canAnswer: false, answer: { option: "", text: "Postgres", by: null, at: "2027-01-01T10:00:00Z" } });
  let now: object;
  let board: object;

  beforeEach(() => {
    board = {};
    api.post.mockReset();
    const base = api.get.getMockImplementation()!;
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/tasks/6") return Promise.resolve({ ...task, ...now });
      if (url === "/api/projects/TP") return Promise.resolve({ ...project, columns: COLUMNS, ...board });
      return base(url);
    });
  });

  it.each([
    ["ended with the open question", asked(), "blocked", false],
    ["ended with a question answered since", ANSWERED, "blocked", false],
    ["was refused", ANSWERED, "refused", true],
    ["stopped again after the answer", { ...ANSWERED, answer: { option: "", text: "Postgres", by: null, at: "2027-01-01T09:10:00Z" } }, "blocked", true],
    ["left the question behind it", asked({ state: "closed", canAnswer: false }), "blocked", true],
    ["is not the one that asked", asked({ askedBy: { kind: "session", stepName: "" } }), "blocked", true],
  ])("shows how the last run ended unless the question says it: a run that %s", async (_which, question, outcome, shown) => {
    const lastRunWithoutPullRequest = { outcome, refusedBy: "", mergeRefused: false, fromWorker: true, machine: "build-mini", owner: "ann", at: "2027-01-01T09:30:00Z" };
    now = { status: "checking", question, proof: { pullRequests: [], expectsReports: true, lastRunWithoutPullRequest } };
    renderDetail();
    await loaded();
    expect(screen.queryAllByTestId("last-run")).toHaveLength(shown ? 1 : 0);
  });

  async function opened(over: object) {
    now = over;
    renderDetail();
    await loaded();
  }

  it("stands above the description while somebody has to answer", async () => {
    await opened({ status: "checking", question: asked() });
    const card = screen.getByTestId("question-panel");
    expect(card.compareDocumentPosition(screen.getByText("Description")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByTestId("earlier-questions")).toBeNull();
  });

  it("stays through the answer and says what happens next", async () => {
    await opened({ status: "checking", question: asked() });
    now = { status: "todo", question: ANSWERED, handover: { willRun: false, why: "no machine is on" } };
    api.post.mockResolvedValue({ ...task, ...now });
    fireEvent.change(screen.getByRole("textbox", { name: "Your Answer" }), { target: { value: "Postgres" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Answer and Continue" })));
    await waitFor(() => expect(screen.getByTestId("question-will-not-run").textContent).toBe("Nothing will run it yet. See the Agent field in All Details."));
    expect(emitBoardRefresh).toHaveBeenCalledWith("TP");
  });

  it("keeps the answered card where it was answered, even when a run takes the task at once", async () => {
    await opened({ status: "checking", question: asked() });
    now = { status: "todo", question: ANSWERED };
    api.post.mockResolvedValue({ ...task, ...now });
    fireEvent.change(screen.getByRole("textbox", { name: "Your Answer" }), { target: { value: "Postgres" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Answer and Continue" })));
    await waitFor(() => expect(screen.getByTestId("question-panel").dataset.standing).toBe("answered"));
    expect(screen.queryByTestId("earlier-questions")).toBeNull();
  });

  it("comes up on a page already open when the task changes under it", async () => {
    await opened({ status: "todo" });
    expect(screen.queryByTestId("question-panel")).toBeNull();
    now = { status: "checking", question: asked() };
    api.patch.mockResolvedValue({});
    await act(async () => screen.getByRole("combobox", { name: "Status" }).click());
    await act(async () => screen.getByRole("option", { name: /Checking/ }).click());
    await waitFor(() => expect(screen.getByTestId("question-panel").dataset.standing).toBe("answerable"));
  });

  it("stays on top after a reload while the answer waits for its run", async () => {
    await opened({ status: "todo", question: ANSWERED, handover: { willRun: true } });
    expect(screen.getByTestId("question-panel").dataset.standing).toBe("answered");
  });

  it.each([
    ["an answer a run has read", { status: "todo", question: ANSWERED }],
    ["a question left open on a finished task", { status: "done", question: asked({ canAnswer: false }) }],
  ])("moves %s down to the earlier questions, newest first", async (_name, over) => {
    await opened({ ...over, earlierQuestions: [asked({ id: "q0", text: "First?" }), asked({ id: "q1", text: "Second?" })] });
    expect(screen.queryByTestId("question-panel")).toBeNull();
    expect(within(screen.getByTestId("earlier-questions")).getAllByTestId("question-text").map((each) => each.textContent)).toEqual(["Which database?", "Second?", "First?"]);
    expect(screen.getByTestId("activity-panel").dataset.questions).toBe("q2,q0,q1");
  });

  it("keeps a rejected plan on top, with the way to a new one, until a run has started since (BP-1276)", async () => {
    const answer = { option: "", text: "too wide", verdict: "rejected", by: null, at: "2027-01-01T10:00:00Z" };
    const plan = { basis: "b", edited: false, agentPlans: true, ranSince: false, finished: false };
    const rejected = asked({ kind: "plan", text: "1. Change a.ts", state: "answered", canAnswer: false, returnTo: "todo", answer, plan });
    await opened({ status: "checking", question: rejected });
    expect(screen.getByTestId("question-headline").textContent).toBe("Rejected");
    expect(screen.getByRole("button", { name: "Move to To Do for a New Plan" })).toBeTruthy();

    cleanup();
    await opened({ status: "checking", question: { ...rejected, plan: { ...plan, ranSince: true } } });
    expect(screen.queryByTestId("question-panel")).toBeNull();
    expect(screen.getByText("Earlier Questions and Plans (1)")).toBeTruthy();
  });

  it("keeps an approved plan on top while it waits for its run and while that run works, and no longer (BP-1276)", async () => {
    const answer = { option: "", text: "", verdict: "approved", by: null, at: "2027-01-01T10:00:00Z" };
    const plan = { basis: "b", edited: false, agentPlans: true, ranSince: true, finished: false };
    const question = (over: object = {}) => asked({ kind: "plan", text: "1. Change a.ts", state: "answered", canAnswer: false, returnTo: "todo", answer, plan: { ...plan, ...over } });
    const waiting = { status: "todo", handover: { willRun: true } };
    const working = { status: "doing", execution: { workerId: "w1", phase: "Implement" } };

    for (const task of [waiting, working]) {
      await opened({ ...task, question: question() });
      expect(screen.getByTestId("question-headline").textContent).toBe("Approved");
      cleanup();
    }
    for (const task of [{ status: "checking" }, { ...working, question: question({ edited: true }) }, { ...working, question: question({ finished: true }) }]) {
      await opened({ question: question(), ...task });
      expect(screen.queryByTestId("question-panel")).toBeNull();
      expect(screen.getByText("Earlier Questions and Plans (1)")).toBeTruthy();
      cleanup();
    }
  });

  it.each([
    ["the card", { status: "todo", question: ANSWERED, handover: { willRun: true } }],
    ["the earlier questions", { status: "todo", question: ANSWERED }],
  ])("makes a rule from an answer in %s, which opens with what the person wrote", async (_where, over) => {
    board = { worker: { enabled: true }, permissions: ["project.read", "agent.manage"] };
    await opened(over);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Make It a Rule", hidden: true })));
    const dialog = within(screen.getByRole("dialog", { name: "Make It a Rule" }));
    expect((dialog.getByRole("textbox", { name: "Rule" }) as HTMLTextAreaElement).value).toBe("Postgres");
    await act(async () => fireEvent.click(dialog.getByRole("button", { name: "Cancel" })));
    expect(screen.queryByRole("dialog", { name: "Make It a Rule" })).toBeNull();
  });

  it("offers no rule from an answer on a board that no worker runs", async () => {
    board = { permissions: ["project.read", "agent.manage"] };
    await opened({ status: "todo", question: ANSWERED });
    expect(screen.queryByRole("button", { name: "Make It a Rule", hidden: true })).toBeNull();
  });

  it("asks the server again whether it can be answered once the task is restored", async () => {
    await opened({ status: "checking", archivedAt: "2027-01-01T11:00:00Z", question: asked({ canAnswer: false }) });
    expect(screen.getByTestId("question-panel").dataset.standing).toBe("archived");
    api.del.mockResolvedValue({});
    api.post.mockResolvedValue({});
    now = { status: "checking", question: asked() };
    await act(async () => screen.getByRole("button", { name: "Restore" }).click());
    await waitFor(() => expect(screen.getByTestId("question-panel").dataset.standing).toBe("answerable"));
  });
});

// BP-1278
describe("TaskDetail, stopping the run of a task", () => {
  it("reads the comments and the history again with the task, where the run says what it left", async () => {
    const startedAt = "2027-01-02T10:00:00.000Z";
    const execution = { workerId: "w1", workerName: "ann-mac", phase: "agent", startedAt, asOf: startedAt, stop: { allowed: true, machineSilent: false, leaseOver: false } };
    const answer = api.get.getMockImplementation()!;
    api.get.mockImplementation((url: string) => (url.includes("/tasks/") ? Promise.resolve({ ...task, execution }) : answer(url)));
    api.post.mockResolvedValue({ stopping: true });
    renderDetail();
    await loaded();
    const keys = () => {
      const { commentKey, historyKey } = screen.getByTestId("activity-panel").dataset;
      return [Number(commentKey), Number(historyKey)];
    };
    const [comments, history] = keys();

    fireEvent.click(screen.getByRole("button", { name: "Stop This Run" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Stop This Run" }));

    await waitFor(() => expect(keys()).toEqual([comments + 1, history + 1]));
    expect(api.post).toHaveBeenCalledWith("/api/projects/TP/tasks/t1/stop", { startedAt });
  });
});

describe("TaskDetail, moving a task a worker is running", () => {
  const refusal = () =>
    Object.assign(new Error("held"), {
      status: 409,
      body: {
        runConflict: { workerId: "w1", workerName: "mac-mini", phase: "agent", phaseAt: null },
      },
    });

  it("asks instead of reporting a failure", async () => {
    api.patch.mockRejectedValueOnce(refusal());
    renderDetail();
    await loaded();

    await act(async () => screen.getByRole("combobox", { name: "Status" }).click());
    await act(async () => screen.getByRole("option", { name: /In Progress/i }).click());

    expect(screen.getByText("This Task Is Being Executed")).toBeTruthy();
    expect(screen.getByText("TP-6 is running on mac-mini. Its work will be lost.")).toBeTruthy();
  });

  it("re-issues the change with force when the person confirms", async () => {
    api.patch.mockRejectedValueOnce(refusal());
    api.patch.mockResolvedValueOnce({});
    renderDetail();
    await loaded();

    await act(async () => screen.getByRole("combobox", { name: "Status" }).click());
    await act(async () => screen.getByRole("option", { name: /In Progress/i }).click());
    await act(async () => screen.getByRole("button", { name: "Move Anyway" }).click());

    expect(api.patch).toHaveBeenLastCalledWith("/api/projects/TP/tasks/t1/status", {
      status: "in_progress",
      force: true,
    });
  });

  it("tells the board to refresh once the forced change has gone through", async () => {
    api.patch.mockRejectedValueOnce(refusal());
    api.patch.mockResolvedValueOnce({});
    renderDetail();
    await loaded();
    vi.mocked(emitBoardRefresh).mockClear();

    await act(async () => screen.getByRole("combobox", { name: "Status" }).click());
    await act(async () => screen.getByRole("option", { name: /In Progress/i }).click());
    expect(emitBoardRefresh).not.toHaveBeenCalled();
    await act(async () => screen.getByRole("button", { name: "Move Anyway" }).click());

    expect(emitBoardRefresh).toHaveBeenCalledWith("TP");
  });

  // A refusal for any other reason is still a failure, and must not be dressed up as a question
  it("still reports an ordinary failure", async () => {
    api.patch.mockRejectedValueOnce(Object.assign(new Error("boom"), { status: 500 }));
    renderDetail();
    await loaded();

    await act(async () => screen.getByRole("combobox", { name: "Status" }).click());
    await act(async () => screen.getByRole("option", { name: /In Progress/i }).click());

    expect(screen.queryByText("This Task Is Being Executed")).toBeNull();
  });
});

// BP-358 review round 1: PropertyRail's `projectDefaultAgent` sort is unit-tested in isolation, but
// nothing pinned TaskDetail actually carrying it to either call site — removing the prop from either
// the desktop aside or the mobile sheet left every test above green, because the shared `auth` mock
// never set `isAdmin` (so the Agent row took the read-only branch, which ignores the prop) and the
// shared `/api/agent*` mock returned `[]` (nothing to order even if it hadn't). Scoped to its own
// describe rather than changed file-wide, so the other 19 tests keep their current, unrelated shape.
describe("TaskDetail, the agent picker's project default", () => {
  const AGENTS = [
    { _id: "ag1", name: "Default", scope: "global", description: "" },
    { _id: "ag2", name: "With security review", scope: "global", description: "" },
  ];

  beforeEach(() => {
    auth.isAdmin = true;
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
      if (url === "/api/agents") return Promise.resolve(AGENTS);
      if (url.startsWith("/api/agent")) return Promise.resolve([]);
      if (url.includes("/tasks/")) return Promise.resolve(task);
      if (url.includes("/sprints")) return Promise.resolve([]);
      return Promise.resolve({ ...project, worker: { agent: "ag2" } });
    });
  });

  afterEach(() => {
    auth.isAdmin = false;
  });

  it("offers it first on the desktop rail", async () => {
    renderDetail();
    await loaded();

    const aside = within(screen.getByRole("complementary"));
    await act(async () => aside.getByRole("combobox", { name: "Agent" }).click());

    const options = screen.getAllByRole("option").map((o) => o.textContent);
    expect(options[0]).toContain("No agent");
    expect(options[1]).toContain("With security review");
  });

  it("offers it first on the mobile sheet too", async () => {
    renderDetail();
    await loaded();
    await act(async () => screen.getByRole("button", { name: "All Details" }).click());

    const dialog = within(screen.getByRole("dialog"));
    await act(async () => dialog.getByRole("combobox", { name: "Agent" }).click());

    const options = screen.getAllByRole("option").map((o) => o.textContent);
    expect(options[0]).toContain("No agent");
    expect(options[1]).toContain("With security review");
  });
});

/**
 * BP-358 fix wave: the same escape as the block above, for the prop that carries the whole
 * user-visible half of this branch. `handoverOf` and the notice it renders are unit-tested in
 * PropertyRail.test.tsx, where `stored` is passed directly — so blanking `stored={task}` on the
 * desktop aside, or on the mobile sheet, or nulling `assignedBy` inside it, left the entire suite
 * green while the product went back to saying nothing about why a task will never run.
 *
 * Both call sites are asserted separately, because that is what "removing it from either" means.
 */
describe("TaskDetail, the Agent row's handover notice", () => {
  // Assigned to one person BY ANOTHER, which is the branch with something to say. `todo` carries
  // the approved role in DEFAULT_PROJECT_COLUMNS, which is what the empty `columns` above resolves
  // to — a task outside that column would report "not-approved-yet" instead and pass for the wrong
  // reason.
  const handedOver = {
    ...task,
    status: "todo",
    agent: "ag1",
    assignee: { _id: "u1", username: "owner", fullName: "Owner Name" },
    assignedBy: { _id: "u2", username: "kmk", fullName: "Krzysiek" },
  };

  // The page's own project read is deliberately NOT ready: the board is judged from the
  // readiness read, which is the one the focus re-read refreshes
  const readyBoard = project;
  const READY = {
    permissions: [],
    repositoryUrl: "https://github.com/acme/tp",
    workerEnabled: true,
    lockedByInstance: false,
    columns: [{ role: "approved" }, { role: "active" }, { role: "review" }, { role: "done" }],
    machine: "live",
  };

  function serve(
    over: Record<string, unknown> = {},
    board: Record<string, unknown> = readyBoard,
    readiness: Record<string, unknown> = READY
  ) {
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
      if (url.startsWith("/api/agent")) return Promise.resolve([]);
      if (url.includes("/tasks/")) return Promise.resolve({ ...handedOver, ...over });
      if (url.includes("/sprints")) return Promise.resolve([]);
      if (url === "/api/projects/TP/handover") return Promise.resolve(readiness);
      return Promise.resolve(board);
    });
  }

  beforeEach(() => serve());

  it("reaches the desktop rail", async () => {
    renderDetail();
    await loaded();

    const notice = within(screen.getByRole("complementary")).getByTestId("handover-notice");
    expect(notice.dataset.reason).toBe("assigned-by-someone-else");
    expect(notice.textContent).toContain("Krzysiek");
  });

  it("reaches the mobile sheet too", async () => {
    renderDetail();
    await loaded();
    await act(async () => screen.getByRole("button", { name: "All Details" }).click());

    const notice = within(screen.getByRole("dialog")).getByTestId("handover-notice");
    expect(notice.dataset.reason).toBe("assigned-by-someone-else");
    expect(notice.textContent).toContain("Krzysiek");
  });

  // The stored task, not a blank: reading `assignedBy` off anything else is how the notice would
  // silently stop describing this task
  it("reads the assigner off the task the page loaded", async () => {
    serve({ assignedBy: { _id: "u3", username: "ada", fullName: "Ada" } });
    renderDetail();
    await loaded();

    expect(
      within(screen.getByRole("complementary")).getByTestId("handover-notice").textContent
    ).toContain("Ada");
  });

  // The board's own columns have to reach the rail as well, or a task sitting in the backlog with
  // an agent reports that its hand-over is fine. Asserted at both call sites for the same reason
  // `stored` is: dropping it from either one alone is what a test on the other misses.
  const inTheBacklog = {
    status: "planned",
    assignedBy: { _id: "u1", username: "owner", fullName: "Owner Name" },
  };

  it("carries the board's columns to the rail, naming a backlog task as not there yet", async () => {
    serve(inTheBacklog);
    renderDetail();
    await loaded();

    expect(
      within(screen.getByRole("complementary")).getByTestId("handover-notice").dataset.reason
    ).toBe("not-approved-yet");
  });

  it("carries them to the mobile sheet too", async () => {
    serve(inTheBacklog);
    renderDetail();
    await loaded();
    await act(async () => screen.getByRole("button", { name: "All Details" }).click());

    expect(
      within(screen.getByRole("dialog")).getByTestId("handover-notice").dataset.reason
    ).toBe("not-approved-yet");
  });

  /**
   * The reproduction, at the assembly rather than in the unit: a task with an agent, handed to
   * itself, under a run — and the rail told the reader beside the live indicator that nothing would
   * run it. `done` printed the same sentence. Reading the board's ROLES rather than a list of its
   * approved ids is what distinguishes "not there yet" from "already past there".
   */
  it.each(["in_progress", "done"])(
    "says nothing about a task in %s, whatever the rest of its hand-over is",
    async (status) => {
      serve({ status, assignedBy: { _id: "u1", username: "owner", fullName: "Owner Name" } });
      renderDetail();
      await loaded();

      expect(screen.queryByTestId("handover-notice")).toBeNull();
    }
  );

  // Nothing to warn about a task whose assignee handed it to themselves on a ready board — the
  // everyday case, and a warning on it would be on almost every task on the board
  it("says nothing when the hand-over is sound", async () => {
    serve({ assignedBy: { _id: "u1", username: "owner", fullName: "Owner Name" } });
    renderDetail();
    await loaded();

    expect(screen.queryByTestId("handover-notice")).toBeNull();
    expect(
      within(screen.getByRole("complementary")).getByTestId("handover-waiting").textContent
    ).toBe("Waiting for your machine to take it.");
  });

  // BP-727. The board's own gaps reach both call sites; BP-763: naming the owner's role, not the owner
  const selfAssigned = { assignedBy: { _id: "u1", username: "owner", fullName: "Owner Name" } };
  const noRepository = { ...READY, repositoryUrl: "" };

  it("names a board with no repository, and the board's owner, on the rail", async () => {
    serve(selfAssigned, readyBoard, noRepository);
    renderDetail();
    await loaded();

    const notice = within(screen.getByRole("complementary")).getByTestId("handover-notice");
    expect(notice.dataset.reason).toBe("no-repository");
    expect(notice.textContent).toContain("; the board's owner can add one");
  });

  it("names it in the mobile sheet too", async () => {
    serve(selfAssigned, readyBoard, noRepository);
    renderDetail();
    await loaded();
    await act(async () => screen.getByRole("button", { name: "All Details" }).click());

    expect(
      within(screen.getByRole("dialog")).getByTestId("handover-notice").dataset.reason
    ).toBe("no-repository");
  });

  // BP-806: a whole-task load waits on its slowest read, so its readiness can arrive stale
  it("keeps a focus re-read over an older load that finishes after it", async () => {
    let finishTaskRead: () => void = () => {};
    const readinessReads = vi
      .fn()
      .mockResolvedValueOnce({ ...READY, workerEnabled: false })
      .mockResolvedValueOnce(READY);
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
      if (url.startsWith("/api/agent")) return Promise.resolve([]);
      if (url.includes("/tasks/"))
        return new Promise((resolve) => {
          finishTaskRead = () => resolve({ ...handedOver, ...selfAssigned });
        });
      if (url.includes("/sprints")) return Promise.resolve([]);
      if (url === "/api/projects/TP/handover") return readinessReads();
      return Promise.resolve(readyBoard);
    });
    renderDetail();
    await waitFor(() => expect(readinessReads).toHaveBeenCalledTimes(1));

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(readinessReads).toHaveBeenCalledTimes(2);
    await act(async () => finishTaskRead());
    await loaded();

    expect(screen.queryByTestId("handover-notice")).toBeNull();
    expect(
      within(screen.getByRole("complementary")).getByTestId("handover-waiting").textContent
    ).toBe("Waiting for your machine to take it.");
  });

  it("names agent runs switched off from the board's own worker setting", async () => {
    serve(selfAssigned, readyBoard, { ...READY, workerEnabled: false });
    renderDetail();
    await loaded();

    expect(
      within(screen.getByRole("complementary")).getByTestId("handover-notice").dataset.reason
    ).toBe("runs-off");
  });

  // A locked board whose owner switched runs on must not read as ready
  it("names a lock on a board whose owner switched runs on", async () => {
    serve(selfAssigned, readyBoard, { ...READY, lockedByInstance: true });
    renderDetail();
    await loaded();

    const notice = within(screen.getByRole("complementary")).getByTestId("handover-notice");
    expect(notice.dataset.reason).toBe("runs-locked");
    expect(screen.queryByTestId("handover-waiting")).toBeNull();
  });

  it("tells the assignee they have no machine, from the readiness read", async () => {
    serve(selfAssigned, readyBoard, { ...READY, machine: "none" });
    renderDetail();
    await loaded();

    expect(
      within(screen.getByRole("complementary")).getByTestId("handover-notice").dataset.reason
    ).toBe("no-machine");
  });

  function serveChanging(readiness: () => Record<string, unknown>) {
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
      if (url.startsWith("/api/agent")) return Promise.resolve([]);
      if (url.includes("/tasks/")) return Promise.resolve({ ...handedOver, ...selfAssigned });
      if (url.includes("/sprints")) return Promise.resolve([]);
      if (url === "/api/projects/TP/handover") return Promise.resolve(readiness());
      return Promise.resolve(readyBoard);
    });
  }
  const handoverReads = () =>
    api.get.mock.calls.filter((c: unknown[]) => c[0] === "/api/projects/TP/handover").length;

  // Connecting a machine happens in another window; coming back must show it without a reopen
  it("reads the machine again when the window regains focus", async () => {
    let machine = "none";
    serveChanging(() => ({ ...READY, machine }));
    renderDetail();
    await loaded();
    const rail = within(screen.getByRole("complementary"));
    expect(rail.getByTestId("handover-notice").dataset.reason).toBe("no-machine");

    machine = "live";
    await act(async () => window.dispatchEvent(new Event("focus")));

    await waitFor(() => expect(rail.queryByTestId("handover-notice")).toBeNull());
    expect(rail.getByTestId("handover-waiting").textContent).toBe("Waiting for your machine to take it.");
  });

  // Switching runs on is done in Settings, in another tab; the board's own fields come back too
  it("reads the board's own readiness again on focus, not only the machine", async () => {
    let workerEnabled = false;
    serveChanging(() => ({ ...READY, workerEnabled }));
    renderDetail();
    await loaded();
    const rail = within(screen.getByRole("complementary"));
    expect(rail.getByTestId("handover-notice").dataset.reason).toBe("runs-off");

    workerEnabled = true;
    await act(async () => window.dispatchEvent(new Event("focus")));

    await waitFor(() => expect(rail.queryByTestId("handover-notice")).toBeNull());
  });

  // Coming back to a tab fires focus and visibilitychange together; one read answers both
  it("reads once for a focus and a visibility change that arrive together", async () => {
    serveChanging(() => READY);
    renderDetail();
    await loaded();
    const before = handoverReads();

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await waitFor(() => expect(handoverReads()).toBe(before + 1));
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(handoverReads()).toBe(before + 1);
  });

  // A tab going to the background is not a return to it
  it("does not read while the page is hidden", async () => {
    serveChanging(() => READY);
    renderDetail();
    await loaded();
    const before = handoverReads();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");

    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await act(async () => new Promise((r) => setTimeout(r, 50)));

    expect(handoverReads()).toBe(before);
    visibility.mockRestore();
  });

  it("names a task machines have spent every attempt on, instead of waiting", async () => {
    serve({ ...selfAssigned, attemptsExhausted: true });
    renderDetail();
    await loaded();

    expect(
      within(screen.getByRole("complementary")).getByTestId("handover-notice").dataset.reason
    ).toBe("attempts-exhausted");
    expect(screen.queryByTestId("handover-waiting")).toBeNull();
  });

  // The endpoint failing must not take the task with it, and then the board is simply not judged
  it("still opens the task when the readiness read fails, and judges only the task", async () => {
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
      if (url.startsWith("/api/agent")) return Promise.resolve([]);
      if (url.includes("/tasks/")) return Promise.resolve({ ...handedOver, ...selfAssigned });
      if (url.includes("/sprints")) return Promise.resolve([]);
      if (url === "/api/projects/TP/handover") return Promise.reject(new Error("boom"));
      return Promise.resolve({ ...project, repositoryUrl: "", worker: { enabled: false } });
    });
    renderDetail();
    await loaded();

    expect(screen.queryByTestId("handover-notice")).toBeNull();
    expect(screen.queryByTestId("handover-waiting")).toBeNull();
  });
});

/**
 * BP-420. Accept is its own request — never inferred from a PUT — and the task is read again either
 * way: on success that clears the notice asking for it, and a refusal means the task changed hands
 * under this view.
 */
describe("TaskDetail, accepting a hand-over somebody else made", () => {
  const OWNER = { _id: "u1", username: "owner", fullName: "Owner Name" };
  const OTHER = { _id: "u3", username: "tomek", fullName: "Tomek" };
  const handedOver = {
    ...task,
    status: "todo",
    agent: "ag1",
    assignee: OWNER,
    assignedBy: { _id: "u2", username: "kmk", fullName: "Krzysiek" },
  };

  function serve(over: Record<string, unknown> = {}) {
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users") return Promise.resolve([OWNER, OTHER]);
      if (url.startsWith("/api/agent")) return Promise.resolve([]);
      if (url.includes("/tasks/")) return Promise.resolve({ ...handedOver, ...over });
      if (url.includes("/sprints")) return Promise.resolve([]);
      return Promise.resolve(project);
    });
  }

  const taskReads = () => api.get.mock.calls.filter((c: unknown[]) => String(c[0]).includes("/tasks/")).length;

  async function pressAccept() {
    const rail = within(screen.getByRole("complementary"));
    await act(async () => rail.getByTestId("accept-handover").click());
  }

  beforeEach(() => {
    api.post.mockReset();
    toast.mockReset();
  });

  it("asks the accept route, and reads the task again", async () => {
    api.post.mockResolvedValue({});
    serve();
    renderDetail();
    await loaded();
    const before = taskReads();

    await pressAccept();

    expect(api.post).toHaveBeenCalledWith("/api/projects/TP/tasks/t1/accept", {});
    expect(api.put).not.toHaveBeenCalled();
    await waitFor(() => expect(taskReads()).toBeGreaterThan(before));
  });

  it("says what the server refused, and reads the task again", async () => {
    api.post.mockRejectedValue(Object.assign(new Error("the task changed hands while you were accepting it"), { status: 409 }));
    serve();
    renderDetail();
    await loaded();
    const before = taskReads();

    await pressAccept();

    expect(toast).toHaveBeenCalledWith("the task changed hands while you were accepting it", "error");
    await waitFor(() => expect(taskReads()).toBeGreaterThan(before));
  });

  // A 403 here means the task is no longer this reader's, not that the board is gone: the page
  // must stay, say why, and show the task as it now is
  it("keeps the page when the server says the reader is no longer the assignee", async () => {
    api.post.mockRejectedValue(Object.assign(new Error("Only the task's assignee can accept its hand-over."), { status: 403 }));
    serve();
    renderDetail();
    await loaded();
    const before = taskReads();

    await pressAccept();

    expect(toast).toHaveBeenCalledWith("Only the task's assignee can accept its hand-over.", "error");
    expect(screen.getByRole("complementary")).toBeTruthy();
    await waitFor(() => expect(taskReads()).toBeGreaterThan(before));
  });

  // The old repair forced a PUT of the assignee already on the task. Accept replaced it, so
  // re-picking that person is back to what the diff makes it: nothing to send. Waited past the
  // auto-save debounce, beside the control that picking somebody else does send
  async function pickAndSettle(name: RegExp) {
    const rail = within(screen.getByRole("complementary"));
    await act(async () => rail.getByRole("combobox", { name: "Assignee" }).click());
    const option = screen.getAllByRole("option").find((o) => name.test(o.textContent || ""));
    await act(async () => option!.click());
    await act(() => new Promise((resolve) => setTimeout(resolve, 1_000)));
  }

  it("sends nothing when the assignee already on a task is picked again", async () => {
    serve({ assignedBy: undefined });
    renderDetail();
    await loaded();

    await pickAndSettle(/Owner Name/);

    expect(api.put).not.toHaveBeenCalled();
  });

  it("the control: picking somebody else is saved", async () => {
    serve({ assignedBy: undefined });
    renderDetail();
    await loaded();

    await pickAndSettle(/Tomek/);

    expect(api.put).toHaveBeenCalledWith("/api/projects/TP/tasks/t1", { assignee: "tomek" });
  });
});

/**
 * A personal agent runs only on a task its owner assigned to themselves, so the rail withholds one
 * from the picker anywhere else — which it can only do if it is told who is reading. The prop is
 * required, so dropping it from a call site is a `tsc` error; passing the WRONG thing is not, and a
 * rail that never matches the reader silently offers nobody their own agents anywhere.
 *
 * Both call sites, separately, and in both polarities: the note is the only visible difference, so
 * a test asserting it in one state alone would pass with a rail that always printed it.
 */
describe("TaskDetail, whether the rail knows who is reading", () => {
  const MINE = { _id: "ag9", name: "My own agent", scope: "user", description: "" };

  function serve(over: Record<string, unknown> = {}) {
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users")
        return Promise.resolve([{ _id: "u1", username: "owner", fullName: "Owner Name" }]);
      if (url === "/api/agents") return Promise.resolve([MINE]);
      if (url.startsWith("/api/agent")) return Promise.resolve([]);
      if (url.includes("/tasks/")) return Promise.resolve({ ...task, status: "todo", ...over });
      if (url.includes("/sprints")) return Promise.resolve([]);
      return Promise.resolve(project);
    });
  }

  const mine = { assignee: { _id: "u1", username: "owner", fullName: "Owner Name" } };
  const theirs = { assignee: { _id: "u2", username: "claude", fullName: "Claude Code" } };

  async function openSheet() {
    await act(async () => screen.getByRole("button", { name: "All Details" }).click());
    return screen.getByRole("dialog");
  }

  it("offers the reader their own agent on their own task, in the desktop rail", async () => {
    serve(mine);
    renderDetail();
    await loaded();

    expect(
      within(screen.getByRole("complementary")).queryByTestId("personal-agents-withheld")
    ).toBeNull();
  });

  it("withholds it on somebody else's task, in the desktop rail", async () => {
    serve(theirs);
    renderDetail();
    await loaded();

    expect(
      within(screen.getByRole("complementary")).queryByTestId("personal-agents-withheld")
    ).not.toBeNull();
  });

  it("offers it on their own task in the mobile sheet too", async () => {
    serve(mine);
    renderDetail();
    await loaded();

    expect(within(await openSheet()).queryByTestId("personal-agents-withheld")).toBeNull();
  });

  it("withholds it on somebody else's task in the mobile sheet too", async () => {
    serve(theirs);
    renderDetail();
    await loaded();

    expect(within(await openSheet()).queryByTestId("personal-agents-withheld")).not.toBeNull();
  });
});

/**
 * BP-400 code review. `users` now comes from the project-scoped roster, which deliberately omits
 * anybody who has since lost access — so a plain `.find()` against it resolves to nothing for such
 * a task, and the mobile chip printed "Unassigned" over a task the server has assigned. This is the
 * same defect the desktop rail was fixed for, one component over; assigneeToShow is what both now
 * ask, so the two cannot disagree.
 */
describe("TaskDetail, the mobile summary's assignee chip", () => {
  it("names an assignee the roster no longer carries, rather than reading as unassigned", async () => {
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
      if (url.startsWith("/api/agent")) return Promise.resolve([]);
      if (url.includes("/tasks/")) {
        return Promise.resolve({
          ...task,
          assignee: { _id: "u9", username: "kasia", fullName: "Kasia Nowak" },
        });
      }
      if (url.includes("/sprints")) return Promise.resolve([]);
      return Promise.resolve(project);
    });

    renderDetail();
    await loaded();

    const chip = await screen.findByTestId("mobile-assignee-chip");
    expect(chip.textContent).toContain("Kasia Nowak");
    expect(chip.textContent).not.toContain("Unassigned");
  });

  it("still reads unassigned when the task genuinely has nobody on it", async () => {
    renderDetail();
    await loaded();

    const chip = await screen.findByTestId("mobile-assignee-chip");
    expect(chip.textContent).toContain("Unassigned");
  });

});

/**
 * BP-565. The subtask form holds the create, so the dialog around it can only refuse what the form
 * tells it — the ninth and last of the `closeDisabled` wirings, and the one no test held.
 */
describe("TaskDetail, the subtask dialog while its create is in flight", () => {
  it("refuses Escape until the form says the write is over", async () => {
    renderDetail();
    await loaded();
    await act(async () => screen.getByRole("button", { name: "More actions" }).click());
    await act(async () => {
      within(screen.getByRole("listbox", { name: "More actions" }))
        .getByRole("option", { name: "Add Subtask" })
        .click();
    });
    const dialog = screen.getByRole("dialog", { name: /New Child of/ });

    await act(async () => {
      within(dialog).getByRole("button", { name: "stub: start the write" }).click();
    });
    expect(dialog.getAttribute("aria-busy")).toBe("true");
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      );
    });
    expect(screen.getByRole("dialog", { name: /New Child of/ })).toBe(dialog);

    await act(async () => {
      within(dialog).getByRole("button", { name: "stub: finish the write" }).click();
    });
    expect(dialog.getAttribute("aria-busy")).toBeNull();
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      );
    });
    expect(screen.queryByRole("dialog", { name: /New Child of/ })).toBeNull();
  });
});

describe("TaskDetail that cannot be read", () => {
  function failTaskWith(status: number) {
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
      if (url.startsWith("/api/agent")) return Promise.resolve([]);
      if (url.includes("/tasks/")) return Promise.reject(Object.assign(new Error("no"), { status }));
      if (url.includes("/sprints")) return Promise.resolve([]);
      return Promise.resolve(project);
    });
  }

  it.each([
    [403, "We couldn’t find this page. The link may have changed, or this page may not be available to you."],
    [404, "We couldn’t find this page. The link may have changed, or this page may not be available to you."],
  ])("names a %i instead of spinning, and offers no retry", async (status, text) => {
    failTaskWith(status);
    renderDetail();

    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("offers a way to close a refusal, since in the board's dialog nothing else closes it", async () => {
    failTaskWith(403);
    const onClose = vi.fn();
    renderDetail({ onClose });
    await screen.findByText("We couldn’t find this page. The link may have changed, or this page may not be available to you.");

    await act(async () => screen.getByRole("button", { name: "Close" }).click());

    expect(onClose).toHaveBeenCalled();
  });

  it("reads a malformed task address as a missing task", async () => {
    failTaskWith(400);
    renderDetail();

    expect(await screen.findByText("We couldn’t find this page. The link may have changed, or this page may not be available to you.")).toBeTruthy();
  });

  it("says an outage once, on the page, rather than again in a toast", async () => {
    toast.mockClear();
    failTaskWith(500);
    renderDetail();

    await screen.findByRole("button", { name: "Retry" });
    expect(toast).not.toHaveBeenCalled();
  });

  it("offers a retry after an outage, and it works", async () => {
    failTaskWith(500);
    renderDetail();
    const retry = await screen.findByRole("button", { name: "Retry" });

    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
      if (url.startsWith("/api/agent")) return Promise.resolve([]);
      if (url.includes("/tasks/")) return Promise.resolve(task);
      if (url.includes("/sprints")) return Promise.resolve([]);
      return Promise.resolve(project);
    });
    await act(async () => retry.click());

    await loaded();
  });
});

describe("TaskDetail when a save is refused", () => {
  const forbidden = () => Object.assign(new Error("Your role on this board does not let you edit this task."), { status: 403 });
  const taskReads = () => api.get.mock.calls.filter(([url]) => String(url).includes("/tasks/")).length;

  async function type(text: string) {
    const title = screen.getByLabelText("Task title") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(title, text);
      title.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("reads the task again and keeps the editor with the server's reason while the board still answers", async () => {
    api.put.mockRejectedValue(forbidden());
    renderDetail();
    await loaded();
    const before = taskReads();

    await type("Renamed");

    expect(await screen.findByText(/does not let you edit this task/, {}, { timeout: 3000 })).toBeTruthy();
    await waitFor(() => expect(taskReads()).toBeGreaterThan(before));
    expect(screen.getByLabelText("Task title")).toBeTruthy();
  });

  it("replaces the task with the refusal once the read that follows is refused too", async () => {
    api.put.mockRejectedValue(forbidden());
    renderDetail();
    await loaded();
    api.get.mockImplementation(() => Promise.reject(Object.assign(new Error("Forbidden"), { status: 403 })));

    await type("Renamed");

    expect(await screen.findByText("We couldn’t find this page. The link may have changed, or this page may not be available to you.", {}, { timeout: 3000 })).toBeTruthy();
    expect(screen.queryByLabelText("Task title")).toBeNull();
  });
});

describe("TaskDetail, a move the column's rules refuse (BP-1255)", () => {
  const refusal = () => Object.assign(new Error("TP-4 cannot move: no pull request is linked to it"), {
      status: 409,
      body: { ruleConflict: { column: { id: "in_progress", label: "In Progress" }, missing: [{ rule: "merged", reason: "no_pull_request", text: "no pull request is linked to it" }] } },
    });
  const moveIt = async () => {
    api.patch.mockRejectedValueOnce(refusal());
    await loaded();
    await act(async () => screen.getByRole("combobox", { name: "Status" }).click());
    await act(async () => screen.getByRole("option", { name: /In Progress/i }).click());
  };
  const as = (permissions: Iterable<string>) => {
    const base = api.get.getMockImplementation()!;
    api.get.mockImplementation((url: string) => (url === "/api/projects/TP" ? Promise.resolve({ ...project, permissions: [...permissions] }) : base(url)));
  };

  it("says what is missing, reads the history the refusal wrote, and moves it with a reason", async () => {
    renderDetail();
    await loaded();
    const key = () => Number(screen.getByTestId("activity-panel").dataset.historyKey);
    const reads = () => api.get.mock.calls.filter(([url]) => url === "/api/projects/TP/tasks/6").length;
    const before = key();
    const opened = reads();
    await moveIt();
    expect(reads()).toBe(opened + 1);

    expect(screen.getByRole("dialog", { name: "TP-6 Not Moved: 1 Thing Missing" }).textContent).toContain("No pull request");
    expect(toast).not.toHaveBeenCalledWith("Failed to update status", "error");
    expect(key()).toBeGreaterThan(before);

    api.patch.mockResolvedValueOnce({});
    vi.mocked(emitBoardRefresh).mockClear();
    fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Shipped by hand" } });
    await act(async () => screen.getByRole("button", { name: "Move Anyway" }).click());

    expect(api.patch).toHaveBeenLastCalledWith("/api/projects/TP/tasks/t1/status", { status: "in_progress", overrideReason: "Shipped by hand" });
    expect(emitBoardRefresh).toHaveBeenCalledWith("TP");
    expect(reads()).toBe(opened + 2);
  });

  describe("with an edit not saved yet", () => {
    const retitle = () => fireEvent.change(screen.getByRole("textbox", { name: "Task title" }), { target: { value: "Edited a moment ago" } });
    const choose = async () => {
      await act(async () => screen.getByRole("combobox", { name: "Status" }).click());
      await act(async () => screen.getByRole("option", { name: /In Progress/i }).click());
    };
    beforeEach(() => api.patch.mockReset().mockResolvedValue({}));

    it("saves it before the move, and waits for the answer", async () => {
      let answered = () => {};
      api.put.mockReturnValueOnce(new Promise<object>((resolve) => (answered = () => resolve({}))));
      renderDetail();
      await loaded();
      retitle();
      await choose();

      expect(api.put.mock.calls).toEqual([["/api/projects/TP/tasks/t1", { title: "Edited a moment ago" }]]);
      expect(api.patch).not.toHaveBeenCalled();
      await act(async () => answered());
      expect(api.patch.mock.calls).toEqual([["/api/projects/TP/tasks/t1/status", { status: "in_progress" }]]);
    });

    it("does not move the task when it cannot be saved, and says both", async () => {
      api.put.mockRejectedValueOnce(Object.assign(new Error("Title is required"), { status: 400 }));
      toast.mockClear();
      renderDetail();
      await loaded();
      retitle();
      await choose();

      expect(api.patch).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: /Title is required\. Retry/ })).toBeTruthy();
      expect(toast.mock.calls).toEqual([["TP-6 not moved: your changes are not saved", "error"]]);
    });

    it("says so after the task is closed too", async () => {
      api.put.mockRejectedValue(new Error("offline"));
      toast.mockClear();
      const { unmount } = renderDetail();
      await loaded();
      retitle();
      await act(async () => screen.getByRole("combobox", { name: "Status" }).click());
      await act(async () => {
        screen.getByRole("option", { name: /In Progress/i }).click();
        unmount();
      });
      await waitFor(() => expect(toast.mock.calls).toEqual([["TP-6 not moved: your changes are not saved", "error"]]));
      expect(api.patch).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["owner", "true", 1],
    ["member", "false", 0],
  ] as const)("lets the %s past the rules here, on a linked task and on a new child: %s", async (role, linked, fields) => {
    as(PRESET_ROLES[role]);
    renderDetail();
    await moveIt();

    expect(screen.getByRole("dialog", { name: "TP-6 Not Moved: 1 Thing Missing" })).toBeTruthy();
    expect(screen.queryAllByLabelText("Reason")).toHaveLength(fields);
    expect(screen.getByTestId("task-links").dataset.mayOverride).toBe(linked);

    await act(async () => screen.getByRole("button", { name: fields ? "Cancel" : "Close" }).click());
    await act(async () => screen.getByRole("button", { name: "More actions" }).click());
    await act(async () => screen.getByRole("option", { name: "Add Subtask" }).click());
    expect(screen.getByTestId("task-form").dataset.mayOverride).toBe(linked);
  });
});

describe("TaskDetail when a status change is refused", () => {
  it("replaces the task with the refusal once the board itself refuses the read", async () => {
    api.patch.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403 }));
    renderDetail();
    await loaded();
    api.get.mockImplementation(() => Promise.reject(Object.assign(new Error("Forbidden"), { status: 403 })));

    await act(async () => screen.getByRole("combobox", { name: "Status" }).click());
    await act(async () => screen.getByRole("option", { name: /In Progress/i }).click());

    expect(await screen.findByText("We couldn’t find this page. The link may have changed, or this page may not be available to you.")).toBeTruthy();
  });
});

describe("TaskDetail when the task is deleted while being edited", () => {
  it("keeps the editor, so what was typed can still be copied", async () => {
    api.put.mockRejectedValue(Object.assign(new Error("Task not found"), { status: 404 }));
    renderDetail();
    await loaded();

    const title = screen.getByLabelText("Task title") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(title, "Typed a lot");
      title.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(await screen.findByText(/Task not found/, {}, { timeout: 3000 })).toBeTruthy();
    expect((screen.getByLabelText("Task title") as HTMLTextAreaElement).value).toBe("Typed a lot");
  });
});

describe("TaskDetail when a save's value is refused", () => {
  it("keeps the task on screen and says what was wrong with the value", async () => {
    api.put.mockRejectedValue(Object.assign(new Error("Title is required"), { status: 400 }));
    renderDetail();
    await loaded();

    const title = screen.getByLabelText("Task title") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(title, " ");
      title.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(await screen.findByText(/Title is required/, {}, { timeout: 3000 })).toBeTruthy();
    expect(screen.getByLabelText("Task title")).toBeTruthy();
  });
});

describe("TaskDetail telling the history panel it wrote there", () => {
  const key = () => Number(screen.getByTestId("activity-panel").dataset.historyKey);

  it("after a comment posted from the phone bar", async () => {
    renderDetail();
    await loaded();
    const before = key();

    await act(async () => screen.getByRole("button", { name: "stub: post from the phone bar" }).click());

    expect(key()).toBeGreaterThan(before);
  });

  it("after a child task is added", async () => {
    renderDetail();
    await loaded();
    const before = key();

    await act(async () => screen.getByRole("button", { name: "More actions" }).click());
    await act(async () => within(screen.getByRole("listbox", { name: "More actions" })).getByRole("option", { name: "Add Subtask" }).click());
    await act(async () => screen.getByRole("button", { name: "stub: saved" }).click());

    expect(key()).toBeGreaterThan(before);
  });
});

describe("TaskDetail, the browser tab's title", () => {
  beforeEach(() => {
    document.title = APP_NAME;
  });

  it("names the task by its key and title once it has loaded", async () => {
    renderDetail();
    await loaded();
    await waitFor(() => expect(document.title).toBe(`TP-6 Recurring one | ${APP_NAME}`));
  });

  it("follows the title as it is edited", async () => {
    renderDetail();
    await loaded();
    fireEvent.change(screen.getByLabelText("Task title"), { target: { value: "Renamed on the page" } });
    await waitFor(() => expect(document.title).toBe(`TP-6 Renamed on the page | ${APP_NAME}`));
  });

  it("uses the neutral missing-page title for a task that could not be read", async () => {
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
      if (url.startsWith("/api/agent")) return Promise.resolve([]);
      if (url.includes("/tasks/")) return Promise.reject(Object.assign(new Error("no"), { status: 404 }));
      if (url.includes("/sprints")) return Promise.resolve([]);
      return Promise.resolve(project);
    });
    renderDetail();
    await screen.findByText("We couldn’t find this page. The link may have changed, or this page may not be available to you.");
    await waitFor(() => expect(document.title).toBe(`Page Not Found | ${APP_NAME}`));
  });

  it("gives the tab back to the board beneath it when it closes", async () => {
    function Board() {
      useDocumentTitle(`Test Project (1 todo) | ${APP_NAME}`);
      return null;
    }
    const view = render(<Board />);
    const detail = renderDetail();
    await loaded();
    await waitFor(() => expect(document.title).toBe(`TP-6 Recurring one | ${APP_NAME}`));

    detail.unmount();
    expect(document.title).toBe(`Test Project (1 todo) | ${APP_NAME}`);

    view.unmount();
    expect(document.title).toBe(APP_NAME);
  });
});

describe("TaskDetail, the agent list the rail offers from", () => {
  const carrying = { ...task, agent: { _id: "ag1", name: "Board default" } };
  const BOARD_AGENT = { _id: "ag1", name: "Board default", scope: "project", projectId: "p1", description: "" };

  function serve(agents: () => Promise<unknown>) {
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users") return Promise.resolve([]);
      if (url === "/api/agents") return agents();
      if (url.startsWith("/api/agent")) return Promise.resolve([]);
      if (url.includes("/tasks/")) return Promise.resolve(carrying);
      if (url.includes("/sprints")) return Promise.resolve([]);
      return Promise.resolve(project);
    });
  }
  const rail = () => within(screen.getByRole("complementary"));

  it("claims nothing about the task's agent while the list is on its way", async () => {
    serve(() => new Promise(() => {}));
    renderDetail();
    await loaded();

    expect(rail().queryByText(/Not yours to choose/)).toBeNull();
    expect(rail().getByTestId("agent-unread").textContent).toBe("Board default");
  });

  it("says the list could not be loaded, keeps saying so while a retry runs, and an answer brings the picker back", async () => {
    let answer: () => Promise<unknown> = () => Promise.reject(new Error("down"));
    serve(() => answer());
    renderDetail();
    await loaded();

    const alert = await waitFor(() => rail().getByTestId("agents-unread"));
    expect(rail().queryByText(/Not yours to choose/)).toBeNull();

    let release!: () => void;
    answer = () => new Promise((resolve) => (release = () => resolve([BOARD_AGENT])));
    await act(async () => within(alert).getByRole("button", { name: "Retry" }).click());

    const retrying = within(rail().getByTestId("agents-unread")).getByRole("button");
    expect(retrying.textContent).toBe("Retrying…");
    expect((retrying as HTMLButtonElement).disabled).toBe(true);

    await act(async () => release());
    await waitFor(() => expect(rail().getByRole("combobox", { name: "Agent" }).textContent).toContain("Board default"));
    expect(rail().queryByTestId("agents-unread")).toBeNull();
  });
});

describe("taking a task back from an agent session (BP-1281)", () => {
  const held = {
    ...task,
    status: "doing",
    hold: { user: { username: "maya", fullName: "Maya Stone" }, client: "Claude Code", session: "4f2a", since: "2027-01-02T10:00:00.000Z", renewedAt: "2027-01-02T10:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z", quiet: false },
  };
  const serveHeld = (permissions: string[]) =>
    api.get.mockImplementation((url: string) => {
      if (url === "/api/projects/TP/assignable-users" || url.startsWith("/api/agent") || url.includes("/sprints")) return Promise.resolve([]);
      if (url.includes("/tasks/")) return Promise.resolve(held);
      return Promise.resolve({ ...project, canAdmin: false, permissions });
    });

  it.each([
    [["project.read", "task.edit", "task.move"], true],
    [["project.read", "task.edit"], false],
    [["project.read", "task.move"], false],
  ])("is offered with %j: %s", async (permissions, offered) => {
    serveHeld(permissions);
    renderDetail();
    await loaded();
    expect(screen.getByText("Maya Stone")).toBeTruthy();
    expect(!!screen.queryByRole("button", { name: "Take It Back" })).toBe(offered);
  });

  it("reads the task and its history again, and tells the board", async () => {
    serveHeld(["project.read", "task.edit", "task.move"]);
    renderDetail();
    await loaded();
    const history = screen.getByTestId("activity-panel").getAttribute("data-history-key");
    const reads = api.get.mock.calls.length;
    api.del.mockResolvedValue({});
    fireEvent.click(screen.getByRole("button", { name: "Take It Back" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Take It Back" }));
    await waitFor(() => expect(screen.getByTestId("activity-panel").getAttribute("data-history-key")).not.toBe(history));
    expect(api.get.mock.calls.length).toBeGreaterThan(reads);
    expect(emitBoardRefresh).toHaveBeenCalledWith("TP");
  });
});

describe("TaskDetail and the run's journal (BP-1288)", () => {
  const asked = () => api.get.mock.calls.filter(([url]) => String(url).includes("/journal")).length;
  async function open(taskOver: Record<string, unknown>, worker: Record<string, unknown> | undefined = { enabled: true }) {
    api.get.mockClear();
    api.get.mockImplementation((url: string) => {
      if (url.includes("/journal")) return Promise.resolve({ runningSince: null, startedAt: null, entries: [] });
      if (url.includes("/assignable-users") || url.startsWith("/api/agent") || url.includes("/sprints")) return Promise.resolve([]);
      return Promise.resolve(url.includes("/tasks/") ? { ...task, ...taskOver } : { ...project, worker });
    });
    renderDetail();
    await loaded();
    await act(async () => {});
    const times = asked();
    cleanup();
    return times;
  }

  it("looks for a run only where a machine may begin one", async () => {
    expect(await open({ agent: "ag1" })).toBe(1);
    expect(await open({ agent: null })).toBe(0);
    expect(await open({ agent: "ag1", status: "planned" })).toBe(0);
    expect(await open({ agent: "ag1", archivedAt: "2026-08-02T00:00:00Z" })).toBe(0);
    expect(await open({ agent: "ag1" }, { enabled: false })).toBe(0);
    expect(await open({ agent: "ag1" }, { enabled: true, lockedByInstance: true })).toBe(0);
  });

  it("keeps the last run's journal on the page", async () => {
    await open({ lastRunJournal: "2027-01-02T10:00:00.000Z" });
    renderDetail();
    expect(await screen.findByRole("button", { name: "Show Journal" })).toBeTruthy();
  });
});
