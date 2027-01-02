// @vitest-environment happy-dom
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ALREADY_ANSWERED, MOVED_SINCE, NO_WAY_BACK, RUN_SINCE } from "@/lib/task-question-record";
import type { ApiTask, ApiTaskQuestion } from "@/types";
import type { AnyColumn } from "@/lib/columns";

const post = vi.fn();
vi.mock("@/hooks/use-api", () => ({ useApi: () => ({ post }) }));

const { QuestionPanel } = await import("./QuestionPanel");

const COLUMNS: AnyColumn[] = [
  { id: "todo", label: "To Do", role: "approved" as const, color: "blue", order: 0 },
  { id: "doing", label: "Doing", role: "active" as const, color: "blue", order: 1 },
  { id: "checking", label: "Checking", role: "review" as const, color: "blue", order: 2, triggersPmReview: true },
  { id: "done", label: "Done", role: "done" as const, color: "blue", order: 3 },
];

const question = (over: Partial<ApiTaskQuestion> = {}): ApiTaskQuestion => ({
  id: "q1",
  kind: "question",
  askedBy: { kind: "worker", step: "implement", stepName: "Implement" } as ApiTaskQuestion["askedBy"],
  text: "Which **database**?\n<b>Really</b>",
  reason: "The _schema_ depends on it",
  options: ["Postgres", "Mongo"],
  recommended: "Postgres",
  state: "open",
  askedIn: "checking",
  returnTo: "todo",
  canAnswer: true,
  askedAt: new Date(Date.now() - 60_000).toISOString(),
  answer: null,
  ...over,
});

const answeredBy = (by: { _id: string; username: string; fullName: string } | null, over = {}) =>
  question({ state: "answered", canAnswer: false, answer: { option: "Mongo", text: "the cluster is there", by, at: "2027-01-01T10:00:00Z", ...over } as ApiTaskQuestion["answer"] });
const ME = { _id: "u1", username: "me", fullName: "Me Myself" };
const BEN = { _id: "u2", username: "ben", fullName: "Ben Two" };

type Task = ApiTask & { question: ApiTaskQuestion };
const task = (over: object = {}) => ({ _id: "t1", status: "checking", execution: {}, archivedAt: null, question: question(), ...over }) as unknown as Task;

function open(first: Task = task(), { mayMove = true, columns = COLUMNS, held = false, onMakeRule }: { mayMove?: boolean; columns?: AnyColumn[]; held?: boolean; onMakeRule?: (draft: string) => void } = {}) {
  const onAnswered = vi.fn(async () => {});
  const onMove = vi.fn(async () => {});
  let reloaded: Task | null = null;
  const view = (now: Task) => (
    <QuestionPanel projectId="TP" task={now} columns={columns} viewerId="u1" mayMove={mayMove} held={held} onAnswered={onAnswered} onMove={onMove} onMakeRule={onMakeRule}
      onReload={async () => { if (reloaded) act(() => rerender(view(reloaded!))); }} />
  );
  const { rerender } = render(view(first));
  return { onAnswered, onMove, becomes: (now: Task) => rerender(view(now)), afterReload: (now: Task) => { reloaded = now; } };
}

const standing = () => screen.getByTestId("question-panel").dataset.standing;
const headline = () => screen.getByTestId("question-headline").textContent;
const status = () => screen.getByTestId("question-status").textContent;
const button = () => screen.getByRole("button", { name: "Answer and Continue" }) as HTMLButtonElement;
const write = (value: string) => fireEvent.change(screen.getByRole("textbox"), { target: { value } });
const refusal = (code: number, message: string) => Object.assign(new Error(message), { status: code });

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("an open question", () => {
  it("shows what was asked, why, the options and the recommended one, as the plain text it is", () => {
    open();
    expect(screen.getByTestId("question-text").textContent).toBe("Which **database**?\n<b>Really</b>");
    expect(screen.getByTestId("question-reason").textContent).toBe("Why it matters: The _schema_ depends on it");
    expect(screen.getByTestId("question-panel").querySelector("b, strong, em")).toBeNull();
    const options = within(screen.getByRole("group", { name: "Choose an Option" })).getAllByRole("radio");
    expect(options.map((each) => each.closest("label")!.textContent)).toEqual(["PostgresRecommended", "Mongo"]);
    expect(options.some((each) => (each as HTMLInputElement).checked)).toBe(false);
    expect(button().disabled).toBe(true);
  });

  it.each([
    ["a choice alone", () => fireEvent.click(screen.getByRole("radio", { name: /Mongo/ })), { option: "Mongo" }],
    ["words alone", () => write("  neither  "), { text: "neither" }],
    ["a choice with a note", () => { fireEvent.click(screen.getByRole("radio", { name: /Postgres/ })); write("v17"); }, { option: "Postgres", text: "v17" }],
  ])("is answered by %s", async (_name, fill, sent) => {
    const reply = task({ status: "todo", question: answeredBy(BEN) });
    post.mockResolvedValue(reply);
    const { onAnswered } = open();
    fill();
    fireEvent.click(button());
    await waitFor(() => expect(onAnswered).toHaveBeenCalledWith(reply));
    expect(post).toHaveBeenCalledWith("/api/projects/TP/tasks/t1/answer", { question: "q1", ...sent });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("question-headline")));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(button().disabled).toBe(true);
  });

  it("lets a choice be taken back", () => {
    open();
    fireEvent.click(screen.getByRole("radio", { name: /Mongo/ }));
    fireEvent.click(screen.getByRole("button", { name: "Clear the Choice" }));
    expect((screen.getByRole("radio", { name: /Mongo/ }) as HTMLInputElement).checked).toBe(false);
    expect(button().disabled).toBe(true);
  });

  it("asks for words where there are no options", () => {
    open(task({ question: question({ options: [], recommended: "" }) }));
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Your Answer" })).toBeTruthy();
  });

  it("shows somebody who may not answer the question and no way to answer", () => {
    open(task({ question: question({ canAnswer: false }) }), { mayMove: false });
    expect(standing()).toBe("no-right");
    expect(screen.getByTestId("question-options").textContent).toContain("Postgres");
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(headline()).toBe("An agent needs an answer");
    expect(status()).toBe("To answer, you need the right to edit and move tasks.");
  });
});

describe("an answered question", () => {
  it("says who answered and what, and nothing more while a run is on its way", () => {
    open(task({ status: "todo", question: answeredBy(BEN), handover: { willRun: true } }));
    expect(screen.getByTestId("question-answer").textContent).toMatch(/^Mongothe cluster is thereAnswered by Ben Two · /);
    expect(headline()).toBe("Answered");
    expect(status()).toBe("");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("sends the reader to the Agent field when nothing will run", () => {
    open(task({ status: "todo", question: answeredBy(BEN), handover: { willRun: false, why: "it waits on unfinished blockers (TP-9)" } }));
    expect(screen.getByTestId("question-will-not-run").textContent).toBe("Nothing will run it yet. See the Agent field in All Details.");
  });

  it("keeps the options beside an answer in words, and names an answerer who is gone", () => {
    open(task({ question: answeredBy(null, { option: "", text: "the second one" }) }));
    expect(screen.getByTestId("question-options").textContent).toContain("Mongo");
    expect(screen.getByTestId("question-answer").textContent).toContain("Answered by Deleted user");
  });
});

describe("an answer that is not taken", () => {
  async function sendInto(now: Task, message: string) {
    post.mockRejectedValue(refusal(409, message));
    const view = open();
    view.afterReload(now);
    write("keep them");
    fireEvent.click(button());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("question-headline")));
    return view;
  }

  it("keeps what was written when somebody else answered first, and says how to add it", async () => {
    await sendInto(task({ status: "todo", question: answeredBy(BEN), handover: { willRun: true } }), ALREADY_ANSWERED);
    expect(screen.getByTestId("question-unsent").textContent).toContain("keep them");
    expect(status()).toBe("Not sent: somebody answered first. Post your answer as a comment for the next run.");
  });

  it("says only that somebody else was first when no run will read a comment", async () => {
    await sendInto(task({ status: "doing", execution: { phase: "Edit" } as never, question: answeredBy(BEN) }), ALREADY_ANSWERED);
    expect(status()).toBe("Not sent: somebody answered first.");
    expect(screen.getByTestId("question-unsent").textContent).toContain("keep them");
  });

  it("tells somebody who answered in another window so, beside the answer that is saved", async () => {
    await sendInto(task({ status: "todo", question: answeredBy(ME), handover: { willRun: true } }), ALREADY_ANSWERED);
    expect(status()).toBe("Not sent: you already answered. Post your answer as a comment for the next run.");
    expect(screen.getByTestId("question-answer").textContent).toContain("the cluster is there");
    expect(screen.getByTestId("question-unsent").textContent).toContain("keep them");
  });

  it("calls nothing unsent when the saved answer is this very one", async () => {
    await sendInto(task({ status: "todo", question: answeredBy(ME, { option: "", text: "keep them" }) }), ALREADY_ANSWERED);
    expect(headline()).toBe("Answered");
    expect(status()).toBe("");
    expect(screen.queryByTestId("question-unsent")).toBeNull();
  });

  it.each([
    ["the same words from somebody else", answeredBy(BEN, { option: "", text: "keep them" })],
    ["the same words with a choice", answeredBy(ME, { text: "keep them" })],
    ["other words", answeredBy(ME, { option: "", text: "drop them" })],
  ])("still calls it unsent beside %s", async (_name, saved) => {
    await sendInto(task({ status: "todo", question: saved }), ALREADY_ANSWERED);
    expect(screen.getByTestId("question-unsent").textContent).toContain("keep them");
  });

  it("offers the way back when the task was moved, and has the text ready once it is there", async () => {
    const { onMove, becomes } = await sendInto(task({ status: "todo", question: question({ canAnswer: false }) }), MOVED_SINCE);
    expect(standing()).toBe("moved");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByTestId("question-unsent").textContent).toContain("keep them");

    fireEvent.click(screen.getByRole("button", { name: "Move Back to Checking" }));
    await waitFor(() => expect(onMove).toHaveBeenCalledWith("checking"));
    becomes(task());
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("keep them");
    expect(status()).toBe("Not sent. Try again.");
    write("");
    expect(status()).toBe("");
  });

  it("does not move it back while the list it is in has only just moved", () => {
    const { onMove } = open(task({ status: "todo", question: question({ canAnswer: false }) }), { held: true });
    fireEvent.click(screen.getByRole("button", { name: "Move Back to Checking" }));
    expect(onMove).not.toHaveBeenCalled();
  });

  it("says who took the task, keeps the words, and does not call it moved", async () => {
    const hold = { user: BEN, client: "Claude Code", since: "2027-01-02T04:06:07.890Z", over: false };
    post.mockRejectedValue(Object.assign(refusal(409, "TP-1 is held by Ben Two (@ben) through Claude Code"), { body: { holdConflict: hold } }));
    const view = open();
    view.afterReload(task({ status: "doing", question: question({ canAnswer: false }), hold }));
    write("keep them");
    fireEvent.click(button());
    await waitFor(() => expect(standing()).toBe("taken"));
    expect(headline()).toBe("Not answered: the task was taken by Ben Two");
    expect(status()).toBe("To answer, take the task back.");
    expect(screen.getByTestId("question-panel").textContent).not.toMatch(/moved/i);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByTestId("question-unsent").textContent).toContain("keep them");

    view.becomes(task());
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("keep them");
    expect(status()).toBe("Not sent: the task was taken by Ben Two.");
    view.becomes(task({ status: "doing", question: question({ canAnswer: false }), hold: { ...hold, over: true } }));
    expect(standing()).toBe("moved");
  });

  it("names the column that is missing, since sending again would not help", async () => {
    await sendInto(task(), NO_WAY_BACK);
    expect(status()).toBe("Not sent: the board has no approved column.");
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("keep them");
  });

  it("sends the words to a comment when a new run started", async () => {
    await sendInto(task({ status: "doing", execution: { phase: "Edit" } as never, question: question({ canAnswer: false, state: "closed" }) }), RUN_SINCE);
    expect(headline()).toBe("Not answered: a new run started");
    expect(status()).toBe("Post your answer as a comment for the next run.");
    expect(screen.getByTestId("question-unsent").textContent).toContain("keep them");
  });

  it("does so for somebody still typing when that run starts", () => {
    const { becomes } = open();
    write("keep th");
    becomes(task({ status: "doing", execution: { phase: "Edit" } as never, question: question({ canAnswer: false }) }));
    expect(status()).toBe("Post your answer as a comment for the next run.");
  });

  it("says so when the agent has asked something else since, keeping the words and not the choice", async () => {
    post.mockRejectedValue(refusal(409, "There is no such question"));
    const view = open();
    view.afterReload(task({ question: question({ id: "q2", text: "And which version?" }) }));
    fireEvent.click(screen.getByRole("radio", { name: /Mongo/ }));
    write("keep them");
    fireEvent.click(button());
    await waitFor(() => expect(status()).toBe("Not sent: the agent asked something new."));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("keep them");
    expect(screen.getAllByRole("radio").some((each) => (each as HTMLInputElement).checked)).toBe(false);
    write("keep them, for 17");
    expect(status()).toBe("");
  });

  it("keeps everything and offers to send again when the server cannot be reached", async () => {
    post.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    open();
    write("keep them");
    fireEvent.click(screen.getByRole("radio", { name: /Mongo/ }));
    fireEvent.click(button());
    await waitFor(() => expect(status()).toBe("Not sent. Try again."));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("keep them");
    expect((screen.getByRole("radio", { name: /Mongo/ }) as HTMLInputElement).checked).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(button()));
  });

  it("takes the focus back to the button from within the card", async () => {
    let fail = (_error: Error) => {};
    post.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
    open();
    write("keep them");
    fireEvent.click(button());
    screen.getByRole("textbox").focus();
    await act(async () => fail(new TypeError("Failed to fetch")));
    expect(document.activeElement).toBe(button());
  });

  async function failedToSend() {
    post.mockRejectedValueOnce(refusal(500, "could not save"));
    const view = open();
    write("keep them");
    fireEvent.click(button());
    await waitFor(() => expect(status()).toBe("Not sent. Try again."));
    return view;
  }

  it.each([
    ["another question", { question: question({ id: "q2" }) }],
    ["a card that takes no answer now", { status: "todo", question: question({ canAnswer: false }) }],
  ])("does not carry the failure over to %s", async (_name, over) => {
    const { becomes } = await failedToSend();
    becomes(task(over));
    expect(status()).not.toContain("Not sent");
  });

  it("drops the failure and holds the words still while it is sent again", async () => {
    await failedToSend();
    let answer = (_reply: Task) => {};
    post.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    fireEvent.click(button());
    expect(status()).toBe("Sending your answer…");
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).readOnly).toBe(true);
    await act(async () => answer(task({ status: "todo", question: answeredBy(ME) })));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).readOnly).toBe(false);
  });
});

describe("a card that changes under somebody who writes", () => {
  it("drops the choice and keeps the words when the agent asks something else, and says so", () => {
    const { becomes } = open();
    fireEvent.click(screen.getByRole("radio", { name: /Mongo/ }));
    write("keep them");
    becomes(task({ question: question({ id: "q2" }) }));
    expect((screen.getByRole("radio", { name: /Mongo/ }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("keep them");
    expect(status()).toBe("The agent asked something new.");
  });

  describe("when the answer was saved and only its reply was lost", () => {
    const SAVED = answeredBy(ME, { option: "Mongo", text: "keep them" });
    const next = (earlier = SAVED) => task({ question: question({ id: "q2" }), earlierQuestions: [earlier] });
    async function lost() {
      post.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      const view = open();
      fireEvent.click(screen.getByRole("radio", { name: /Mongo/ }));
      write("keep them ");
      fireEvent.click(button());
      await waitFor(() => expect(status()).toBe("Not sent. Try again."));
      return view;
    }
    function expectAnEmptyForm() {
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
      expect(screen.getAllByRole("radio").some((each) => (each as HTMLInputElement).checked)).toBe(false);
      expect(button().disabled).toBe(true);
      expect(status()).toBe("");
    }

    it("starts the next question with an empty form", async () => {
      (await lost()).becomes(next());
      expectAnEmptyForm();
    });

    it("does so after a second try was told that it is answered", async () => {
      const view = await lost();
      post.mockRejectedValueOnce(refusal(409, ALREADY_ANSWERED));
      view.afterReload(task({ status: "todo", question: SAVED }));
      fireEvent.click(button());
      await waitFor(() => expect(headline()).toBe("Answered"));
      expect(status()).toBe("");
      view.becomes(next());
      expectAnEmptyForm();
    });

    it("does so for a choice without words", async () => {
      const saved = answeredBy(ME, { option: "Mongo", text: "" });
      post.mockRejectedValueOnce(refusal(409, ALREADY_ANSWERED));
      const view = open();
      view.afterReload(task({ status: "todo", question: saved }));
      fireEvent.click(screen.getByRole("radio", { name: /Mongo/ }));
      fireEvent.click(button());
      await waitFor(() => expect(headline()).toBe("Answered"));
      expect(status()).toBe("");
      view.becomes(next(saved));
      expectAnEmptyForm();
    });

    it("does so when the second try already finds the next question", async () => {
      const view = await lost();
      post.mockRejectedValueOnce(refusal(409, "There is no such question"));
      view.afterReload(next());
      fireEvent.click(button());
      await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("question-headline")));
      expectAnEmptyForm();
    });

    it.each([
      ["somebody else's", answeredBy(BEN, { option: "Mongo", text: "keep them" })],
      ["another choice", answeredBy(ME, { option: "Postgres", text: "keep them" })],
      ["in other words", answeredBy(ME, { option: "Mongo", text: "drop them" })],
    ])("keeps the words when the saved answer is %s", async (_name, saved) => {
      (await lost()).becomes(next(saved));
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value.trim()).toBe("keep them");
      expect(status()).toBe("The agent asked something new.");
    });
  });

  describe("when part of the form is the answer saved to the question before", () => {
    function ontoTheNext(saved: ApiTaskQuestion, words: string, choice = /Mongo/) {
      const view = open();
      fireEvent.click(screen.getByRole("radio", { name: choice }));
      write(words);
      view.becomes(task({ status: "todo", question: saved }));
      expect(screen.getByTestId("question-unsent").textContent).toContain(words);
      view.becomes(task({ question: question({ id: "q2" }), earlierQuestions: [saved] }));
    }
    const text = () => (screen.getByRole("textbox") as HTMLTextAreaElement).value;

    it("keeps a note that is written on for the next question", () => {
      ontoTheNext(answeredBy(ME, { option: "Mongo", text: "" }), "only for new rows");
      write("only for new rows!");
      expect(text()).toBe("only for new rows!");
      expect(button().disabled).toBe(false);
    });

    it("takes a choice for the next question and keeps the words beside it", () => {
      ontoTheNext(answeredBy(ME, { option: "", text: "v17" }), "v17");
      fireEvent.click(screen.getByRole("radio", { name: /Postgres/ }));
      expect((screen.getByRole("radio", { name: /Postgres/ }) as HTMLInputElement).checked).toBe(true);
      expect(text()).toBe("v17");
    });

    it("keeps both when the choice for the next question completes the old answer", () => {
      ontoTheNext(answeredBy(ME, { option: "Mongo", text: "v17" }), "v17", /Postgres/);
      fireEvent.click(screen.getByRole("radio", { name: /Mongo/ }));
      expect((screen.getByRole("radio", { name: /Mongo/ }) as HTMLInputElement).checked).toBe(true);
      expect(text()).toBe("v17");
    });

    it("keeps words for the next question that complete the old answer", () => {
      ontoTheNext(answeredBy(ME, { option: "Mongo", text: "v17" }), "v16");
      write("v17");
      expect(text()).toBe("v17");
    });
  });

  it("sends no option the question no longer has", async () => {
    const { becomes } = open();
    fireEvent.click(screen.getByRole("radio", { name: /Mongo/ }));
    becomes(task({ question: question({ options: ["Postgres", "MySQL"] }) }));
    expect(button().disabled).toBe(true);
    write("neither");
    post.mockResolvedValue(task());
    fireEvent.click(button());
    await waitFor(() => expect(post).toHaveBeenCalledWith("/api/projects/TP/tasks/t1/answer", { question: "q1", text: "neither" }));
  });

  it("leaves the focus where the reader has taken it", async () => {
    const elsewhere = document.body.appendChild(document.createElement("button"));
    let answer = (_reply: Task) => {};
    post.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const { onAnswered } = open();
    write("keep them");
    fireEvent.click(button());
    elsewhere.focus();
    await act(async () => answer(task({ status: "todo", question: answeredBy(ME) })));
    expect(onAnswered).toHaveBeenCalled();
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });
});

describe("the column a question was asked in", () => {
  const SINCE = [...COLUMNS.map((column) => ({ ...column, triggersPmReview: false })), { id: "triage", label: "Triage", role: "review" as const, color: "blue", order: 4, triggersPmReview: true }];

  it("stays the one to answer in when the board sends questions elsewhere by now", () => {
    open(task(), { columns: SINCE });
    expect(standing()).toBe("answerable");
    cleanup();
    const { onMove } = open(task({ status: "triage", question: question({ canAnswer: false }) }), { columns: SINCE });
    expect(standing()).toBe("moved");
    expect(status()).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Move Back to Checking" }));
    expect(onMove).toHaveBeenCalledWith("checking");
  });

  it.each([
    ["moved", { status: "todo", question: question({ canAnswer: false }) }],
    ["archived", { archivedAt: "2027-01-01T00:00:00Z", question: question({ canAnswer: false }) }],
    ["left in it", {}],
  ])("closes the card once it is gone, with the task %s", (_name, over) => {
    open(task(over), { columns: SINCE.filter((column) => column.id !== "checking") });
    expect(standing()).toBe("closed");
    expect(headline()).toBe("Not answered: its column was removed");
    expect(status()).toBe("Post your answer as a comment for the next run.");
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("a question an answer would be refused for", () => {
  it.each([
    ["moved", "Not answered: the task was moved", "", { status: "todo" }],
    ["archived", "Not answered: the task is archived", "Restore it to answer.", { archivedAt: "2027-01-01T00:00:00Z" }],
    ["new-run", "Not answered: a new run started", "", { status: "doing", execution: { phase: "Edit" } as never }],
    ["new-run", "Not answered: a new run started", "", { question: question({ canAnswer: false, state: "closed" }) }],
  ])("offers no answer and says why in a line: %s", (expected, title, line, over) => {
    open(task({ question: question({ canAnswer: false }), ...over }));
    expect(standing()).toBe(expected);
    expect(screen.queryByRole("button", { name: "Answer and Continue" })).toBeNull();
    expect(headline()).toBe(title);
    expect(status()).toBe(line);
  });

  it("offers the way back only to somebody who may move the task", () => {
    open(task({ status: "todo", question: question({ canAnswer: false }) }), { mayMove: false });
    expect(screen.queryByRole("button")).toBeNull();
    expect(status()).toBe("To answer, you need the right to edit and move tasks.");
  });
});

describe("a question an agent session asked about the task it holds (BP-1270)", () => {
  const asked = (over: Partial<ApiTaskQuestion> = {}) => question({ askedBy: { kind: "session", stepName: "" }, askedIn: "doing", ...over });
  const held = (over: object = {}) => task({ status: "doing", question: asked(), ...over });
  const answer = () => screen.getByRole("button", { name: "Answer" });

  it("is answered with Answer, since nothing starts from it", async () => {
    post.mockResolvedValue({ _id: "t1" });
    const { onAnswered } = open(held());
    expect(headline()).toBe("An agent needs an answer");
    write("Keep them");
    fireEvent.click(answer());
    await waitFor(() => expect(onAnswered).toHaveBeenCalled());
    expect(post).toHaveBeenCalledWith("/api/projects/TP/tasks/t1/answer", { question: "q1", text: "Keep them" });
    expect(screen.queryByRole("button", { name: "Answer and Continue" })).toBeNull();
  });

  it("is still answered in another active column, or once its column is gone", () => {
    open(held({ status: "todo", question: asked({ askedIn: "removed" }) }));
    expect(standing()).toBe("answerable");
  });

  it("offers no answer to somebody who may not move the task", () => {
    open(held({ question: asked({ canAnswer: false }) }), { mayMove: false });
    expect(screen.queryByRole("button")).toBeNull();
    expect(status()).toBe("To answer, you need the right to edit and move tasks.");
  });

  it("says in the title that the agent stopped waiting, and nothing more until words are left unsent", async () => {
    const { afterReload } = open(held());
    write("Keep them");
    const gone = held({ status: "todo", question: asked({ state: "closed", canAnswer: false }) });
    post.mockRejectedValue(refusal(409, "The agent stopped waiting for an answer."));
    afterReload(gone);
    fireEvent.click(answer());
    await waitFor(() => expect(headline()).toBe("Not answered: the agent stopped waiting"));
    expect(status()).toBe("Post your answer as a comment.");
    expect(screen.getByTestId("question-unsent").textContent).toContain("Keep them");
    cleanup();
    open(gone);
    expect(status()).toBe("");
  });
});

describe("making an answer a rule of the board (BP-1277)", () => {
  const offered = () => screen.queryByRole("button", { name: "Make It a Rule" });

  it("is offered once the question is answered, and never on one that is open or closed without an answer", () => {
    const onMakeRule = vi.fn();
    const { becomes } = open(task(), { onMakeRule });
    expect(offered()).toBeNull();
    becomes(task({ question: question({ state: "closed", canAnswer: false }) }));
    expect(offered()).toBeNull();
    becomes(task({ status: "todo", question: answeredBy(BEN) }));
    fireEvent.click(offered()!);
    expect(onMakeRule.mock.calls).toEqual([["the cluster is there"]]);
  });

  it("is not offered to somebody who may not make one", () => {
    open(task({ status: "todo", question: answeredBy(BEN) }));
    expect(offered()).toBeNull();
  });
});
