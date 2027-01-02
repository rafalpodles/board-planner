// @vitest-environment happy-dom
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ALREADY_ANSWERED, MOVED_SINCE } from "@/lib/task-question-record";
import type { ApiTask, ApiTaskQuestion } from "@/types";

const post = vi.fn();
vi.mock("@/hooks/use-api", () => ({ useApi: () => ({ post }) }));

const { QuestionPanel } = await import("./QuestionPanel");

const COLUMNS = [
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
  canAnswer: true,
  askedAt: new Date(Date.now() - 60_000).toISOString(),
  answer: null,
  ...over,
});

const answeredBy = (by: { _id: string; username: string; fullName: string } | null, over = {}) =>
  question({ state: "answered", canAnswer: false, answer: { option: "Mongo", text: "the cluster is there", by, at: "2027-01-01T10:00:00Z", ...over } as ApiTaskQuestion["answer"] });
const BEN = { _id: "u2", username: "ben", fullName: "Ben Two" };

type Task = ApiTask & { question: ApiTaskQuestion };
const task = (over: object = {}) => ({ _id: "t1", status: "checking", execution: {}, archivedAt: null, question: question(), ...over }) as unknown as Task;

function open(first: Task = task(), { mayMove = true } = {}) {
  const onAnswered = vi.fn(async () => {});
  const onMove = vi.fn(async () => {});
  let reloaded: Task | null = null;
  const view = (now: Task) => (
    <QuestionPanel projectId="TP" task={now} columns={COLUMNS} viewerId="u1" mayMove={mayMove} onAnswered={onAnswered} onMove={onMove}
      onReload={async () => { if (reloaded) act(() => rerender(view(reloaded!))); }} />
  );
  const { rerender } = render(view(first));
  return { onAnswered, onMove, becomes: (now: Task) => rerender(view(now)), afterReload: (now: Task) => { reloaded = now; } };
}

const standing = () => screen.getByTestId("question-panel").dataset.standing;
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
    expect(status()).toMatch(/does not let you answer/);
  });
});

describe("an answered question", () => {
  it("says who answered, what, and that the next run reads it", () => {
    open(task({ status: "todo", question: answeredBy(BEN), handover: { willRun: true } }));
    expect(screen.getByTestId("question-answer").textContent).toMatch(/^Mongothe cluster is thereAnswered by Ben Two · /);
    expect(status()).toBe("The task is in To Do and waits for its assignee's machine. The next run reads this answer.");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says why nothing will run, in the words the task's agent row uses", () => {
    open(task({ status: "todo", question: answeredBy(BEN), handover: { willRun: false, why: "it waits on unfinished blockers (TP-9)" } }));
    expect(screen.getByTestId("question-will-not-run").textContent).toBe("The answer is saved and the task is in To Do, but it waits on unfinished blockers (TP-9).");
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
    expect(status()).toMatch(/somebody else answered first\. To add yours, post it as a comment before the next run starts/);
  });

  it("does not promise a comment will be read once a run already works with that answer", async () => {
    await sendInto(task({ status: "doing", execution: { phase: "Edit" } as never, question: answeredBy(BEN) }), ALREADY_ANSWERED);
    expect(status()).toMatch(/a run is already working with that answer/);
    expect(status()).not.toMatch(/comment/);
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
    expect(status()).toBe("Your answer is still here, and was not sent yet.");
  });

  it("says so when the agent has asked something else since", async () => {
    await sendInto(task({ question: question({ id: "q2", text: "And which version?", options: [] }) }), "There is no such question");
    expect(status()).toMatch(/asked something else since/);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("keep them");
  });

  it("keeps everything and offers to send again when the server cannot be reached", async () => {
    post.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    open();
    write("keep them");
    fireEvent.click(screen.getByRole("radio", { name: /Mongo/ }));
    fireEvent.click(button());
    await waitFor(() => expect(status()).toBe("Your answer was not sent: the server could not be reached. It is still here, so you can send it again."));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("keep them");
    expect((screen.getByRole("radio", { name: /Mongo/ }) as HTMLInputElement).checked).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(button()));
  });
});

describe("a question an answer would be refused for", () => {
  it.each([
    ["moved", { status: "todo" }, /in To Do now, and an answer is taken only in Checking/],
    ["archived", { archivedAt: "2027-01-01T00:00:00Z" }, /Restore the task/],
    ["running", { status: "doing", execution: { phase: "Edit" } as never }, /works without an answer now/],
  ])("offers no answer once the task is %s", (expected, over, says) => {
    open(task({ question: question({ canAnswer: false }), ...over }));
    expect(standing()).toBe(expected);
    expect(screen.queryByRole("button", { name: "Answer and Continue" })).toBeNull();
    expect(status()).toMatch(says);
  });

  it("offers the way back only to somebody who may move the task", () => {
    open(task({ status: "todo", question: question({ canAnswer: false }) }), { mayMove: false });
    expect(screen.queryByRole("button")).toBeNull();
    expect(status()).toMatch(/Somebody who may move it can send it back/);
  });
});
