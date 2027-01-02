// @vitest-environment happy-dom
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AGENT_DOES_NOT_PLAN, ALREADY_ANSWERED, EDITED_SINCE_SHOWN, MOVED_SINCE, NO_AGENT_TO_CARRY_IT_OUT, NO_WAY_BACK, refusalFor } from "@/lib/task-question-record";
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

const BASIS = "b".repeat(64);
const STANDING = { basis: BASIS, edited: false, agentPlans: true, ranSince: false, finished: false };
const PLAN = "## What Changes\n\n1. Add `total()` to **invoice.ts**\n2. Test it";

const question = (over: Partial<ApiTaskQuestion> = {}): ApiTaskQuestion => ({
  id: "q1",
  kind: "plan",
  askedBy: { kind: "worker", stepName: "Plan" },
  text: PLAN,
  reason: "",
  options: [],
  recommended: "",
  state: "open",
  askedIn: "checking",
  returnTo: "todo",
  canAnswer: true,
  askedAt: new Date(Date.now() - 60_000).toISOString(),
  answer: null,
  plan: STANDING,
  ...over,
});

const decidedBy = (by: { _id: string; username: string; fullName: string } | null, over = {}) =>
  question({ state: "answered", canAnswer: false, answer: { option: "", text: "", verdict: "approved", by, at: "2027-01-01T10:00:00Z", ...over } as ApiTaskQuestion["answer"] });
const ME = { _id: "u1", username: "me", fullName: "Me Myself" };
const BEN = { _id: "u2", username: "ben", fullName: "Ben Two" };

type Task = ApiTask & { question: ApiTaskQuestion };
const task = (over: object = {}) => ({ _id: "t1", status: "checking", agent: "a1", execution: {}, archivedAt: null, question: question(), ...over }) as unknown as Task;

function open(first: Task = task(), { mayMove = true, columns = COLUMNS, onMakeRule }: { mayMove?: boolean; columns?: typeof COLUMNS; onMakeRule?: (draft: string) => void } = {}) {
  const onAnswered = vi.fn(async () => {});
  const onMove = vi.fn(async () => {});
  let reloaded: Task | null = null;
  const view = (now: Task) => (
    <QuestionPanel projectId="TP" task={now} columns={columns} viewerId="u1" mayMove={mayMove} onAnswered={onAnswered} onMove={onMove} onMakeRule={onMakeRule}
      onReload={async () => { if (reloaded) act(() => rerender(view(reloaded!))); }} />
  );
  const { rerender } = render(view(first));
  return { onAnswered, onMove, becomes: (now: Task) => rerender(view(now)), afterReload: (now: Task) => { reloaded = now; } };
}

const standing = () => screen.getByTestId("question-panel").dataset.standing;
const status = () => screen.getByTestId("question-status").textContent;
const press = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const write = (value: string) => fireEvent.change(screen.getByRole("textbox"), { target: { value } });
const refusal = (code: number, message: string) => Object.assign(new Error(message), { status: code });

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("a plan that waits for approval", () => {
  it("is shown formatted, and named as an agent's", () => {
    open();
    expect(standing()).toBe("answerable");
    expect(screen.getByRole("region", { name: "Plan from an Agent Plan waits for approval" }).textContent).toContain("Written 1m ago");
    expect(screen.getByTestId("question-headline").textContent).toBe("Plan waits for approval");
    const plan = screen.getByTestId("plan-text");
    expect(plan.querySelector("h3")?.textContent).toBe("What Changes");
    expect(plan.querySelectorAll("li")).toHaveLength(2);
    expect(screen.queryByTestId("question-text")).toBeNull();
  });

  it.each([
    ["approved", "", "Approve", { verdict: "approved", basis: BASIS }],
    ["approved with remarks", "  leave b.ts  ", "Approve with Remarks", { verdict: "approved", basis: BASIS, text: "leave b.ts" }],
    ["rejected", "", "Reject", { verdict: "rejected", basis: BASIS }],
    ["rejected with a reason", "too wide", "Reject", { verdict: "rejected", basis: BASIS, text: "too wide" }],
  ])("is %s", async (_name, words, name, sent) => {
    const reply = task({ status: "todo", question: decidedBy(ME) });
    post.mockResolvedValue(reply);
    const { onAnswered } = open();
    if (words) write(words);
    fireEvent.click(press(name));
    await waitFor(() => expect(onAnswered).toHaveBeenCalledWith(reply));
    expect(post).toHaveBeenCalledExactlyOnceWith("/api/projects/TP/tasks/t1/answer", { question: "q1", ...sent });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("question-headline")));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });

  it("is never approved without the remarks that are written", () => {
    open();
    expect(screen.queryByRole("button", { name: "Approve with Remarks" })).toBeNull();
    write("leave b.ts");
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    write("  ");
    expect(press("Approve").disabled).toBe(false);
  });

  it("says when the task was edited since it was written, and can still be approved", () => {
    open(task({ question: question({ plan: { ...STANDING, edited: true } }) }));
    expect(warned()).toBe("Task edited since. Does the plan still fit?");
    expect(press("Approve").disabled).toBe(false);
  });

  it.each([["has no Plan step", "a1"], ["was taken off the task", null]])("can only be rejected when its agent %s, and says what is missing", (_, agent) => {
    open(task({ agent, question: question({ plan: { ...STANDING, agentPlans: false } }) }));
    expect(warned()).toBe("Choose an agent with a Plan step to approve it.");
    expect(press("Approve").disabled).toBe(true);
    fireEvent.submit(press("Approve").closest("form")!);
    expect(post).not.toHaveBeenCalled();
    expect(press("Reject").disabled).toBe(false);
  });

  it("shows somebody who may not approve it the plan and no buttons", () => {
    open(task({ question: question({ canAnswer: false }) }), { mayMove: false });
    expect(standing()).toBe("no-right");
    expect(screen.getByTestId("plan-text")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(status()).toBe("You need the right to edit and move tasks.");
  });
});

/** Above the plan: below a long one nobody would read it */
function warned() {
  const warning = screen.getByTestId("plan-warning");
  expect(warning.compareDocumentPosition(screen.getByTestId("plan-text")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  return warning.textContent;
}

describe("a plan somebody decided on", () => {
  const handover = { willRun: true };

  it("says who approved it, with their remarks, and nothing that needs no doing", () => {
    open(task({ status: "todo", handover, question: decidedBy(BEN, { text: "leave b.ts" }) }));
    expect(screen.getByTestId("question-headline").textContent).toBe("Approved");
    expect(screen.getByTestId("plan-verdict").textContent).toMatch(/^Remarksleave b\.tsApproved by Ben Two/);
    expect(warned()).toBe("");
    expect(status()).toBe("");
  });

  it("is out of date once the task is edited, whether it waits or is carried out", () => {
    const edited = { ...decidedBy(BEN), plan: { ...STANDING, edited: true } };
    const { becomes } = open(task({ status: "todo", handover, question: edited }));
    expect(screen.getByTestId("question-headline").textContent).toBe("Out of date: the task was edited");
    expect(warned()).toBe("");
    becomes(task({ status: "doing", execution: { workerId: "w1", phase: "Implement" }, question: decidedBy(BEN) }));
    expect(screen.getByTestId("question-headline").textContent).toBe("Approved");
    becomes(task({ status: "doing", execution: { workerId: "w1", phase: "Implement" }, question: edited }));
    expect(screen.getByTestId("question-headline").textContent).toBe("Out of date: the task was edited");
  });

  it("stays approved though the agent has lost its Plan step", () => {
    open(task({ status: "todo", handover, question: { ...decidedBy(BEN), plan: { ...STANDING, agentPlans: false } } }));
    expect(screen.getByTestId("question-headline").textContent).toBe("Approved");
    expect(warned()).toBe("");
  });

  it("says so when nothing will run", () => {
    open(task({ status: "todo", handover: { willRun: false, why: "it has no assignee" }, question: decidedBy(BEN) }));
    expect(warned()).toBe("Nothing will run it yet. See the Agent field in All Details.");
  });

  it("is used up once the task was finished", () => {
    open(task({ status: "todo", handover, question: { ...decidedBy(BEN), plan: { ...STANDING, finished: true, edited: true } } }));
    expect(screen.getByTestId("question-headline").textContent).toBe("Approved, task finished");
    expect(warned()).toBe("");
  });

  it("offers what was written about it as a rule of the board", () => {
    const onMakeRule = vi.fn();
    open(task({ question: decidedBy(BEN, { verdict: "rejected", text: "too wide" }) }), { onMakeRule });
    fireEvent.click(press("Make It a Rule"));
    expect(onMakeRule.mock.calls).toEqual([["too wide"]]);
  });

  it("stays where it is when rejected, with the way back for a new one", async () => {
    const { onMove } = open(task({ question: decidedBy(BEN, { verdict: "rejected", text: "too wide" }) }));
    expect(screen.getByTestId("question-headline").textContent).toBe("Rejected");
    expect(screen.getByTestId("plan-verdict").textContent).toMatch(/^Whytoo wideRejected by Ben Two/);
    expect(status()).toBe("");
    fireEvent.click(press("Move to To Do for a New Plan"));
    await waitFor(() => expect(onMove).toHaveBeenCalledWith("todo"));
  });

  it("says when a rejected one is back in work and nothing will run", () => {
    const rejected = decidedBy(BEN, { verdict: "rejected" });
    const { becomes } = open(task({ status: "todo", handover, question: rejected }));
    expect(warned() + status()!).toBe("");
    becomes(task({ status: "todo", handover: { willRun: false, why: "it has no assignee" }, question: rejected }));
    expect(warned()).toBe("Nothing will run it yet. See the Agent field in All Details.");
  });

  it("goes back to an approved column the board still has", () => {
    open(task({ question: { ...decidedBy(BEN, { verdict: "rejected" }), returnTo: "gone" } }));
    expect(press("Move to To Do for a New Plan")).toBeTruthy();
  });

  it("offers no way back after a run that came later, nor to somebody who may not move the task", () => {
    const rejected = decidedBy(BEN, { verdict: "rejected" });
    open(task({ question: { ...rejected, plan: { ...STANDING, ranSince: true } } }));
    expect(screen.queryByRole("button")).toBeNull();
    cleanup();
    open(task({ question: rejected }), { mayMove: false });
    expect(screen.queryByRole("button")).toBeNull();
    expect(status()).toBe("");
  });

  it("offers no new plan while the task is archived", () => {
    open(task({ archivedAt: "2027-01-01T10:00:00Z", question: decidedBy(BEN, { verdict: "rejected" }) }));
    expect(screen.queryByRole("button")).toBeNull();
    expect(status()).toBe("");
  });

  it.each([
    ["taken", { status: "doing", hold: { over: false, user: { _id: "u9", username: "cy" }, client: "A Tool", since: "2027-01-01T10:00:00Z" } }, "Not decided: the task was taken by cy", "To decide, take the task back."],
    ["moved", { status: "doing" }, "Not decided: the task was moved", ""],
    ["archived", { archivedAt: "2027-01-01T10:00:00Z" }, "Not decided: the task is archived", "Restore it to decide."],
    ["new-run", { status: "doing", execution: { workerId: "w1", phase: "Plan" } }, "Not decided: a new run started", ""],
  ])("says in one line that it was %s, and what to do", (is, over, headline, line) => {
    open(task({ question: question({ canAnswer: false }), ...over }));
    expect(standing()).toBe(is);
    expect(screen.getByTestId("question-headline").textContent).toBe(headline);
    expect(status()).toBe(line);
    cleanup();
    open(task({ question: question({ canAnswer: false }), ...over }), { mayMove: false });
    expect(status()).toBe(is === "new-run" ? "" : "You need the right to edit and move tasks.");
  });

  it("says when its column was removed", () => {
    open(task({ status: "todo", question: question({ canAnswer: false, askedIn: "gone" }) }));
    expect(screen.getByTestId("question-headline").textContent).toBe("Not decided: its column was removed");
    expect(status()).toBe("");
  });
});

describe("a decision that is not taken", () => {
  it("says somebody else decided first, and keeps the remarks", async () => {
    post.mockRejectedValue(refusal(409, refusalFor({ kind: "plan" }, ALREADY_ANSWERED)));
    const { afterReload } = open();
    afterReload(task({ status: "todo", handover: { willRun: true }, question: decidedBy(BEN) }));
    write("leave b.ts");
    fireEvent.click(press("Approve with Remarks"));
    await waitFor(() => expect(status()).toBe("Not saved: somebody decided first. Post your remarks as a comment for the next run."));
    expect(screen.getByTestId("question-unsent").textContent).toContain("leave b.ts");
  });

  it("says why even when nothing was written, and lets the same person try again", async () => {
    post.mockRejectedValue(refusal(409, EDITED_SINCE_SHOWN));
    const { afterReload } = open();
    afterReload(task({ question: question({ plan: { ...STANDING, basis: "c".repeat(64), edited: true } }) }));
    fireEvent.click(press("Approve"));
    await waitFor(() => expect(status()).toBe("Not saved: the task was edited."));
    post.mockResolvedValue(task({ question: decidedBy(ME) }));
    fireEvent.click(press("Approve"));
    await waitFor(() => expect(post).toHaveBeenLastCalledWith(expect.any(String), { question: "q1", verdict: "approved", basis: "c".repeat(64) }));
  });

  it.each([
    ["Reject", "approved", "Not saved: you already approved it."],
    ["Approve", "rejected", "Not saved: you already rejected it."],
  ] as const)("says so when %s comes after the same person %s it in another tab", async (name, verdict, words) => {
    post.mockRejectedValue(refusal(409, refusalFor({ kind: "plan" }, ALREADY_ANSWERED)));
    open().afterReload(task({ question: decidedBy(ME, { verdict }) }));
    fireEvent.click(press(name));
    await waitFor(() => expect(status()).toBe(words));
  });

  it("does not take the other decision with the same words for the one that was sent", async () => {
    post.mockRejectedValue(refusal(409, refusalFor({ kind: "plan" }, ALREADY_ANSWERED)));
    open().afterReload(task({ question: decidedBy(ME, { text: "too wide" }) }));
    write("too wide");
    fireEvent.click(press("Reject"));
    await waitFor(() => expect(status()).toBe("Not saved: you already approved it."));
    expect(screen.getByTestId("question-unsent").textContent).toContain("too wide");
  });

  it.each([
    [AGENT_DOES_NOT_PLAN, "Not saved: the agent has no Plan step."],
    [NO_AGENT_TO_CARRY_IT_OUT, "Not saved: the task has no agent."],
  ])("says what is missing, since trying again would not help: %s", async (message, words) => {
    post.mockRejectedValue(refusal(409, message));
    open().afterReload(task({ question: question({ plan: { ...STANDING, agentPlans: false } }) }));
    fireEvent.click(press("Approve"));
    await waitFor(() => expect(status()).toBe(words));
  });

  it("calls a decision saved whose reply was lost", async () => {
    post.mockRejectedValue(refusal(409, refusalFor({ kind: "plan" }, ALREADY_ANSWERED)));
    const { afterReload } = open();
    afterReload(task({ status: "todo", handover: { willRun: true }, question: decidedBy(ME) }));
    fireEvent.click(press("Approve"));
    await waitFor(() => expect(screen.getByTestId("question-headline").textContent).toBe("Approved"));
    expect(status()).toBe("");
    expect(screen.queryByTestId("question-unsent")).toBeNull();
  });

  it("says where the remarks can go once a new run has started", async () => {
    const { becomes } = open();
    write("leave b.ts");
    becomes(task({ status: "doing", execution: { workerId: "w1", phase: "Plan" }, question: question({ canAnswer: false }) }));
    expect(status()).toBe("Post your remarks as a comment for the next run.");
    expect(screen.getByTestId("question-unsent").textContent).toBe("Not Sentleave b.ts");
  });

  it("names the column that is missing, since trying again would not help", async () => {
    post.mockRejectedValue(refusal(409, NO_WAY_BACK));
    open().afterReload(task());
    fireEvent.click(press("Approve"));
    await waitFor(() => expect(status()).toBe("Not saved: the board has no approved column."));
  });

  it("offers the way back when the task was moved", async () => {
    post.mockRejectedValue(refusal(409, refusalFor({ kind: "plan" }, MOVED_SINCE)));
    const { afterReload, onMove } = open();
    afterReload(task({ status: "doing", question: question({ canAnswer: false }) }));
    fireEvent.click(press("Reject"));
    await waitFor(() => expect(standing()).toBe("moved"));
    expect(status()).toBe("");
    fireEvent.click(press("Move Back to Checking"));
    await waitFor(() => expect(onMove).toHaveBeenCalledWith("checking"));
  });

  it("can be sent again when the server cannot be reached", async () => {
    post.mockRejectedValue(new TypeError("Failed to fetch"));
    open();
    fireEvent.click(press("Approve"));
    await waitFor(() => expect(status()).toBe("Not saved. Try again."));
    expect(press("Approve").disabled).toBe(false);
  });

  it.each([["Reject"], ["Approve"]])("gives the focus back to %s when that is what failed, so Enter repeats the same decision", async (name) => {
    post.mockRejectedValue(new TypeError("Failed to fetch"));
    open();
    press(name).focus();
    fireEvent.click(press(name));
    await waitFor(() => expect(status()).toBe("Not saved. Try again."));
    await waitFor(() => expect(document.activeElement).toBe(press(name)));
  });

  it("says that a newer plan took the place of the one decided on", async () => {
    post.mockRejectedValue(refusal(409, "The task no longer waits on that plan."));
    const { afterReload } = open();
    afterReload(task({ question: question({ id: "q2", text: "Another" }) }));
    write("leave b.ts");
    fireEvent.click(press("Reject"));
    await waitFor(() => expect(status()).toBe("Not saved: there is a newer plan."));
  });

  it("does not blame the reader's plan when an agent session had the task", async () => {
    const holdConflict = { user: { _id: "u9", username: "cy" }, client: "A Tool", since: "2027-01-01T10:00:00Z" };
    post.mockRejectedValue(Object.assign(refusal(409, "held"), { body: { holdConflict } }));
    const { afterReload } = open();
    afterReload(task());
    fireEvent.click(press("Approve"));
    await waitFor(() => expect(status()).toBe("Not saved: the task was taken by cy."));
  });

  it("keeps remarks written for one plan from passing unseen to the next", () => {
    const { becomes } = open();
    write("leave b.ts");
    becomes(task({ question: question({ id: "q2", text: "Another" }) }));
    expect(status()).toBe("This plan is newer than your remarks.");
  });
});
