// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, act } from "@testing-library/react";
import { TaskCard } from "./TaskCard";
import { ApiTask, ApiProjectCategory } from "@/types";
import { pinTimezone } from "@/lib/testing/pin-timezone";
import { avatarColorIndex } from "@/lib/avatar-color";

const task = {
  _id: "t1",
  taskNumber: 7,
  title: "A task",
  status: "todo",
  priority: "medium",
  category: "bug",
  createdAt: "2026-08-01T00:00:00Z",
  updatedAt: "2026-08-01T00:00:00Z",
} as ApiTask;

function renderCard(over: Partial<React.ComponentProps<typeof TaskCard>> = {}) {
  render(<TaskCard task={task} projectKey="TP" onClick={() => {}} {...over} />);
  return screen.getByRole("link");
}

async function click(el: Element, init: MouseEventInit = {}) {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
  await act(async () => {
    el.dispatchEvent(event);
  });
  return event;
}

async function press(el: Element, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await act(async () => {
    el.dispatchEvent(event);
  });
  return event;
}

async function dragStart(el: Element) {
  const payload = new Map<string, string>();
  const event = new Event("dragstart", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", {
    value: { setData: (type: string, value: string) => payload.set(type, value), effectAllowed: "" },
  });
  await act(async () => {
    el.dispatchEvent(event);
  });
  return payload;
}

async function mouseDown(el: Element, init: MouseEventInit = {}) {
  const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, ...init });
  await act(async () => {
    el.dispatchEvent(event);
  });
  return event;
}

async function auxClick(el: Element, init: MouseEventInit = {}) {
  const event = new MouseEvent("auxclick", { bubbles: true, cancelable: true, ...init });
  await act(async () => {
    el.dispatchEvent(event);
  });
  return event;
}

// React runs every delegated handler from one listener on the node it was rooted
// at. Under the App Router that node is `document` — exactly where the board page
// registers its own keydown listener — so a listener added here reproduces the
// same-node collision that stopPropagation cannot resolve.
function reactRoot(el: Element): Element {
  for (let node: Element | null = el; node; node = node.parentElement) {
    if (Object.keys(node).some((k) => k.startsWith("__reactContainer"))) return node;
  }
  throw new Error("no React root container above the card — delegation topology changed");
}

afterEach(cleanup);

describe("TaskCard as a link", () => {
  it("points at the task page so it is tabbable and previewable", () => {
    const card = renderCard();
    expect(card.getAttribute("href")).toBe("/projects/TP/tasks/7");
    expect(card.hasAttribute("tabindex")).toBe(false);
  });

  it("opens the task on a plain click without navigating twice", async () => {
    const onClick = vi.fn();
    const card = renderCard({ onClick });
    const event = await click(card);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("opens the task on Enter", async () => {
    const onClick = vi.fn();
    const card = renderCard({ onClick });
    const event = await press(card, "Enter");
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("opens the task on Space", async () => {
    const onClick = vi.fn();
    const card = renderCard({ onClick });
    const event = await press(card, " ");
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("keeps Enter away from the board's own handler on the delegation node", async () => {
    const card = renderCard();
    const boardHandler = vi.fn();
    const root = reactRoot(card);
    root.addEventListener("keydown", boardHandler);
    await press(card, "Enter");
    root.removeEventListener("keydown", boardHandler);
    expect(boardHandler).not.toHaveBeenCalled();
  });

  it("ignores other keys", async () => {
    const onClick = vi.fn();
    const card = renderCard({ onClick });
    const event = await press(card, "a");
    expect(onClick).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });
});

describe("TaskCard, opening in a new tab", () => {
  it("leaves cmd+click to the browser", async () => {
    const onClick = vi.fn();
    const onSelect = vi.fn();
    const card = renderCard({ onClick, onSelect });
    const event = await click(card, { metaKey: true });
    expect(onClick).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("leaves ctrl+click to the browser", async () => {
    const onClick = vi.fn();
    const onSelect = vi.fn();
    const card = renderCard({ onClick, onSelect });
    const event = await click(card, { ctrlKey: true });
    expect(onClick).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  // A middle press fires mousedown then auxclick, never click, so the card must
  // leave both alone for the browser's own open-in-new-tab to survive
  it("leaves middle-click to the browser", async () => {
    const onClick = vi.fn();
    const onSelect = vi.fn();
    const card = renderCard({ onClick, onSelect });
    const down = await mouseDown(card, { button: 1 });
    const aux = await auxClick(card, { button: 1 });
    expect(down.defaultPrevented).toBe(false);
    expect(aux.defaultPrevented).toBe(false);
    expect(onClick).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("TaskCard selection", () => {
  it("toggles selection on shift+click instead of opening a window", async () => {
    const onClick = vi.fn();
    const onSelect = vi.fn();
    const card = renderCard({ onClick, onSelect });
    const event = await click(card, { shiftKey: true });
    expect(onSelect).toHaveBeenCalledWith("t1");
    expect(onClick).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });

  it("toggles selection on shift+Enter", async () => {
    const onClick = vi.fn();
    const onSelect = vi.fn();
    const card = renderCard({ onClick, onSelect });
    await press(card, "Enter", { shiftKey: true });
    expect(onSelect).toHaveBeenCalledWith("t1");
    expect(onClick).not.toHaveBeenCalled();
  });

  it("selects on a plain click while selection mode is on", async () => {
    const onClick = vi.fn();
    const onSelect = vi.fn();
    const card = renderCard({ onClick, onSelect, selectionActive: true });
    await click(card);
    expect(onSelect).toHaveBeenCalledWith("t1");
    expect(onClick).not.toHaveBeenCalled();
  });

  it("keeps the checkbox outside the link so the card stays a valid link", async () => {
    const onSelect = vi.fn();
    renderCard({ onSelect, selectionActive: true });
    const checkbox = screen.getByRole("button", { name: "Select TP-7" });
    expect(checkbox.closest("a")).toBeNull();
    await click(checkbox);
    expect(onSelect).toHaveBeenCalledWith("t1");
  });

  it("announces whether the card is selected, not just the checkbox name", () => {
    renderCard({ onSelect: vi.fn(), selectionActive: true });
    expect(screen.getByRole("button", { name: "Select TP-7", pressed: false })).toBeTruthy();
    cleanup();
    renderCard({ onSelect: vi.fn(), selected: true });
    expect(screen.getByRole("button", { name: "Select TP-7", pressed: true })).toBeTruthy();
  });
});

describe("TaskCard copy link", () => {
  it("keeps the copy button outside the link so the card stays a valid link", () => {
    renderCard();
    const copy = screen.getByRole("button", { name: "Copy link to TP-7" });
    expect(copy.closest("a")).toBeNull();
  });

  // The corner is set on the wrapper: Tailwind orders `relative` after `absolute`, so a
  // position passed to the button itself loses to the one it carries for its touch target
  it("clears the checkbox's corner rather than sitting under it", () => {
    const corner = () =>
      screen.getByRole("button", { name: "Copy link to TP-7" }).parentElement!.className.split(/\s+/);
    renderCard({ onSelect: vi.fn(), selectionActive: true });
    expect(corner()).toContain("absolute");
    expect(corner()).toEqual(expect.arrayContaining(["right-13", "sm:right-9"]));
    cleanup();
    renderCard();
    expect(corner()).toContain("absolute");
    expect(corner()).toContain("right-2");
  });
});

describe("TaskCard drag", () => {
  it("still hands the task id to the column", async () => {
    const card = renderCard();
    const payload = await dragStart(card);
    expect(payload.get("text/plain")).toBe("t1");
  });

  it("does not open the task on the click that can follow a drag", async () => {
    const onClick = vi.fn();
    const card = renderCard({ onClick });
    await mouseDown(card);
    await dragStart(card);
    const event = await click(card);
    expect(onClick).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });

  it("opens again on the next press after a drag", async () => {
    const onClick = vi.fn();
    const card = renderCard({ onClick });
    await dragStart(card);
    await click(card);
    await mouseDown(card);
    await click(card);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("TaskCard execution state", () => {
  // Server-measured ages: asOf is when the payload was serialised, phaseAt the last report
  const asOf = "2026-08-01T12:00:00Z";
  const secondsAgo = (s: number) => new Date(Date.parse(asOf) - s * 1000).toISOString();

  const withRun = (execution: Record<string, unknown>) =>
    ({ ...task, execution: { asOf, ...execution } }) as ApiTask;

  const running = withRun({
    workerName: "mac-mini",
    phase: "agent",
    phaseAt: secondsAgo(30),
  });

  it("marks a card whose task a worker is running", () => {
    const card = renderCard({ task: running });
    expect(card.className).toContain("task-running");
    expect(screen.getByTestId("card-run-live")).toBeTruthy();
    expect(screen.getByText("agent")).toBeTruthy();
  });

  it("names the worker and phase without opening the task", () => {
    renderCard({ task: running });
    expect(screen.getByTestId("card-run-live").getAttribute("title")).toBe(
      "Being executed: mac-mini · agent"
    );
  });

  it.each([
    [true, "card-run-quiet"],
    [false, "card-run-live"],
  ])("takes the server's word for it when the row says quiet: %s", (quiet, shown) => {
    renderCard({ task: withRun({ workerId: "w1", phase: "agent", startedAt: secondsAgo(3600), quiet }) });
    expect(screen.getByTestId(shown)).toBeTruthy();
  });

  // A worker that has claimed but not yet reported still holds the task
  it("shows a claimed run that has not reported a phase yet", () => {
    renderCard({ task: withRun({ workerId: "w1" }) });
    expect(screen.getByText("starting")).toBeTruthy();
    expect(screen.getByTestId("card-run-live")).toBeTruthy();
  });

  it("says nothing when no run holds the task", () => {
    const card = renderCard();
    expect(card.className).not.toContain("task-running");
    expect(screen.queryByTestId("card-run-live")).toBeNull();
    expect(screen.queryByTestId("card-run-quiet")).toBeNull();
  });

  // The run holds the task for up to two hours; a worker that died mid-run keeps its runId
  // that whole time, so elapsed silence — not the field's presence — decides "live"
  it("stops calling a run live once the worker goes quiet", () => {
    const card = renderCard({
      task: withRun({ workerName: "mac-mini", phase: "agent", phaseAt: secondsAgo(20 * 60) }),
    });
    expect(screen.queryByTestId("card-run-live")).toBeNull();
    expect(screen.getByTestId("card-run-quiet")).toBeTruthy();
    expect(card.className).toContain("run-quiet");
    expect(screen.getByTestId("card-run-quiet").getAttribute("title")).toBe(
      "No sign of life: mac-mini · agent"
    );
  });

  it("still calls a run live just under the quiet threshold", () => {
    renderCard({ task: withRun({ phase: "agent", phaseAt: secondsAgo(4 * 60) }) });
    expect(screen.getByTestId("card-run-live")).toBeTruthy();
  });

  it("treats a freshly claimed run as live before its first report", () => {
    renderCard({ task: withRun({ workerId: "w1", phaseAt: null, startedAt: secondsAgo(30) }) });
    expect(screen.getByTestId("card-run-live")).toBeTruthy();
  });

  // Phase events are fire-and-forget, so a worker can claim a task and die before reporting.
  // Measuring silence from the claim is what stops the card lying for the whole lease.
  it("calls a claimed run quiet when it never reported and the claim is old", () => {
    renderCard({ task: withRun({ workerId: "w1", phaseAt: null, startedAt: secondsAgo(30 * 60) }) });
    expect(screen.getByTestId("card-run-quiet")).toBeTruthy();
    expect(screen.queryByTestId("card-run-live")).toBeNull();
  });

  // Asserts the class list only. The cascade — whether the run outline lets `border-primary`
  // and `.cat-card` survive — is what actually broke once, and happy-dom loads no stylesheet,
  // so nothing here can catch a repeat. Kept because losing a class from the list is its own
  // regression; deliberately NOT named as if it guarded the cascade.
  it("emits the run class alongside the selected and category classes", () => {
    const selectedCard = renderCard({ task: running, selected: true });
    expect(selectedCard.className).toContain("task-running");
    expect(selectedCard.className).toContain("border-primary");
    cleanup();

    const tintedCard = renderCard({
      task: running,
      projectCategories: [{ name: "bug", color: "#ff0000" }] as unknown as ApiProjectCategory[],
    });
    expect(tintedCard.className).toContain("task-running");
    expect(tintedCard.className).toContain("cat-card");
  });
});

describe("TaskCard context menu", () => {
  it("opens the app menu and suppresses the browser's own", async () => {
    const onContextMenu = vi.fn();
    const card = renderCard({ onContextMenu });
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 9 });
    await act(async () => {
      card.dispatchEvent(event);
    });
    expect(onContextMenu).toHaveBeenCalledWith("t1", 5, 9);
    expect(event.defaultPrevented).toBe(true);
  });

  // A read-only board withholds onContextMenu entirely (rather than passing a no-op), so a
  // card offers no app menu — but it must not also swallow the browser's own (open in new
  // tab, copy link) by preventing default with nothing to show in its place.
  it("leaves the browser's own menu alone when no handler is given", async () => {
    const card = renderCard();
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    await act(async () => {
      card.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
  });
});

/**
 * The parent on a card. The link is stored on the parent's document, so the card is told about it
 * by the list route rather than deriving it — which is why the absent case matters as much as the
 * present one: every card rendered from anywhere else has no `parent` at all.
 */
describe("the parent a card belongs to", () => {
  const parent = { _id: "p1", taskNumber: 644, title: "Epic: Phase 1", status: "todo" } as const;

  it("names the parent by key and title, above the card's own title", () => {
    renderCard({ task: { ...task, parent } as ApiTask });

    const crumb = screen.getByTestId("card-parent");
    expect(crumb.textContent).toBe("Parent TP-644·Epic: Phase 1");
    expect(crumb.getAttribute("title")).toBe("Parent: TP-644 Epic: Phase 1");
    const heading = screen.getByRole("heading", { level: 3 });
    expect(crumb.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("marks the parent's title to be cut rather than wrapped", () => {
    renderCard({ task: { ...task, parent: { ...parent, title: "x".repeat(300) } } as ApiTask });

    const title = screen.getByText("x".repeat(300));
    expect(title.className).toContain("truncate");
    expect(title.className).toContain("min-w-0");
  });

  it("takes the key from the board it is rendered on, not from the parent", () => {
    renderCard({ task: { ...task, parent } as ApiTask, projectKey: "IB" });

    expect(screen.getByTestId("card-parent").getAttribute("title")).toBe("Parent: IB-644 Epic: Phase 1");
  });

  it("says nothing when the task has no parent, and draws no empty row", () => {
    const { container } = render(
      <TaskCard task={task} projectKey="TP" onClick={() => {}} />
    );

    expect(screen.queryByTestId("card-parent")).toBeNull();
    expect(screen.queryByText(/^Blocked \(/)).toBeNull();
    expect(screen.queryByText(/^Relates \(/)).toBeNull();
    const rows = [...container.querySelectorAll("div.mb-2.flex.flex-wrap.gap-1")];
    expect(rows.filter((row) => row.children.length === 0)).toEqual([]);
  });

  it("leaves the relations row out when the parent is the only link", () => {
    const { container } = render(
      <TaskCard task={{ ...task, parent } as ApiTask} projectKey="TP" onClick={() => {}} />
    );

    const rows = [...container.querySelectorAll("div.mb-2.flex.flex-wrap.gap-1")];
    expect(rows.filter((row) => row.children.length === 0)).toEqual([]);
    expect(screen.queryByText(/^Parent TP-/)).toBeNull();
  });

  it("stands beside the counted chips rather than replacing them", () => {
    renderCard({
      task: {
        ...task,
        parent,
        blockedBy: [{ _id: "b1", taskNumber: 2, title: "x", status: "todo" }],
        relations: [
          { type: "relates", task: { _id: "r1", taskNumber: 3, title: "y", status: "todo" } },
        ],
      } as ApiTask,
    });

    expect(screen.getByTestId("card-parent")).toBeTruthy();
    expect(screen.getByText("Blocked (1)")).toBeTruthy();
    expect(screen.getByText("Relates (1)")).toBeTruthy();
  });
});

describe.each([
  ["America/Los_Angeles", 420],
  ["Asia/Tokyo", -540],
])("TaskCard due date, read in %s", (zone, offset) => {
  pinTimezone(zone);
  afterEach(() => vi.useRealTimers());

  const due = { ...task, dueDate: "2026-10-15T00:00:00.000Z" } as ApiTask;
  const dueChip = (at: Date) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at);
    expect(at.getTimezoneOffset(), "the timezone did not actually change").toBe(offset);
    renderCard({ task: due });
    return screen.getByTestId("task-card-due");
  };

  it("shows the day that was picked", () => {
    expect(dueChip(new Date(2026, 9, 10, 12)).textContent).toBe("Oct 15");
  });

  it("is due, not overdue, all through the day itself", () => {
    const chip = dueChip(new Date(2026, 9, 15, 23, 30));
    expect(chip.className).toContain("text-warning");
    expect(chip.className).not.toContain("text-danger");
  });

  it("turns overdue the moment the next day starts", () => {
    expect(dueChip(new Date(2026, 9, 16, 0, 30)).className).toContain("text-danger");
  });

  it("warns two calendar days ahead and not three", () => {
    expect(dueChip(new Date(2026, 9, 13, 0, 30)).className).toContain("text-warning");
    cleanup();
    expect(dueChip(new Date(2026, 9, 12, 23, 30)).className).toContain("text-text-muted");
  });
});

describe("TaskCard due date, read in a German reader's locale", () => {
  afterEach(() => vi.restoreAllMocks());

  it("formats the day the reader's way rather than a fixed locale's", () => {
    const toLocaleDateString = Date.prototype.toLocaleDateString;
    vi.spyOn(Date.prototype, "toLocaleDateString").mockImplementation(function (
      this: Date,
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      return toLocaleDateString.call(this, locales ?? "de-DE", options);
    });
    renderCard({ task: { ...task, dueDate: "2026-10-15T00:00:00.000Z" } as ApiTask });
    expect(screen.getByTestId("task-card-due").textContent).toBe("15. Okt.");
  });
});

describe("TaskCard with a due date that is not a date", () => {
  it("draws no due chip rather than an empty or invalid one", () => {
    renderCard({ task: { ...task, dueDate: "not a date" } as ApiTask });
    expect(screen.getByRole("link").textContent).toContain("A task");
    expect(screen.queryByTestId("task-card-due")).toBeNull();
  });

  // The control: a real day does draw it
  it("draws the chip for a real day", () => {
    renderCard({ task: { ...task, dueDate: "2026-10-15T00:00:00.000Z" } as ApiTask });
    expect(screen.getByTestId("task-card-due")).toBeTruthy();
  });
});

describe("TaskCard and an archived task", () => {
  it("marks it, so it cannot pass for a live one when archived tasks are shown", () => {
    renderCard({ task: { ...task, archivedAt: "2026-10-05T10:00:00.000Z" } as ApiTask });

    expect(screen.getByTestId("card-archived").textContent).toBe("Archived");
  });

  it("is set apart by its border and colour, not by fading the whole card under the chip and title", () => {
    renderCard({ task: { ...task, archivedAt: "2026-10-05T10:00:00.000Z" } as ApiTask });

    const card = screen.getByTestId("card-archived").closest("a")!;
    expect(card.className).not.toContain("opacity-");
    expect(card.className).toContain("border-dashed");
    expect(screen.getByRole("heading", { name: task.title }).className).toContain("text-text-muted");
  });

  it("marks nothing on a task nobody archived", () => {
    renderCard();

    expect(screen.queryByTestId("card-archived")).toBeNull();
  });
});

describe("TaskCard on an epic", () => {
  const epic = { ...task, progress: { total: 4, done: 1, byStatus: { done: 1, todo: 3 } } } as ApiTask;

  it("says how many of its children are done, and draws the bar to match", () => {
    renderCard({ task: epic });

    expect(screen.getByText("1 of 4 done")).toBeTruthy();
    const bar = screen.getByRole("progressbar", { name: "Children done" });
    expect(bar.getAttribute("aria-valuenow")).toBe("1");
    expect(bar.getAttribute("aria-valuemax")).toBe("4");
    expect((bar.firstElementChild as HTMLElement).style.width).toBe("25%");
  });

  it("draws a full bar once every child is done", () => {
    renderCard({ task: { ...epic, progress: { total: 2, done: 2, byStatus: { done: 2 } } } as ApiTask });

    expect(screen.getByText("2 of 2 done")).toBeTruthy();
    expect((screen.getByRole("progressbar").firstElementChild as HTMLElement).style.width).toBe("100%");
  });

  // The control: a task with children is the only one that gets the bar
  it("draws nothing on a task without children, nor on one that is only somebody's child", () => {
    renderCard();
    expect(screen.queryByTestId("epic-progress")).toBeNull();
    cleanup();

    renderCard({ task: { ...task, parent: { _id: "e", taskNumber: 1, title: "Epic", status: "todo" } } as ApiTask });
    expect(screen.queryByTestId("epic-progress")).toBeNull();
  });

  it("keeps its checklist bar apart from the epic's", () => {
    renderCard({ task: { ...epic, checklist: [{ _id: "c", text: "x", done: true }] } as ApiTask });

    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
    expect(screen.getByText("1/1")).toBeTruthy();
    expect(screen.getByText("1 of 4 done")).toBeTruthy();
  });
});

describe("TaskCard assignee colour", () => {
  const withAssignee = (username: string, fullName: string) =>
    ({ ...task, assignee: { _id: "u1", username, fullName } }) as unknown as ApiTask;

  it("colours the initial by the assignee's username", () => {
    renderCard({ task: withAssignee("rafal", "Rafal Podles") });
    expect(screen.getByText("R").getAttribute("style")).toContain(
      `var(--avatar-${avatarColorIndex("rafal")})`
    );
  });
});

describe("TaskCard pull requests", () => {
  it("names the ones it has no room for as their own site writes them", () => {
    const link = (number: number, provider: "github" | "gitlab") => ({ _id: `${number}`, provider, number, title: `Change ${number}`, state: "open", url: `https://git.example/${number}` });
    renderCard({ task: { ...task, linkedPRs: [link(1, "github"), link(2, "github"), link(3, "github"), link(4, "gitlab"), link(5, "github")] } as ApiTask });

    expect(screen.getByText("+2").parentElement?.title).toBe("!4 Change 4, #5 Change 5");
    expect(screen.getByText("and 2 more pull requests")).toBeTruthy();
  });
});
