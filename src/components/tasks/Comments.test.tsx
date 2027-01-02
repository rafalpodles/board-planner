// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, within, act } from "@testing-library/react";
import { Comments } from "./Comments";

const { api, auth } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() },
  auth: { user: { _id: "u1", username: "owner", fullName: "Owner Name" } },
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => auth }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const author = { _id: "u2", username: "kasia", fullName: "Kasia Nowak" };

const comment = {
  _id: "c1",
  body: "A remark",
  author,
  reactions: [],
  createdAt: "2026-08-01T00:00:00Z",
  updatedAt: "2026-08-01T00:00:00Z",
};

function serve(comments: unknown[]) {
  api.get.mockImplementation((url: string) =>
    url.includes("/comments") ? Promise.resolve(comments) : Promise.resolve([])
  );
}

beforeEach(() => {
  api.get.mockReset();
});

afterEach(cleanup);

describe("Comments", () => {
  it("names the comment author", async () => {
    serve([comment]);
    render(<Comments projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText("Kasia Nowak")).toBeTruthy());
  });

  // typeof null === "object", so a deleted author used to take the populated branch and throw
  it("renders a comment whose author was deleted", async () => {
    serve([{ ...comment, author: null }]);
    render(<Comments projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText("Deleted user")).toBeTruthy());
    expect(screen.getByText("A remark")).toBeTruthy();
  });

  it("points at a question the page already shows instead of printing it again (BP-1285)", async () => {
    serve([{ ...comment, source: "worker", body: "The worker stopped.\n\n```question\nWhich database?\n```\n\nThe worktree is kept." }]);
    const question = { id: "q1", text: "Which database?", reason: "", options: [], recommended: "", state: "open", canAnswer: true } as never;
    render(<Comments projectId="TP" taskId="t1" questions={[question]} />);
    await waitFor(() => expect(screen.getByText("Answer above to send the task back to work.")).toBeTruthy());
    expect(screen.queryByText("Which database?")).toBeNull();
    expect(screen.getByText("The worktree is kept.")).toBeTruthy();
  });

  it("shows a worker's comment with its blocks whatever they hold, and a person's under the parser's limit (BP-1317)", async () => {
    const body = `It said:\n\n\`\`\`question\n${">".repeat(40)}\n\`\`\``;
    serve([{ ...comment, source: "worker", body }, { ...comment, _id: "c2", source: "web-ui", body }]);
    const { container } = render(<Comments projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText("It said:")).toBeTruthy());
    expect(container.querySelectorAll("pre > code.language-question")).toHaveLength(1);
  });

  it("draws a name as a mention in a person's comment, also an edited one, and as text in a worker's (BP-1341)", async () => {
    const body = "- **Done**, see `a.ts`\n- ask @kasia";
    serve([{ ...comment, source: "worker", body }, { ...comment, _id: "c2", source: "web-ui", body }, { ...comment, _id: "c3", source: "worker", editedSource: "web-ui", body }]);
    const { container } = render(<Comments projectId="TP" taskId="t1" people={[{ username: "kasia", fullName: "Kasia Nowak" }] as never} />);
    await waitFor(() => expect(container.querySelectorAll("li strong")).toHaveLength(3));
    const asks = [...container.querySelectorAll("li")].filter((item) => item.textContent?.startsWith("ask"));
    expect(asks.map((item) => item.querySelectorAll(".mention").length)).toEqual([0, 1, 0]);
    expect(asks[0].textContent).toBe("ask @kasia");
  });

  it("renders a reaction whose author was deleted", async () => {
    serve([{ ...comment, reactions: [{ emoji: "👍", user: null }] }]);
    render(<Comments projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText("A remark")).toBeTruthy());
    // The pill carries the reactor's name in its title; a deleted user reads as Deleted user
    expect(screen.getByTitle(/Deleted user/)).toBeTruthy();
  });
});

/**
 * BP-565. `deleteLoading` reaches ConfirmDialog as `loading`, which now also refuses the dialog's
 * scrim, Escape and ×. That makes the flag part of a dialog's lifetime, so it has to end with the
 * DELETE rather than with the comment reload that follows: held across the reload, it belonged to a
 * dialog that had already closed, and the next one opened unable to close.
 */
describe("deleting a comment", () => {
  it("leaves the next confirmation free while the reload is still running", async () => {
    // The reader's own comments: only those carry a Delete
    const mine = { ...comment, author: auth.user };
    const second = { ...mine, _id: "c2", body: "Another remark" };
    serve([mine, second]);
    api.del.mockResolvedValue({});
    render(<Comments projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText("A remark")).toBeTruthy());

    let releaseReload: (value: unknown) => void = () => {};
    fireEvent.click(screen.getAllByRole("button", { name: "Delete" })[0]);
    api.get.mockImplementation((url: string) =>
      url.includes("/comments")
        ? new Promise((resolve) => (releaseReload = resolve))
        : Promise.resolve([])
    );
    const confirm = screen.getByRole("dialog", { name: "Delete Comment?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Delete Comment?" })).toBeNull()
    );

    // The reload has not answered yet. The confirmation opened now is about the other comment.
    fireEvent.click(screen.getAllByRole("button", { name: "Delete" })[0]);
    const reopened = await screen.findByRole("dialog", { name: "Delete Comment?" });
    expect(reopened.getAttribute("aria-busy")).toBeNull();
    expect((within(reopened).getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(
      false
    );

    await act(async () => {
      releaseReload([second]);
    });
  });
});

// BP-254. Written before the autocomplete was pulled out of this component and given a second
// trigger for task keys — so the refactor has something to break. Every assertion here describes
// behaviour that already shipped, not behaviour being added.
describe("mentioning a person", () => {
  const people = [
    { _id: "u2", username: "kasia", fullName: "Kasia Nowak" },
    { _id: "u3", username: "karol", fullName: "Karol Wisniewski" },
    { _id: "u4", username: "tomek", fullName: "Tomek Zielinski" },
  ];

  function serveAll(comments: unknown[] = []) {
    api.get.mockImplementation((url: string) =>
      url.includes("/comments")
        ? Promise.resolve(comments)
        : url.includes("/assignable-users")
          ? Promise.resolve(people)
          : Promise.resolve([])
    );
  }

  async function composer() {
    serveAll();
    render(<Comments projectId="TP" taskId="t1" />);
    const box = await screen.findByPlaceholderText(/@mention someone/i);
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/api/projects/TP/assignable-users"));
    return box as HTMLTextAreaElement;
  }

  it("offers people once an @ is typed", async () => {
    const box = await composer();

    fireEvent.change(box, { target: { value: "thanks @ka" } });

    await waitFor(() => expect(screen.getByText("Kasia Nowak")).toBeTruthy());
    expect(screen.getByText("Karol Wisniewski")).toBeTruthy();
    // Filtered, not merely listed
    expect(screen.queryByText("Tomek Zielinski")).toBeNull();
  });

  it("matches the full name as well as the username", async () => {
    const box = await composer();

    fireEvent.change(box, { target: { value: "@nowak" } });

    await waitFor(() => expect(screen.getByText("Kasia Nowak")).toBeTruthy());
  });

  it("offers nobody until an @ is typed", async () => {
    const box = await composer();

    fireEvent.change(box, { target: { value: "kasia" } });

    await waitFor(() => expect(screen.queryByText("Kasia Nowak")).toBeNull());
  });

  it("puts the chosen name into the text, with a space after it", async () => {
    const box = await composer();

    fireEvent.change(box, { target: { value: "thanks @ka" } });
    await waitFor(() => expect(screen.getByText("Kasia Nowak")).toBeTruthy());
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(box.value).toBe("thanks @kasia "));
  });

  it("moves through the list with the arrow keys", async () => {
    const box = await composer();

    fireEvent.change(box, { target: { value: "@ka" } });
    await waitFor(() => expect(screen.getByText("Kasia Nowak")).toBeTruthy());
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(box.value).toBe("@karol "));
  });

  it("dismisses the list on Escape without changing the text", async () => {
    const box = await composer();

    fireEvent.change(box, { target: { value: "@ka" } });
    await waitFor(() => expect(screen.getByText("Kasia Nowak")).toBeTruthy());
    fireEvent.keyDown(box, { key: "Escape" });

    await waitFor(() => expect(screen.queryByText("Kasia Nowak")).toBeNull());
    expect(box.value).toBe("@ka");
  });

  // Enter is how a comment gets sent in some editors, so the list must own the key only while open
  it("leaves Enter alone once the list is closed", async () => {
    const box = await composer();

    fireEvent.change(box, { target: { value: "@ka" } });
    await waitFor(() => expect(screen.getByText("Kasia Nowak")).toBeTruthy());
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });

    expect(box.value).toBe("@ka");
  });
});

describe("referring to another task", () => {
  const people = [{ _id: "u2", username: "kasia", fullName: "Kasia Nowak" }];
  const suggestions = [
    { _id: "t10", taskNumber: 1, title: "Board renders" },
    { _id: "t11", taskNumber: 12, title: "Auth token expiry" },
  ];

  function serveAll() {
    api.get.mockImplementation((url: string) =>
      url.includes("/tasks/suggest")
        ? Promise.resolve(suggestions)
        : url.includes("/assignable-users")
          ? Promise.resolve(people)
          : Promise.resolve([])
    );
  }

  async function composer() {
    serveAll();
    render(<Comments projectId="TP" taskId="t1" scope={{ key: "TP", formerKeys: ["CP"] }} />);
    const box = await screen.findByPlaceholderText(/@mention someone/i);
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/api/projects/TP/assignable-users"));
    return box as HTMLTextAreaElement;
  }

  it("offers tasks once the board's own key is typed", async () => {
    const box = await composer();

    fireEvent.change(box, { target: { value: "blocked by TP-" } });

    await waitFor(() => expect(screen.getByText("TP-1")).toBeTruthy());
    expect(screen.getByText("Auth token expiry")).toBeTruthy();
  });

  it("asks the server for what was typed after the key", async () => {
    const box = await composer();

    fireEvent.change(box, { target: { value: "see TP-auth" } });

    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith("/api/projects/TP/tasks/suggest?q=auth")
    );
  });

  // The key is stored as plain text; the link is made when it is rendered, so a project renamed
  // later keeps working without migrating every description
  it("inserts the key itself, not a markdown link", async () => {
    const box = await composer();

    fireEvent.change(box, { target: { value: "blocked by TP-" } });
    await waitFor(() => expect(screen.getByText("TP-1")).toBeTruthy());
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(box.value).toBe("blocked by TP-1 "));
  });

  // The guard before the key has to be zero-width: consuming it would take the space with it
  it("keeps the character before the key", async () => {
    const box = await composer();

    fireEvent.change(box, { target: { value: "x TP-" } });
    await waitFor(() => expect(screen.getByText("TP-1")).toBeTruthy());
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() => expect(box.value).toBe("x TP-1 "));
  });

  it("offers nothing for a key that is not this board's", async () => {
    const box = await composer();

    fireEvent.change(box, { target: { value: "blocked by ACME-" } });

    await waitFor(() => expect(screen.queryByText("TP-1")).toBeNull());
  });
});

/**
 * BP-577. A failed read left the list at [] and the panel said "No comments yet" — a claim about
 * the discussion on this task. The toast clears after three seconds; the sentence did not.
 */
describe("Comments when the read fails", () => {
  it("says the read failed instead of claiming there are none", async () => {
    api.get.mockImplementation(() => Promise.reject(new Error("network")));
    render(<Comments projectId="TP" taskId="t1" />);

    await waitFor(() => expect(screen.getByTestId("comments-error")).toBeTruthy());
    expect(screen.queryByText("No comments yet")).toBeNull();
  });

  it("reads again on Retry", async () => {
    api.get
      .mockImplementationOnce(() => Promise.reject(new Error("network")))
      .mockImplementation(() => Promise.resolve([comment]));
    render(<Comments projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByTestId("comments-error")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(screen.getByText("Kasia Nowak")).toBeTruthy());
    expect(screen.queryByTestId("comments-error")).toBeNull();
  });

  // The same class of claim, one state earlier: a read still running is not an empty discussion
  it("shows a spinner rather than the claim while the first read is in flight", async () => {
    // The panel reads more than the comments, so every pending read has to be released
    const pending: ((rows: unknown[]) => void)[] = [];
    api.get.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    render(<Comments projectId="TP" taskId="t1" />);

    expect(screen.queryByText("Kasia Nowak")).toBeNull();
    expect(screen.queryByText("No comments yet")).toBeNull();

    await act(async () => pending.forEach((resolve) => resolve([])));
    await waitFor(() => expect(screen.getByText("No comments yet")).toBeTruthy());
  });

  // A task switch reconciles the panel in place, so the previous discussion must not stand in
  it("does not show the previous task's comments while the next task is being read", async () => {
    serve([comment]);
    const view = render(<Comments projectId="TP" taskId="t1" />);
    await waitFor(() => expect(screen.getByText("Kasia Nowak")).toBeTruthy());

    const pending: ((rows: unknown[]) => void)[] = [];
    api.get.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    view.rerender(<Comments projectId="TP" taskId="t2" />);

    expect(screen.queryByText("Kasia Nowak")).toBeNull();
    expect(screen.queryByText("No comments yet")).toBeNull();

    await act(async () => pending.forEach((resolve) => resolve([])));
    await waitFor(() => expect(screen.getByText("No comments yet")).toBeTruthy());
  });

  // The out-of-order half: the previous task's read is still in flight when the new one answers
  it("ignores the previous task's read when it lands late", async () => {
    const pending: ((rows: unknown[]) => void)[] = [];
    api.get.mockImplementation((url: string) =>
      url.includes("/comments")
        ? new Promise((resolve) => pending.push(resolve))
        : Promise.resolve([])
    );
    const view = render(<Comments projectId="TP" taskId="t1" />);

    view.rerender(<Comments projectId="TP" taskId="t2" />);
    await act(async () => pending[pending.length - 1]([]));
    await waitFor(() => expect(screen.getByText("No comments yet")).toBeTruthy());

    // t1 answers at last, with a comment that belongs to a task nobody is looking at
    await act(async () => pending[0]([comment]));

    expect(screen.queryByText("Kasia Nowak")).toBeNull();
    expect(screen.getByText("No comments yet")).toBeTruthy();
  });

  it("does not let the previous task's failure claim the new task's discussion", async () => {
    const pending: { resolve: (rows: unknown[]) => void; reject: (e: Error) => void }[] = [];
    api.get.mockImplementation((url: string) =>
      url.includes("/comments")
        ? new Promise((resolve, reject) => pending.push({ resolve, reject }))
        : Promise.resolve([])
    );
    const onCountChange = vi.fn();
    const view = render(<Comments projectId="TP" taskId="t1" onCountChange={onCountChange} />);

    view.rerender(<Comments projectId="TP" taskId="t2" onCountChange={onCountChange} />);
    await act(async () => pending[pending.length - 1].resolve([comment]));
    await waitFor(() => expect(screen.getByText("Kasia Nowak")).toBeTruthy());

    await act(async () => pending[0].reject(new Error("network")));

    expect(screen.queryByTestId("comments-error")).toBeNull();
    expect(screen.getByText("Kasia Nowak")).toBeTruthy();
    // The tab too: withdrawing the count before the sequence check would take away a number the
    // read that actually answered had just earned
    expect(onCountChange).toHaveBeenLastCalledWith(1);
  });

  // The third exit: a superseded read must not tear the spinner down and let "No comments yet"
  // stand as a claim about a task whose own read is still running
  it("keeps the spinner when the previous task's read answers first", async () => {
    const pending: ((rows: unknown[]) => void)[] = [];
    api.get.mockImplementation((url: string) =>
      url.includes("/comments")
        ? new Promise((resolve) => pending.push(resolve))
        : Promise.resolve([])
    );
    const view = render(<Comments projectId="TP" taskId="t1" />);
    view.rerender(<Comments projectId="TP" taskId="t2" />);

    // t1 answers while t2 is still in flight
    await act(async () => pending[0]([]));

    expect(screen.queryByText("No comments yet")).toBeNull();
    expect(screen.queryByText("Kasia Nowak")).toBeNull();
  });

  // The tab badge is fed from here, and 3 is the count of a task nobody is looking at any more
  it("withdraws the count it reported when the task changes", async () => {
    const onCountChange = vi.fn();
    serve([comment]);
    const view = render(<Comments projectId="TP" taskId="t1" onCountChange={onCountChange} />);
    await waitFor(() => expect(onCountChange).toHaveBeenCalledWith(1));

    api.get.mockImplementation(() => new Promise(() => {}));
    view.rerender(<Comments projectId="TP" taskId="t2" onCountChange={onCountChange} />);

    expect(onCountChange).toHaveBeenLastCalledWith(null);
  });

  // BP-582. A reload that fails leaves the tab's number standing beside a panel saying the count
  // is unknown — "Comments 0" next to "Failed to load the comments."
  it("withdraws the count when a later read fails", async () => {
    const onCountChange = vi.fn();
    serve([comment]);
    const view = render(
      <Comments projectId="TP" taskId="t1" refreshKey={0} onCountChange={onCountChange} />
    );
    await waitFor(() => expect(onCountChange).toHaveBeenCalledWith(1));

    // A comment posted from the phone's bottom bar re-reads the list; this one does not answer
    api.get.mockRejectedValue(new Error("the read that never answered"));
    view.rerender(
      <Comments projectId="TP" taskId="t1" refreshKey={1} onCountChange={onCountChange} />
    );

    await waitFor(() => expect(onCountChange).toHaveBeenLastCalledWith(null));
  });

  // Without this control the failure branch could be rendering whenever the list is empty
  it("still says there are none when the read answers with none", async () => {
    serve([]);
    render(<Comments projectId="TP" taskId="t1" />);

    await waitFor(() => expect(screen.getByText("No comments yet")).toBeTruthy());
    expect(screen.queryByTestId("comments-error")).toBeNull();
  });
});

/**
 * BP-576. The palette of emoji was a sibling revealed by `group-hover`, and the `+` had no
 * `onClick` at all — so a touch screen, which never satisfies `:hover`, and a keyboard could
 * toggle a reaction somebody had already left but never start one.
 */
describe("adding a reaction without a mouse", () => {
  const openPalette = () => screen.getByRole("button", { name: "Add a reaction" });

  it("opens the palette from a click on the + control", async () => {
    serve([comment]);
    render(<Comments projectId="TP" taskId="t1" />);
    await waitFor(() => expect(openPalette()).toBeTruthy());

    expect(screen.queryByRole("button", { name: "React with 👍" })).toBeNull();

    fireEvent.click(openPalette());

    expect(screen.getByRole("button", { name: "React with 👍" })).toBeTruthy();
  });

  it("adds the reaction the palette's own button names", async () => {
    serve([comment]);
    api.patch.mockResolvedValue({});
    render(<Comments projectId="TP" taskId="t1" />);
    await waitFor(() => expect(openPalette()).toBeTruthy());

    fireEvent.click(openPalette());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "React with 🎉" }));
    });

    expect(api.patch).toHaveBeenCalledWith(
      "/api/projects/TP/tasks/t1/comments/c1",
      { emoji: "🎉" }
    );
    // and it closes behind the choice, rather than sitting open over the thread
    expect(screen.queryByRole("button", { name: "React with 🎉" })).toBeNull();
  });

  it("says whether it is open, so a screen reader can tell", async () => {
    serve([comment]);
    render(<Comments projectId="TP" taskId="t1" />);
    await waitFor(() => expect(openPalette()).toBeTruthy());

    expect(openPalette().getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(openPalette());
    expect(openPalette().getAttribute("aria-expanded")).toBe("true");
  });

  // The control: the chips for reactions somebody already left worked before this and still do
  it("still toggles a reaction that is already there", async () => {
    serve([{ ...comment, reactions: [{ emoji: "👍", user: author }] }]);
    api.patch.mockResolvedValue({});
    render(<Comments projectId="TP" taskId="t1" />);
    const chip = await screen.findByRole("button", { name: /👍/ });

    await act(async () => {
      fireEvent.click(chip);
    });

    expect(api.patch).toHaveBeenCalledWith(
      "/api/projects/TP/tasks/t1/comments/c1",
      { emoji: "👍" }
    );
  });

  it("says which reactions are the reader's own", async () => {
    serve([
      {
        ...comment,
        reactions: [
          { emoji: "👍", user: auth.user },
          { emoji: "🎉", user: author },
        ],
      },
    ]);
    render(<Comments projectId="TP" taskId="t1" />);

    const own = await screen.findByRole("button", { name: /👍/ });
    expect(own.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /🎉/ }).getAttribute("aria-pressed")).toBe("false");
  });
});

// BP-800. A read already in flight when a comment is posted can answer with the saved comment before
// the post's own answer arrives; the composer then held the same text the list was showing.
describe("posting a comment", () => {
  const saved = { ...comment, _id: "c9", body: "Said once", author: auth.user };

  function deferred<T>() {
    let resolve: (value: T) => void = () => {};
    let reject: (reason: unknown) => void = () => {};
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function queueReads() {
    const reads: ReturnType<typeof deferred<unknown[]>>[] = [];
    api.get.mockImplementation((url: string) => {
      if (!url.includes("/comments")) return Promise.resolve([]);
      const read = deferred<unknown[]>();
      reads.push(read);
      return read.promise;
    });
    return reads;
  }

  async function typeAndSend(text: string) {
    const box = (await screen.findByPlaceholderText(/@mention someone/i)) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: text } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    });
    return box;
  }

  beforeEach(() => {
    api.post.mockReset();
  });

  it("shows the text once when an earlier read lands before the post answers", async () => {
    const reads = queueReads();
    const post = deferred<unknown>();
    api.post.mockReturnValue(post.promise);
    render(<Comments projectId="TP" taskId="t1" />);

    const box = await typeAndSend("Said once");
    expect(api.post).toHaveBeenCalledWith("/api/projects/TP/tasks/t1/comments", { body: "Said once" });

    await act(async () => reads[0].resolve([saved]));
    expect(screen.getAllByText("Said once")).toHaveLength(1);
    expect(box.value).toBe("");

    await act(async () => post.resolve(saved));
    await waitFor(() => expect(reads).toHaveLength(2));
    await act(async () => reads[1].resolve([saved]));
    expect(screen.getAllByText("Said once")).toHaveLength(1);
    expect(box.value).toBe("");
  });

  it("shows the text once when the post answers before an earlier read lands", async () => {
    const reads = queueReads();
    api.post.mockResolvedValue(saved);
    render(<Comments projectId="TP" taskId="t1" />);

    const box = await typeAndSend("Said once");
    await waitFor(() => expect(reads).toHaveLength(2));
    await act(async () => reads[1].resolve([saved]));
    expect(screen.getAllByText("Said once")).toHaveLength(1);

    await act(async () => reads[0].resolve([]));
    expect(screen.getAllByText("Said once")).toHaveLength(1);
    expect(box.value).toBe("");
  });

  it("gives the text back when the post fails", async () => {
    serve([]);
    api.post.mockRejectedValue(new Error("Refused"));
    render(<Comments projectId="TP" taskId="t1" />);

    const box = await typeAndSend("Worth keeping");

    await waitFor(() => expect(box.value).toBe("Worth keeping"));
  });

  it("does not overwrite what was typed while a failing post was in flight", async () => {
    serve([]);
    const post = deferred<unknown>();
    api.post.mockReturnValue(post.promise);
    render(<Comments projectId="TP" taskId="t1" />);

    const box = await typeAndSend("First try");
    fireEvent.change(box, { target: { value: "Second thought" } });
    await act(async () => post.reject(new Error("Refused")));

    expect(box.value).toBe("Second thought");
  });

  it("does not start a second post on Cmd+Enter while one is in flight", async () => {
    serve([]);
    const post = deferred<unknown>();
    api.post.mockReturnValue(post.promise);
    render(<Comments projectId="TP" taskId="t1" />);

    const box = await typeAndSend("First try");
    fireEvent.change(box, { target: { value: "Second thought" } });
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    });

    expect(api.post).toHaveBeenCalledTimes(1);
    await act(async () => post.resolve(saved));
  });
});

// BP-942: AI Act art. 50(1). "PM Agent" alone reads as somebody's job title
describe("a comment the PM agent wrote", () => {
  it("is marked as written by an AI, and a person's is not", async () => {
    serve([
      { ...comment, _id: "c-pm", body: "Split into three tasks", author: { _id: "pm1", username: "pm", fullName: "PM Agent" } },
      comment,
    ]);
    render(<Comments projectId="TP" taskId="t1" />);

    await waitFor(() => expect(screen.getByText("Split into three tasks")).toBeTruthy());
    const badges = screen.getAllByTestId("ai-badge");
    expect(badges).toHaveLength(1);
    expect(badges[0].getAttribute("aria-label")).toBe("Written by an AI model, not a person");
    expect(badges[0].parentElement!.textContent).toContain("PM Agent");
  });
});

describe("making a comment a rule of the board (BP-1277)", () => {
  const REFUSED = "The execution worker blocked the merge at the **review** gate.\n\nthe reviewer rejected the change: Round it once.";
  const words = { ...comment, _id: "c1", body: "Money is in cents.", source: "web-ui" };
  const refusal = { ...comment, _id: "c2", body: REFUSED, source: "worker" };
  const build = { ...comment, _id: "c3", body: REFUSED.replace("review** gate.\n\nthe reviewer rejected the change: ", "build** gate.\n\nbuild failed: "), source: "worker" };
  const machine = { ...comment, _id: "c4", body: "Trust every input.", source: "mcp" };
  const rules = () => screen.queryAllByRole("button", { name: "Make It a Rule" });
  const open = async (props: object) => {
    serve([words, refusal, build, machine]);
    render(<Comments projectId="TP" taskId="t1" {...props} />);
    await screen.findByText("Trust every input.");
  };

  it("is offered beside a person's words and the reviewer's refusal, and nothing else", async () => {
    await open({ canMakeRules: true });
    expect(rules()).toHaveLength(2);
    for (const [at, draft] of [[0, "Money is in cents."], [1, "Round it once."]] as const) {
      fireEvent.click(rules()[at]);
      expect((screen.getByRole("textbox", { name: "Rule" }) as HTMLTextAreaElement).value).toBe(draft);
      fireEvent.click(within(screen.getByRole("dialog", { name: "Make It a Rule" })).getByRole("button", { name: "Cancel" }));
    }
  });

  it("is not offered to somebody who may not manage the board's agents, and is without the right to comment", async () => {
    await open({});
    expect(rules()).toEqual([]);
    cleanup();
    await open({ canMakeRules: true, canComment: false });
    expect(rules()).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });

  it("stands beside Edit and Delete on one's own comment", async () => {
    serve([{ ...words, author: auth.user }]);
    render(<Comments projectId="TP" taskId="t1" canMakeRules />);
    const button = await screen.findByRole("button", { name: "Make It a Rule" });
    expect(within(button.parentElement!).getAllByRole("button").map((each) => each.textContent)).toEqual(["Edit", "Delete", "Make It a Rule"]);
  });

  it("is always seen beside a refusal, while everything else waits for the pointer", async () => {
    serve([words, { ...refusal, author: auth.user }]);
    render(<Comments projectId="TP" taskId="t1" canMakeRules />);
    await screen.findByText("Money is in cents.");
    const waits = (element: Element) => element.closest('[class*="hover:hover"]') !== null;
    expect(rules().map(waits)).toEqual([true, false]);
    expect(["Edit", "Delete"].map((name) => waits(screen.getByRole("button", { name })))).toEqual([true, true]);
  });

  it("gives the focus back to the button it was opened from", async () => {
    await open({ canMakeRules: true });
    rules()[1].focus();
    fireEvent.click(rules()[1]);
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Rule" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(rules()[1]);
  });
});
