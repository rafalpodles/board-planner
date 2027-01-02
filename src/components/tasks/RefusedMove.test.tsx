// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMoveQuestion, type MoveAnswers, type MoveQuestions } from "@/hooks/use-move-question";
import { BulkMoveRefused, MoveQuestionDialog } from "./RefusedMove";

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const refused = (body: object, status = 409) => Object.assign(new Error("no"), { status, body });
const RULES = refused({
  ruleConflict: {
    column: { id: "done", label: "Done" },
    missing: [
      { rule: "merged", reason: "no_pull_request", text: "no pull request is linked to it" },
      { rule: "checklist", reason: "unticked", text: "2 of its 3 acceptance criteria are not ticked", open: 2 },
    ],
  },
});
const HELD = refused({ runConflict: { workerId: "w1", workerName: "mac-mini", phase: "agent", phaseAt: null } });

const calls = { onMoved: vi.fn(), onSettled: vi.fn(), onRefusedByRules: vi.fn() };
const write = vi.fn<(answers: MoveAnswers) => Promise<unknown>>();
let questions: MoveQuestions;

function Board({ mayOverride }: { mayOverride: boolean }) {
  questions = useMoveQuestion({ failed: "Failed to move task", ...calls });
  return <MoveQuestionDialog questions={questions} mayOverride={mayOverride} />;
}
function refuse(err: unknown, { mayOverride = true, taskKey = "TP-1" } = {}) {
  render(<Board mayOverride={mayOverride} />);
  let asked: boolean | undefined;
  act(() => void (asked = questions.ask(err, { taskKey, write })));
  return asked;
}
const rulesDialog = () => screen.queryByRole("dialog", { name: /^TP-\d Not Moved: 2 Things Missing$/ });
const heldDialog = () => screen.queryByRole("dialog", { name: "This Task Is Being Executed" });
const press = (name: string) => act(async () => screen.getByRole("button", { name }).click());
const giveReason = (value: string) => fireEvent.change(screen.getByLabelText("Reason"), { target: { value } });

beforeEach(() => {
  vi.resetAllMocks();
  write.mockResolvedValue({});
});
afterEach(cleanup);

describe("a move a column's rules refuse", () => {
  it("lists what is missing in short, and prints none of the server's sentences", () => {
    expect(refuse(RULES)).toBe(true);

    const dialog = screen.getByRole("dialog", { name: "TP-1 Not Moved: 2 Things Missing" });
    expect(within(dialog).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["No pull request", "2 acceptance criteria open"]);
    expect(dialog.textContent).not.toMatch(/linked to it|not ticked/);
    expect(calls.onRefusedByRules).toHaveBeenCalledOnce();
    expect(toast).not.toHaveBeenCalled();
  });

  it("says why what the board knew could not be read again, and does not count it as missing", () => {
    refuse(
      refused({
        ruleConflict: {
          column: { id: "done", label: "Done" },
          missing: [{ rule: "merged", reason: "unread", known: "not_merged", pullRequest: 7, text: "its pull request #7 is not merged" }],
          unread: "GitLab is read only when the board is synced, in its settings",
          unreadShort: "Sync the board",
        },
      })
    );
    const dialog = screen.getByRole("dialog", { name: "TP-1 Not Moved: 1 Thing Missing" });
    expect(within(dialog).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Pull request #7 not merged"]);
    expect(within(dialog).getByText("Sync the board")).toBeTruthy();
    expect(document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent).toContain("Sync the board");
  });

  it("names an approval that is missing or out of date", () => {
    refuse(
      refused({
        ruleConflict: {
          column: { id: "done", label: "Done" },
          missing: [
            { rule: "approved", reason: "not_approved", pullRequest: 7, text: "nobody has approved its pull request #7 on this board: a person approves it on the task, under Linked Work" },
            { rule: "approved", reason: "approval_out_of_date", pullRequest: 8, text: "its pull request #8 was approved at aaaaaaa, and its latest commit is bbbbbbb: a person approves it on the task, under Linked Work" },
          ],
        },
      })
    );
    const dialog = rulesDialog()!;
    expect(within(dialog).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Pull request #7 not approved", "Approval out of date on #8"]);
    expect(dialog.textContent).not.toContain("Linked Work");
  });

  it("moves it only with a reason that says something", async () => {
    refuse(RULES);
    const anyway = screen.getByRole<HTMLButtonElement>("button", { name: "Move Anyway" });
    expect(anyway.disabled).toBe(true);
    giveReason("   ");
    expect(anyway.disabled).toBe(true);
    giveReason("  Shipped by hand ");
    await press("Move Anyway");

    expect(write.mock.calls).toEqual([[{ overrideReason: "Shipped by hand" }]]);
    expect(toast.mock.calls).toEqual([["TP-1 moved to Done", "success"]]);
    expect(calls.onMoved).toHaveBeenCalledOnce();
    expect(calls.onSettled).toHaveBeenCalledOnce();
    expect(rulesDialog()).toBeNull();
  });

  it("gives a role without the permission the list and no way past it", () => {
    refuse(RULES, { mayOverride: false });

    expect(rulesDialog()).not.toBeNull();
    expect(screen.queryByLabelText("Reason")).toBeNull();
    expect(screen.queryByRole("button", { name: "Move Anyway" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(rulesDialog()).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    [new Error("offline"), "Not moved. Try again."],
    [refused({}, 403), "Your role does not allow this."],
  ])("keeps the typed reason, returns to it and reads the task again when the write fails: %s", async (err, said) => {
    refuse(RULES);
    write.mockRejectedValueOnce(err);
    giveReason("Shipped by hand");
    await press("Move Anyway");

    expect(screen.getByRole("alert").textContent).toBe(said);
    expect(screen.getByLabelText<HTMLTextAreaElement>("Reason").value).toBe("Shipped by hand");
    expect(document.activeElement).toBe(screen.getByLabelText("Reason"));
    expect(calls.onSettled).toHaveBeenCalledOnce();
  });

  it("leaves a role that has lost the permission the list and the way out, with the focus on it", async () => {
    const { rerender } = render(<Board mayOverride />);
    act(() => void questions.ask(RULES, { taskKey: "TP-1", write }));
    write.mockRejectedValueOnce(refused({}, 403));
    giveReason("Shipped by hand");
    await press("Move Anyway");
    rerender(<Board mayOverride={false} />);

    expect(screen.queryByRole("button", { name: "Move Anyway" })).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe("Your role does not allow this.");
    expect(document.activeElement).toBe(screen.getAllByRole("button", { name: "Close" }).at(-1));
  });
});

describe("a held task that also fails a rule", () => {
  it("asks two questions, and the first answer does not stand for the second", async () => {
    refuse(HELD);
    write.mockRejectedValueOnce(RULES);
    expect(heldDialog()?.textContent).toContain("TP-1 is running on mac-mini. Its work will be lost.");
    await press("Move Anyway");

    expect(write.mock.calls).toEqual([[{ force: true }]]);
    expect(heldDialog()).toBeNull();
    expect(rulesDialog()).not.toBeNull();
    expect(toast).not.toHaveBeenCalled();
    expect(calls.onSettled).not.toHaveBeenCalled();

    giveReason("Shipped by hand");
    await press("Move Anyway");
    expect(write).toHaveBeenLastCalledWith({ force: true, overrideReason: "Shipped by hand" });
    expect(toast.mock.calls).toEqual([["TP-1 taken from the worker", "success"]]);
  });

  it("asks about the worker too when one took the task after the rules were answered", async () => {
    refuse(RULES);
    write.mockRejectedValueOnce(HELD);
    giveReason("Shipped by hand");
    await press("Move Anyway");

    expect(write.mock.calls).toEqual([[{ overrideReason: "Shipped by hand" }]]);
    expect(heldDialog()).not.toBeNull();
    await press("Move Anyway");
    expect(write).toHaveBeenLastCalledWith({ overrideReason: "Shipped by hand", force: true });
  });

  it("keeps the reason given first while taking it from the worker fails", async () => {
    refuse(RULES);
    write.mockRejectedValueOnce(HELD).mockRejectedValueOnce(new Error("offline"));
    giveReason("Shipped by hand");
    await press("Move Anyway");
    await act(async () => {
      const anyway = screen.getByRole("button", { name: "Move Anyway" });
      anyway.focus();
      anyway.click();
      // A browser takes the focus from a button that is disabled
      anyway.blur();
    });
    expect(toast.mock.calls).toEqual([["Failed to move task", "error"]]);
    expect(document.activeElement).toBe(heldDialog());

    await press("Move Anyway");
    expect(write).toHaveBeenCalledTimes(3);
    expect(write).toHaveBeenLastCalledWith({ overrideReason: "Shipped by hand", force: true });
    expect(heldDialog()).toBeNull();
  });

  it("closes when taking it from the worker fails and no reason was given", async () => {
    refuse(HELD);
    write.mockRejectedValueOnce(new Error("offline"));
    await press("Move Anyway");
    expect(toast.mock.calls).toEqual([["Failed to move task", "error"]]);
    expect(heldDialog()).toBeNull();
  });
});

describe("the questions", () => {
  it("leaves a failure that is not one to the caller", () => {
    expect(refuse(refused({ error: "Conflict" }))).toBe(false);
    expect(questions.question).toBeNull();
  });

  it("keeps a second refusal waiting behind the first, with an empty reason of its own", () => {
    refuse(RULES);
    giveReason("For the first");
    act(() => void questions.ask(RULES, { taskKey: "TP-2", write }));
    expect(questions.question?.taskKey).toBe("TP-1");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(questions.question?.taskKey).toBe("TP-2");
    expect(screen.getByLabelText<HTMLTextAreaElement>("Reason").value).toBe("");
  });
});

describe("a refusal that comes once its screen is closed", () => {
  const closed = () => {
    const { unmount } = render(<Board mayOverride />);
    return unmount;
  };

  it.each([
    [RULES, "TP-1 not moved: no pull request and 1 more"],
    [HELD, "TP-1 not moved: it is running on mac-mini"],
  ])("is told in a toast: %s", (err, said) => {
    closed()();
    expect(questions.ask(err, { taskKey: "TP-1", write })).toBe(true);
    expect(toast.mock.calls).toEqual([[said, "error"]]);
  });

  it.each([
    [RULES, "TP-1 not moved: no pull request and 1 more"],
    [new Error("offline"), "Failed to move task"],
  ])("is told the same way after an answer: %s", async (err, said) => {
    const close = closed();
    act(() => void questions.ask(RULES, { taskKey: "TP-1", write }));
    let refuseAnswer = (_: unknown) => {};
    write.mockReturnValueOnce(new Promise((_, reject) => (refuseAnswer = reject)));
    giveReason("Shipped by hand");
    await press("Move Anyway");
    close();
    await act(async () => refuseAnswer(err));
    expect(toast.mock.calls).toEqual([[said, "error"]]);
  });
});

describe("one task refused twice", () => {
  const again = vi.fn(async () => ({}));

  it("asks once about the later refusal, without the reason typed for the first", () => {
    refuse(RULES);
    giveReason("For the first");
    act(() => void questions.ask(RULES, { taskKey: "TP-2", write }));
    act(() => void questions.ask(RULES, { taskKey: "TP-1", write: again }));

    expect(questions.question).toMatchObject({ taskKey: "TP-1", write: again });
    expect(screen.getByLabelText<HTMLTextAreaElement>("Reason").value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(questions.question?.taskKey).toBe("TP-2");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(questions.question).toBeNull();
  });

  it("does not carry over what went wrong with the first", async () => {
    refuse(RULES);
    write.mockRejectedValueOnce(new Error("offline"));
    giveReason("Shipped by hand");
    await press("Move Anyway");
    expect(screen.getByRole("alert")).toBeTruthy();
    act(() => void questions.ask(RULES, { taskKey: "TP-1", write: again }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("is taken from its worker once", async () => {
    refuse(HELD);
    act(() => void questions.ask(HELD, { taskKey: "TP-1", write }));
    await press("Move Anyway");
    expect(heldDialog()).toBeNull();
    expect(write).toHaveBeenCalledOnce();
  });
});

describe("a bulk move some tasks were refused in", () => {
  it("has one line for each of them", () => {
    render(
      <BulkMoveRefused
        result={{
          moved: 2,
          of: 4,
          refused: [
            { taskKey: "TP-3", why: "No pull request" },
            { taskKey: "TP-4", why: "Running on mac-mini" },
          ],
        }}
        onClose={() => {}}
      />
    );
    const dialog = screen.getByRole("dialog", { name: "Moved 2 of 4 Tasks" });
    expect(within(dialog).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["TP-3No pull request", "TP-4Running on mac-mini"]);
  });
});
