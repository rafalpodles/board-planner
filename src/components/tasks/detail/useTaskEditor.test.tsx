// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, act, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { useTaskEditor } from "./useTaskEditor";
import { ApiTask } from "@/types";
import { applyFieldChanges, type FieldChanges } from "@/lib/custom-fields";

const { api } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn() },
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/lib/board-refresh", () => ({ emitBoardRefresh: vi.fn() }));

const baseTask = {
  _id: "t1",
  taskNumber: 6,
  title: "Recurring one",
  description: "",
  status: "todo",
  priority: "high",
  difficulty: "L",
  category: "idea",
  component: "",
  assignee: null,
  dueDate: null,
  labels: [],
  checklist: [],
  customFieldValues: {},
  recurrence: null,
  sprint: null,
} as unknown as ApiTask;

function Harness({ task }: { task: ApiTask }) {
  const { draft, set, autoSaveState, autoSaveError, retry, savedCount } = useTaskEditor("p1", task);
  return (
    <div>
      <input
        aria-label="title"
        value={draft.title}
        onChange={(e) => set("title", e.target.value)}
      />
      <span data-testid="state">{autoSaveState}</span>
      <span data-testid="saved-count">{savedCount}</span>
      <span data-testid="error">{autoSaveError ?? ""}</span>
      <span data-testid="priority">{draft.priority}</span>
      <button onClick={() => set("priority", "low")}>lower priority</button>
      <button onClick={retry}>retry</button>
    </div>
  );
}

function titleField() {
  return screen.getByLabelText("title") as HTMLInputElement;
}

function type(field: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value"
  )!.set!;
  setter.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  api.put.mockReset();
  api.put.mockResolvedValue({});
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("useTaskEditor", () => {
  it("waits out the debounce, then sends the edited field alone", async () => {
    render(<Harness task={baseTask} />);

    await act(async () => type(titleField(), "Recurring one ZZ"));
    expect(api.put).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(700);
    });

    await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("saved"));
    expect(api.put).toHaveBeenCalledWith("/api/projects/p1/tasks/t1", {
      title: "Recurring one ZZ",
    });
  });

  // The debounce cleanup also runs on unmount, so closing inside the window used
  // to drop the edit silently
  it("flushes a pending edit when the view goes away inside the debounce window", async () => {
    const { unmount } = render(<Harness task={baseTask} />);

    await act(async () => type(titleField(), "Closed too fast"));
    expect(api.put).not.toHaveBeenCalled();

    await act(async () => unmount());

    expect(api.put).toHaveBeenCalledWith("/api/projects/p1/tasks/t1", {
      title: "Closed too fast",
    });
  });

  it("sends nothing on unmount when nothing was edited", async () => {
    const { unmount } = render(<Harness task={baseTask} />);
    await act(async () => unmount());
    expect(api.put).not.toHaveBeenCalled();
  });

  it("counts each accepted save, and only accepted ones", async () => {
    render(<Harness task={baseTask} />);
    expect(screen.getByTestId("saved-count").textContent).toBe("0");

    await act(async () => type(titleField(), "First"));
    await act(async () => {
      vi.advanceTimersByTime(700);
    });
    await waitFor(() => expect(screen.getByTestId("saved-count").textContent).toBe("1"));

    await act(async () => type(titleField(), "Second"));
    await act(async () => {
      vi.advanceTimersByTime(700);
    });
    await waitFor(() => expect(screen.getByTestId("saved-count").textContent).toBe("2"));

    api.put.mockRejectedValueOnce(new Error("refused"));
    await act(async () => type(titleField(), "Third"));
    await act(async () => {
      vi.advanceTimersByTime(700);
    });
    await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("error"));
    expect(screen.getByTestId("saved-count").textContent).toBe("2");
  });

  it("offers a retry that goes out immediately when a save fails", async () => {
    api.put.mockRejectedValueOnce(new Error("nope"));
    render(<Harness task={baseTask} />);

    await act(async () => type(titleField(), "Recurring one QQ"));
    await act(async () => {
      vi.advanceTimersByTime(700);
    });
    await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("error"));

    api.put.mockResolvedValue({});
    await act(async () => screen.getByText("retry").click());

    await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("saved"));
    expect(api.put).toHaveBeenCalledTimes(2);
  });

  /**
   * BP-439. Clearing the title is how a rename starts, and the 400 that answers it carries the
   * reason on the Error `use-api` throws. Discarded, the reader was told "Save failed" and left to
   * guess — so the reason is kept and stays kept while the refused value is still in the draft,
   * which is the state a person is actually in when they go and edit something else.
   */
  it("keeps the server's reason for a refusal, and keeps it across the next edit", async () => {
    api.put.mockRejectedValue(Object.assign(new Error("Title is required"), { status: 400 }));
    render(<Harness task={baseTask} />);

    await act(async () => type(titleField(), ""));
    await act(async () => {
      vi.advanceTimersByTime(700);
    });

    await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("error"));
    expect(screen.getByTestId("error").textContent).toBe("Title is required");

    await act(async () => screen.getByText("lower priority").click());
    await act(async () => {
      vi.advanceTimersByTime(700);
    });

    await waitFor(() =>
      expect(api.put).toHaveBeenLastCalledWith("/api/projects/p1/tasks/t1", {
        title: "",
        priority: "low",
      })
    );
    await waitFor(() =>
      expect(screen.getByTestId("error").textContent).toBe("Title is required")
    );
  });

  // The control: without it a reason that is never cleared reads exactly like one that is reported
  it("drops the reason once a save goes through", async () => {
    api.put.mockRejectedValueOnce(new Error("Title is required"));
    render(<Harness task={baseTask} />);

    await act(async () => type(titleField(), ""));
    await act(async () => {
      vi.advanceTimersByTime(700);
    });
    await waitFor(() => expect(screen.getByTestId("error").textContent).toBe("Title is required"));

    await act(async () => type(titleField(), "Renamed after the refusal"));
    await act(async () => {
      vi.advanceTimersByTime(700);
    });

    await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("saved"));
    expect(screen.getByTestId("error").textContent).toBe("");
  });

  // A PM move or a second tab must not be clobbered, but it must not win over
  // what the user is in the middle of typing either
  it("adopts a server change only for fields the user has not edited", async () => {
    const { rerender } = render(<Harness task={baseTask} />);

    await act(async () => type(titleField(), "Mine, still pending"));

    await act(async () => {
      rerender(
        <Harness task={{ ...baseTask, title: "Theirs", priority: "low" } as ApiTask} />
      );
    });

    expect(titleField().value).toBe("Mine, still pending");
    expect(screen.getByTestId("priority").textContent).toBe("low");
  });

  /**
   * The task routes populate `agent` so the reader can be told the name of an agent
   * `/api/agents` withholds. The draft holds the picker's VALUE, which is the id — seeded with the
   * document instead, the picker matches no option and the field reads as permanently edited
   * against the stored task.
   */
  it("seeds the agent from a populated reference by its id", () => {
    function AgentHarness({ task }: { task: ApiTask }) {
      const { draft } = useTaskEditor("p1", task);
      return <span data-testid="agent">{String(draft.agent)}</span>;
    }

    render(
      <AgentHarness
        task={{ ...baseTask, agent: { _id: "a9", name: "Somebody's own" } } as unknown as ApiTask}
      />
    );

    expect(screen.getByTestId("agent").textContent).toBe("a9");
  });

  // The other shape the same field arrives in: a writer echoing back what it was sent
  it("takes a bare agent id as it comes", () => {
    function AgentHarness({ task }: { task: ApiTask }) {
      const { draft } = useTaskEditor("p1", task);
      return <span data-testid="agent">{String(draft.agent)}</span>;
    }

    render(<AgentHarness task={{ ...baseTask, agent: "a9" } as unknown as ApiTask} />);

    expect(screen.getByTestId("agent").textContent).toBe("a9");
  });
});

describe("a criterion added on this screen", () => {
  type Item = { _id?: string; clientKey?: string; text: string; done: boolean };
  let edit: (change: (items: Item[]) => Item[]) => void;
  let retitle: (title: string) => void;
  let current: Item[];

  function Criteria({ task }: { task: ApiTask }) {
    const { draft, set } = useTaskEditor("p1", task);
    current = draft.checklist;
    edit = (change) => set("checklist", change(draft.checklist));
    retitle = (title) => set("title", title);
    return null;
  }

  // happy-dom leaves `persisted` off the event it builds
  const pagehide = (persisted: boolean) =>
    Object.defineProperty(new Event("pagehide"), "persisted", { value: persisted });

  afterEach(() => vi.unstubAllGlobals());

  const lastChecklist = () => (api.put.mock.lastCall?.[1] as { checklist: Item[] }).checklist;

  async function settle(ms = 700) {
    await act(async () => {
      vi.advanceTimersByTime(ms);
    });
  }

  it("carries the id its save minted into the next save", async () => {
    api.put.mockResolvedValueOnce({ checklist: [{ _id: "c1", text: "Loads", done: false }] });
    render(<Criteria task={baseTask} />);

    await act(async () => edit((items) => [...items, { clientKey: "k1", text: "Loads", done: false }]));
    await settle();
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));

    await act(async () => edit((items) => items.map((c) => ({ ...c, text: `${c.text} fast` }))));
    await settle();

    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(lastChecklist()).toEqual([expect.objectContaining({ _id: "c1", text: "Loads fast" })]);
  });

  it("counts the criterion as saved, so the next edit elsewhere does not carry the list again", async () => {
    api.put.mockResolvedValueOnce({ checklist: [{ _id: "c1", text: "Loads", done: false }] });
    render(<Criteria task={baseTask} />);

    await act(async () => edit((items) => [...items, { clientKey: "k1", text: "Loads", done: false }]));
    await settle();
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));

    await act(async () => retitle("Renamed"));
    await settle();

    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(api.put).toHaveBeenLastCalledWith("/api/projects/p1/tasks/t1", { title: "Renamed" });
  });

  it("sends nothing more once the minted id is all that differs", async () => {
    api.put.mockResolvedValueOnce({ checklist: [{ _id: "c1", text: "Loads", done: false }] });
    render(<Criteria task={baseTask} />);

    await act(async () => edit((items) => [...items, { clientKey: "k1", text: "Loads", done: false }]));
    await settle();
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    await settle(2_000);

    expect(api.put).toHaveBeenCalledTimes(1);
  });

  it("gives the minted id to the criterion that was sent, not to one added while the save was out", async () => {
    let answer!: (task: unknown) => void;
    api.put.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const stored = { ...baseTask, checklist: [{ _id: "x", text: "Old", done: false }] } as unknown as ApiTask;
    render(<Criteria task={stored} />);

    await act(async () => edit((items) => [...items, { clientKey: "kA", text: "A", done: false }]));
    await settle();
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));

    await act(async () =>
      edit((items) => [...items.filter((c) => c._id !== "x"), { clientKey: "kC", text: "C", done: false }])
    );
    await act(async () =>
      answer({ checklist: [{ _id: "x", text: "Old", done: false }, { _id: "idA", text: "A", done: false }] })
    );
    await settle();

    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(lastChecklist().map((c) => [c.text, c._id])).toEqual([
      ["A", "idA"],
      ["C", undefined],
    ]);
  });

  // The key names the row, so losing it on the reload that follows a save would remount the row being edited
  it("keeps the criterion's client key when the reload brings the saved list", async () => {
    const saved = [{ _id: "c1", text: "Loads", done: false }];
    api.put.mockResolvedValueOnce({ checklist: saved });
    const { rerender } = render(<Criteria task={baseTask} />);

    await act(async () => edit((items) => [...items, { clientKey: "k1", text: "Loads", done: false }]));
    await settle();
    await waitFor(() => expect(current[0]?._id).toBe("c1"));

    rerender(<Criteria task={{ ...baseTask, checklist: saved } as unknown as ApiTask} />);

    expect(current).toEqual([{ _id: "c1", clientKey: "k1", text: "Loads", done: false }]);
  });

  it("lets a closing flush be the last write, dropping an older save still queued", async () => {
    let answer!: (task: unknown) => void;
    api.put.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const { unmount } = render(<Criteria task={baseTask} />);

    await act(async () => retitle("E1"));
    await settle();
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    await act(async () => retitle("E2"));
    await settle();
    await act(async () => retitle("E3"));
    await act(async () => unmount());

    await act(async () => answer({}));
    await settle(2_000);

    expect(api.put.mock.calls.map((call) => (call[1] as { title: string }).title)).toEqual(["E1", "E3"]);
  });

  it("sends a closing flush after the save that mints its criterion's id, carrying that id", async () => {
    let answer!: (task: unknown) => void;
    api.put.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const { unmount } = render(<Criteria task={baseTask} />);

    await act(async () => edit((items) => [...items, { clientKey: "k1", text: "Loads", done: false }]));
    await settle();
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    await act(async () => edit((items) => items.map((c) => ({ ...c, text: "Loads fast" }))));
    await act(async () => unmount());
    expect(api.put).toHaveBeenCalledTimes(1);

    await act(async () => answer({ checklist: [{ _id: "c1", text: "Loads", done: false }] }));

    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(lastChecklist()).toEqual([expect.objectContaining({ _id: "c1", text: "Loads fast" })]);
  });

  it("sends a flush still waiting behind a save when the page goes away", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response());
    vi.stubGlobal("fetch", fetchMock);
    api.put.mockImplementationOnce(() => new Promise(() => {}));
    const { unmount } = render(<Criteria task={baseTask} />);

    await act(async () => retitle("E1"));
    await settle();
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    await act(async () => retitle("E2"));
    await act(async () => unmount());
    window.dispatchEvent(pagehide(false));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/p1/tasks/t1",
      expect.objectContaining({ method: "PUT", keepalive: true, body: JSON.stringify({ title: "E2" }) })
    );
    await settle(15_000);
    expect(api.put).toHaveBeenCalledTimes(1);
  });

  it("forgets a closing flush once it has gone out, so a later page unload does not resend it", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response());
    vi.stubGlobal("fetch", fetchMock);
    const { unmount } = render(<Criteria task={baseTask} />);

    await act(async () => retitle("E1"));
    await act(async () => unmount());
    await waitFor(() => expect(api.put).toHaveBeenCalledWith("/api/projects/p1/tasks/t1", { title: "E1" }));
    window.dispatchEvent(pagehide(false));

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps queued saves when the page is only put in the back-forward cache", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response()));
    let answer!: (task: unknown) => void;
    api.put.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    render(<Criteria task={baseTask} />);

    await act(async () => retitle("E1"));
    await settle();
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    await act(async () => retitle("E2"));
    await settle();
    window.dispatchEvent(pagehide(true));
    expect(fetch).toHaveBeenCalledWith(
      "/api/projects/p1/tasks/t1",
      expect.objectContaining({ keepalive: true, body: JSON.stringify({ title: "E2" }) })
    );
    await act(async () => answer({}));

    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(api.put).toHaveBeenLastCalledWith("/api/projects/p1/tasks/t1", { title: "E2" });
  });

  it("stops waiting for a save that never answers", async () => {
    api.put.mockImplementationOnce(() => new Promise(() => {}));
    render(<Criteria task={baseTask} />);

    await act(async () => retitle("E1"));
    await settle();
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    await act(async () => retitle("E2"));
    await settle();
    expect(api.put).toHaveBeenCalledTimes(1);

    await settle(15_000);
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(api.put).toHaveBeenLastCalledWith("/api/projects/p1/tasks/t1", { title: "E2" });
  });

  it("holds a save back until the one before it has answered with the new criterion's id", async () => {
    let answer!: (task: unknown) => void;
    api.put.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    render(<Criteria task={baseTask} />);

    await act(async () => edit((items) => [...items, { clientKey: "k1", text: "Loads", done: false }]));
    await settle();
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));

    await act(async () => edit((items) => items.map((c) => ({ ...c, text: "Loads fast" }))));
    await settle(2_000);
    expect(api.put).toHaveBeenCalledTimes(1);

    await act(async () => answer({ checklist: [{ _id: "c1", text: "Loads", done: false }] }));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(lastChecklist()).toEqual([expect.objectContaining({ _id: "c1", text: "Loads fast" })]);

    await settle(2_000);
    expect(api.put).toHaveBeenCalledTimes(2);
  });
});

describe("a write that waits for the edits to be saved (BP-1255)", () => {
  let editor: ReturnType<typeof useTaskEditor>;
  function Waiting() {
    editor = useTaskEditor("p1", baseTask);
    return null;
  }
  const edit = (title: string) => act(async () => editor.set("title", title));
  const held = () => {
    const answers: { resolve: () => void; reject: (err: Error) => void }[] = [];
    api.put.mockImplementation(() => new Promise((resolve, reject) => answers.push({ resolve: () => resolve({}), reject })));
    return answers;
  };
  const sent = () => api.put.mock.calls.map(([, body]) => body);

  it("has nothing to wait for when nothing was edited", async () => {
    render(<Waiting />);
    expect(await editor.saveNow()).toBe(true);
    expect(api.put).not.toHaveBeenCalled();
  });

  it("waits for a save that is out already, without sending the edit twice", async () => {
    const answers = held();
    render(<Waiting />);
    await edit("Sent");
    await act(async () => void vi.advanceTimersByTime(700));
    const done = vi.fn();
    await act(async () => void editor.saveNow().then(done));
    expect(done).not.toHaveBeenCalled();
    await act(async () => answers[0].resolve());
    expect(done).toHaveBeenCalledWith(true);
    expect(sent()).toEqual([{ title: "Sent" }]);
  });

  it("says that an edit did not get there, and does not try it a second time by itself", async () => {
    api.put.mockRejectedValue(new Error("Title is required"));
    render(<Waiting />);
    await edit("Refused");
    await act(async () => expect(await editor.saveNow()).toBe(false));
    await act(async () => void vi.advanceTimersByTime(2000));
    expect(sent()).toEqual([{ title: "Refused" }]);
    expect(editor).toMatchObject({ autoSaveState: "error", autoSaveError: "Title is required" });
  });

  it("sends an edit taken back while its save is out", async () => {
    const answers = held();
    render(<Waiting />);
    await edit("Sent");
    await act(async () => void vi.advanceTimersByTime(700));
    await edit(baseTask.title);
    const done = vi.fn();
    await act(async () => void editor.saveNow().then(done));
    await act(async () => answers[0].resolve());
    expect(done).not.toHaveBeenCalled();
    await act(async () => answers[1].resolve());
    expect(done).toHaveBeenCalledWith(true);
    expect(sent()).toEqual([{ title: "Sent" }, { title: baseTask.title }]);
  });

  it("goes by the closing save when its own fails as the view closes", async () => {
    const answers = held();
    const { unmount } = render(<Waiting />);
    await edit("Once more");
    const done = vi.fn();
    await act(async () => void editor.saveNow().then(done));
    await act(async () => unmount());
    await act(async () => answers[0].reject(new Error("offline")));
    await act(async () => answers[1].resolve());
    expect(done).toHaveBeenCalledWith(true);
    expect(sent()).toEqual([{ title: "Once more" }, { title: "Once more" }]);
  });

  it.each([true, false])("follows the edit when the view closes while it waits: %s", async (arrives) => {
    const answers = held();
    const { unmount } = render(<Waiting />);
    await edit("First");
    await act(async () => void vi.advanceTimersByTime(700));
    await edit("Second");
    const done = vi.fn();
    await act(async () => void editor.saveNow().then(done));
    await act(async () => unmount());
    await act(async () => answers[0].resolve());
    expect(done).not.toHaveBeenCalled();
    await act(async () => (arrives ? answers[1].resolve() : answers[1].reject(new Error("offline"))));
    expect(done).toHaveBeenCalledWith(arrives);
    expect(sent()).toEqual([{ title: "First" }, { title: "Second" }]);
  });
});

describe("project fields somebody else may be changing too (BP-1240)", () => {
  const PATH = "/api/projects/p1/tasks/t1";
  let editor: ReturnType<typeof useTaskEditor>;

  function Fields({ task, onTask }: { task: ApiTask; onTask?: () => void }) {
    editor = useTaskEditor("p1", task);
    useEffect(() => onTask?.(), [task, onTask]);
    return null;
  }
  afterEach(() => vi.unstubAllGlobals());

  const holding = (customFieldValues: Record<string, unknown>) => ({ ...baseTask, customFieldValues }) as unknown as ApiTask;
  const choose = (id: string, value: unknown) =>
    act(async () => editor.set("customFieldValues", { ...editor.draft.customFieldValues, [id]: value }));
  const settle = (ms = 700) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  it("sends the change to the one field, not the others it shows", async () => {
    render(<Fields task={holding({ size: "s", notes: "" })} />);

    await choose("notes", "mine");
    await settle();

    expect(api.put.mock.calls).toEqual([[PATH, { customFieldChanges: { notes: { from: "", to: "mine" } } }]]);

    await choose("size", "l");
    await settle();
    expect(api.put, "a saved change does not go out again with the next").toHaveBeenLastCalledWith(PATH, {
      customFieldChanges: { size: { from: "s", to: "l" } },
    });
  });

  it("adopts another field from a reload while an edit is unsaved, and does not send it back", async () => {
    const { rerender } = render(<Fields task={holding({ size: "s", notes: "" })} />);

    await choose("notes", "mine");
    await act(async () => rerender(<Fields task={holding({ size: "l", notes: "" })} />));
    expect(editor.draft.customFieldValues).toEqual({ size: "l", notes: "mine" });
    await settle();

    expect(api.put.mock.calls).toEqual([[PATH, { customFieldChanges: { notes: { from: "", to: "mine" } } }]]);
  });

  it("adopts an option from a reload while another option of the field is unsaved", async () => {
    const { rerender } = render(<Fields task={holding({ labels: ["a"] })} />);

    await choose("labels", ["a", "b"]);
    await act(async () => rerender(<Fields task={holding({ labels: ["a", "urgent"] })} />));
    expect(editor.draft.customFieldValues).toEqual({ labels: ["a", "urgent", "b"] });
    await settle();

    expect(api.put.mock.calls).toEqual([
      [PATH, { customFieldChanges: { labels: { from: [], to: ["b"] } } }],
    ]);
  });

  it("takes back an option whose tick was still being saved", async () => {
    let answer!: (task: unknown) => void;
    api.put.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    render(<Fields task={holding({ labels: [] })} />);

    await choose("labels", ["a"]);
    await settle();
    await choose("labels", ["b"]);
    await settle();
    expect(api.put).toHaveBeenCalledTimes(1);
    await act(async () => answer({}));

    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(api.put).toHaveBeenLastCalledWith(PATH, { customFieldChanges: { labels: { from: ["a"], to: ["b"] } } });
  });

  it("keeps an option adopted while an older save was out", async () => {
    let answer!: (task: unknown) => void;
    api.put.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const { rerender } = render(<Fields task={holding({ labels: [] })} />);

    await choose("labels", ["a"]);
    await settle();
    await choose("labels", ["a", "b"]);
    await settle();
    await act(async () => rerender(<Fields task={holding({ labels: ["urgent"] })} />));
    await act(async () => answer({}));

    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(api.put).toHaveBeenLastCalledWith(PATH, { customFieldChanges: { labels: { from: [], to: ["b"] } } });
    expect(editor.draft.customFieldValues).toEqual({ labels: ["urgent", "a", "b"] });
  });

  describe("while it is not known whether a save arrived", () => {
    let stored: Record<string, unknown>;
    const take = (body: { customFieldChanges?: FieldChanges }) => {
      stored = applyFieldChanges(body.customFieldChanges ?? {}, stored);
      return {};
    };
    beforeEach(() => {
      api.put.mockImplementation(async (_path: string, body: object) => take(body));
    });

    const lostAnswer = (arrives: boolean) =>
      api.put.mockImplementationOnce(async (_path: string, body: object) => {
        if (arrives) take(body);
        throw new Error("Failed to fetch");
      });

    it.each([[true], [false]])("stores what is ticked after an answer was lost (the save arrived: %s)", async (arrives) => {
      stored = { labels: ["old", "urgent"] };
      render(<Fields task={holding({ labels: ["old"] })} />);
      lostAnswer(arrives);

      await choose("labels", ["a"]);
      await settle();
      expect(editor.autoSaveState).toBe("error");
      await choose("labels", ["old", "b"]);
      await settle();

      expect([...(stored.labels as string[])].sort()).toEqual(["b", "old", "urgent"]);
    });

    it("takes an option back off when its save arrived and only the answer was lost", async () => {
      stored = { labels: [] };
      render(<Fields task={holding({ labels: [] })} />);
      lostAnswer(true);

      await choose("labels", ["a"]);
      await settle();
      expect(stored).toEqual({ labels: ["a"] });
      await choose("labels", []);
      await settle();

      expect(stored).toEqual({ labels: [] });
    });

    it("lets go of an option once a reload shows it as it is here", async () => {
      stored = { labels: [] };
      const { rerender, unmount } = render(<Fields task={holding({ labels: [] })} />);
      lostAnswer(true);

      await choose("labels", ["a"]);
      await settle();
      await act(async () => rerender(<Fields task={holding({ labels: ["a"] })} />));
      stored = { labels: [] };
      await act(async () => rerender(<Fields task={holding({ labels: [] })} />));
      expect(editor.draft.customFieldValues, "taken off elsewhere").toEqual({ labels: [] });
      await act(async () => unmount());
      await settle();

      expect(stored).toEqual({ labels: [] });
    });

    it("takes an option off that a reload brings back after its answer was lost", async () => {
      stored = { labels: [] };
      const { rerender } = render(<Fields task={holding({ labels: [] })} />);
      lostAnswer(true);

      await choose("labels", ["a"]);
      await settle();
      await choose("labels", []);
      await act(async () => rerender(<Fields task={holding({ labels: ["a"] })} />));
      expect(editor.draft.customFieldValues).toEqual({ labels: [] });
      await settle();

      expect(stored).toEqual({ labels: [] });
    });

    it("does not take a reload's word for an option while its save is still out", async () => {
      stored = { labels: [] };
      let commitAndLose!: () => void;
      api.put.mockImplementationOnce(
        (_path: string, body: object) =>
          new Promise((_, reject) => (commitAndLose = () => (take(body), reject(new Error("Failed to fetch")))))
      );
      const { rerender } = render(<Fields task={holding({ labels: [] })} />);

      await choose("labels", ["a"]);
      await settle();
      await choose("labels", []);
      await act(async () => rerender(<Fields task={holding({ labels: [] })} />));
      await act(async () => commitAndLose());
      await settle();

      expect(stored).toEqual({ labels: [] });
    });

    it("does not take a late answer to an older save for one to the newest", async () => {
      stored = { labels: [] };
      let answerFirst!: () => void;
      api.put.mockImplementationOnce(
        (_path: string, body: object) => (take(body), new Promise((resolve) => (answerFirst = () => resolve({}))))
      );
      let loseSecond!: () => void;
      api.put.mockImplementationOnce(
        (_path: string, body: object) => (take(body), new Promise((_, reject) => (loseSecond = () => reject(new Error("Failed to fetch")))))
      );
      render(<Fields task={holding({ labels: [] })} />);

      await choose("labels", ["a"]);
      await settle();
      await choose("labels", ["b"]);
      await settle(16_000);
      expect(stored, "the second save stopped waiting for the first").toEqual({ labels: ["b"] });
      await act(async () => answerFirst());
      await act(async () => loseSecond());
      await choose("labels", ["b", "a"]);
      await settle();

      expect([...(stored.labels as string[])].sort()).toEqual(["a", "b"]);
    });

    it("leaves an option alone again once its save has answered", async () => {
      stored = { labels: [] };
      render(<Fields task={holding({ labels: [] })} />);
      await choose("labels", ["a"]);
      await settle();
      stored = { labels: [] };

      await choose("labels", ["a", "b"]);
      await settle();

      expect(stored, "taken off elsewhere, and not ticked again here").toEqual({ labels: ["b"] });
    });

    it("says how a sent option should be when the page goes away before the answer", async () => {
      stored = { labels: [] };
      const fetchMock = vi.fn(async (_path: string, init: RequestInit) => {
        take(JSON.parse(String(init.body)));
        return new Response();
      });
      vi.stubGlobal("fetch", fetchMock);
      let answer!: () => void;
      api.put.mockImplementationOnce((_path: string, body: object) => (take(body), new Promise((r) => (answer = () => r({})))));
      render(<Fields task={holding({ labels: [] })} />);

      await choose("labels", ["a"]);
      await settle();
      await choose("labels", ["b"]);
      window.dispatchEvent(new Event("pagehide"));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(stored).toEqual({ labels: ["b"] });
      await act(async () => answer());
      await settle();
    });

    it("takes off an option sent as the page was put aside, once the page is back", async () => {
      stored = { labels: [] };
      vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => (take(JSON.parse(String(init.body))), new Response())));
      render(<Fields task={holding({ labels: [] })} />);

      await choose("labels", ["a"]);
      window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
      expect(stored).toEqual({ labels: ["a"] });
      await choose("labels", []);
      await settle();

      expect(stored).toEqual({ labels: [] });
    });

    it("does not adopt back from a reload an option taken off while its save was out", async () => {
      stored = { labels: [] };
      let answer!: () => void;
      api.put.mockImplementationOnce((_path: string, body: object) => (take(body), new Promise((r) => (answer = () => r({})))));
      const { rerender } = render(<Fields task={holding({ labels: [] })} />);

      await choose("labels", ["a"]);
      await settle();
      await choose("labels", ["b"]);
      await act(async () => rerender(<Fields task={holding({ labels: ["a"] })} />));
      expect(editor.draft.customFieldValues).toEqual({ labels: ["b"] });
      await act(async () => answer());
      await settle();

      expect(stored).toEqual({ labels: ["b"] });
    });
  });

  it("does not send a title a second time because an earlier save answered", async () => {
    const answers: (() => void)[] = [];
    api.put.mockImplementation(() => new Promise((resolve) => answers.push(() => resolve({}))));
    render(<Fields task={holding({ labels: [] })} />);

    await choose("labels", ["a"]);
    await settle();
    await choose("labels", ["a", "b"]);
    await act(async () => editor.set("title", "T2"));
    await settle();
    await act(async () => answers[0]());
    await settle(800);
    expect(api.put).toHaveBeenLastCalledWith(PATH, { title: "T2", customFieldChanges: { labels: { from: [], to: ["b"] } } });
    await act(async () => answers[1]());
    await settle(800);

    expect(api.put).toHaveBeenCalledTimes(2);
    expect(editor.autoSaveState).toBe("saved");
  });

  it("works out a closing save from what the save before it stored", async () => {
    let answer!: () => void;
    api.put.mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve({}))));
    const { unmount } = render(<Fields task={holding({ notes: "", size: "s" })} />);

    await choose("notes", "mine");
    await settle();
    await choose("size", "l");
    await act(async () => unmount());
    await act(async () => answer());

    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(api.put).toHaveBeenLastCalledWith(PATH, { customFieldChanges: { size: { from: "s", to: "l" } } });
  });

  it("sends nothing on closing when the save before it carried everything", async () => {
    let answer!: () => void;
    api.put.mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve({}))));
    const { unmount } = render(<Fields task={holding({ notes: "" })} />);

    await choose("notes", "mine");
    await settle();
    await act(async () => unmount());
    await act(async () => answer());
    await settle();

    expect(api.put).toHaveBeenCalledTimes(1);
  });

  it("knows what a reload brought before the screen is drawn with it", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response());
    vi.stubGlobal("fetch", fetchMock);
    const leave = () => void window.dispatchEvent(new Event("pagehide"));
    const { rerender } = render(<Fields task={holding({ size: "s", notes: "" })} />);
    await choose("notes", "mine");

    await act(async () => rerender(<Fields task={holding({ size: "l", notes: "" })} onTask={leave} />));

    expect(fetchMock).toHaveBeenCalledWith(
      PATH,
      expect.objectContaining({ body: JSON.stringify({ customFieldChanges: { notes: { from: "", to: "mine" } } }) })
    );
  });

  it("sends the change alone when the view closes, and when the page does", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response());
    vi.stubGlobal("fetch", fetchMock);
    const body = { customFieldChanges: { notes: { from: "", to: "mine" } } };
    const { unmount } = render(<Fields task={holding({ size: "s", notes: "" })} />);
    await choose("notes", "mine");

    window.dispatchEvent(new Event("pagehide"));
    expect(fetchMock).toHaveBeenCalledWith(PATH, expect.objectContaining({ keepalive: true, body: JSON.stringify(body) }));

    await act(async () => unmount());
    await waitFor(() => expect(api.put).toHaveBeenCalledWith(PATH, body));
  });

  it("offers a refused change again", async () => {
    api.put.mockRejectedValueOnce(new Error("Notes is required"));
    render(<Fields task={holding({ size: "s", notes: "a" })} />);
    await choose("notes", "");
    await settle();
    expect(editor.autoSaveError).toBe("Notes is required");

    await act(async () => void editor.retry());

    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(api.put).toHaveBeenLastCalledWith(PATH, { customFieldChanges: { notes: { from: "a", to: "" } } });
  });
});
