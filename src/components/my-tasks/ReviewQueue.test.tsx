// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewQueue } from "./ReviewQueue";
import type { ApiReviewQueue, ApiReviewRow } from "@/types";

const { api, toast } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() }, toast: vi.fn() }));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const HEAD = "a".repeat(40);
const COLUMNS = [
  { id: "todo", label: "To Do", color: "#111111", role: "approved", order: 0, triggersPmReview: false },
  { id: "checking", label: "Checking", color: "#333333", role: "review", order: 1, triggersPmReview: false },
  { id: "asked", label: "Asked", color: "#444444", role: "review", order: 2, triggersPmReview: true },
] as const;
const ALL = { edit: true, move: true, approve: true };

const link = (number: number, over = {}) => ({
  _id: `l${number}`, provider: "github", number, title: `Change ${number}`, url: `https://github.com/o/r/pull/${number}`,
  state: "open", mergedAt: null, updatedAt: "2027-01-01T00:00:00Z", headSha: HEAD, baseBranch: "main", ci: "success", ...over,
});
const proofOf = (number: number, over = {}) => ({
  url: `https://github.com/o/r/pull/${number}`, state: "open", commit: HEAD, verdict: "proven", against: [], baseBranch: "main",
  headRepository: "o/r", ci: "success", ciUrl: null, reports: [], ...over,
});
const approval = (number: number, over = {}) => ({
  url: `https://github.com/o/r/pull/${number}`, commit: HEAD, baseBranch: "main", outOfDate: false,
  by: { _id: "u2", username: "bob", fullName: "Bob" }, at: "2027-01-01T00:00:00Z", ...over,
});
const row = (taskNumber: number, over: Partial<ApiReviewRow> = {}): ApiReviewRow =>
  ({
    _id: `t${taskNumber}`, project: "p1", taskNumber, title: `Task ${taskNumber}`, status: "checking", waitsFor: "review",
    since: "2027-01-01T00:00:00Z", may: ALL, linkedPRs: [link(taskNumber)], approvals: [], ...over,
  }) as ApiReviewRow;
const question = { id: "q1", kind: "question", askedBy: { kind: "worker", stepName: "" }, text: "Which one?", reason: "", options: [], recommended: "", state: "open", askedIn: "asked", canAnswer: true, askedAt: "2027-01-01T00:00:00Z", answer: null };
const asks = (n: number) => row(n, { waitsFor: "question", status: "asked", question: question as never, linkedPRs: undefined });
const decision = { gate: "review", commit: HEAD, state: "pending", acceptable: true, canDecide: true, fileCount: 1, protectedFiles: [], protectedFileCount: 0, patch: "+ line", workerName: "laptop", workerLastSeenAt: new Date().toISOString(), prUrl: "", error: "" };
const refusedChange = (n: number) => row(n, { waitsFor: "verdict", status: "asked", linkedPRs: undefined });

const show = (rows: ApiReviewRow[], over: Partial<ApiReviewQueue> = {}) =>
  render(
    <ReviewQueue
      viewerId="u1"
      queue={{ rows, omitted: 0, boards: { p1: { _id: "p1", name: "One", key: "ONE", columns: [...COLUMNS] }, p2: { _id: "p2", name: "Two", key: "TWO", columns: [...COLUMNS] } }, ...over }}
    />
  );
const rowOf = (n: number) => screen.getByRole("link", { name: `Task ${n}` }).closest("li")!;
const titles = () => screen.getAllByTestId("review-row").map((each) => within(each).getByRole("link", { name: /^Task/ }).textContent);
const press = (name: RegExp | string, n: number) => act(async () => fireEvent.click(within(rowOf(n)).getByRole("button", { name })));
const conflict = (message = "no") => Object.assign(new Error(message), { status: 409, body: {} });

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

describe("what waits for me", () => {
  it("is not on the page when nothing waits", () => {
    show([]);
    expect(screen.queryByTestId("review-queue")).toBeNull();
  });

  it("names each task by its own board and leaves the order to the server", () => {
    show([row(2, { project: "p2" }), row(1)]);
    expect(titles()).toEqual(["Task 2", "Task 1"]);
    expect(rowOf(2).textContent).toContain("TWO-2");
    expect(screen.getByRole("link", { name: "Task 2" }).getAttribute("href")).toBe("/projects/TWO/tasks/2");
    expect(within(rowOf(1)).getByText("Checking")).toBeTruthy();
  });

  it("marks red CI and what is out of date beside the pull request", () => {
    const report = { commit: "b".repeat(40), standing: "outOfDate", checks: [{ name: "build", result: "passed" }], fromWorker: true, machine: "laptop", owner: "ann", at: "2027-01-01T00:00:00Z" };
    const proof = { pullRequests: [proofOf(1, { verdict: "notProven", ci: "failure", failedCheck: "unit", reports: [report] })], expectsReports: true, lastRunWithoutPullRequest: null };
    show([row(1, { linkedPRs: [link(1, { ci: "failure", ciLabel: "unit" })] as never, proof: proof as never, approvals: [approval(1, { outOfDate: true, commit: "b".repeat(40) })] as never })]);
    expect(screen.getByTestId("pr-proof").textContent).toContain("Not Proven: CI failed in unit");
    expect(within(screen.getByTestId("check-report")).getByText("Out of Date")).toBeTruthy();
    expect(screen.getByTestId("pr-approval").textContent).toContain("Approval out of date");
  });

  it("shows ten at first, then all of them, and says how many were left out", async () => {
    show(Array.from({ length: 12 }, (_, at) => row(at + 1)), { omitted: 3 });
    expect(titles()).toHaveLength(10);
    expect(screen.getByRole("heading", { name: "Waiting for Me 15" })).toBeTruthy();
    expect(screen.queryByText(/not shown/)).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Show All 12" })));
    expect(titles()).toHaveLength(12);
    expect(screen.getByText("3 newer not shown")).toBeTruthy();
  });
});

describe("approving", () => {
  const approves = (...numbers: number[]) => api.post.mockResolvedValue({ approvals: numbers.map((n) => approval(n)) });

  it("takes the task off the list, says so, and moves the focus to the next one", async () => {
    approves(1);
    show([row(1), row(2), row(3)]);
    await press(/^Approve/, 1);
    expect(api.post).toHaveBeenCalledWith("/api/projects/p1/tasks/t1/approval", { url: link(1).url, commit: HEAD, baseBranch: "main" });
    expect(titles()).toEqual(["Task 2", "Task 3"]);
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Task 2" }));
    expect(screen.getByRole("status").textContent).toBe("ONE-1 approved");
    expect(api.get).not.toHaveBeenCalled();
  });

  it("goes back to the one before from the last, and to the heading once nothing is left", async () => {
    approves(2);
    show([row(1), row(2)]);
    await press(/^Approve/, 2);
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Task 1" }));
    approves(1);
    await waitFor(() => expect(within(rowOf(1)).getByRole("button", { name: /^Approve/ }).getAttribute("aria-disabled")).toBe("false"));
    await press(/^Approve/, 1);
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Waiting for Me 0" }));
    expect(screen.getByText("Nothing waits for you.")).toBeTruthy();
  });

  it("brings the eleventh into sight when the tenth is done", async () => {
    approves(10);
    show(Array.from({ length: 11 }, (_, at) => row(at + 1)));
    await press(/^Approve/, 10);
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Task 11" }));
  });

  it("keeps a task whose other pull request still waits", async () => {
    approves(1);
    api.get.mockResolvedValue({ linkedPRs: [link(1), link(9)], approvals: [approval(1)] });
    show([row(1, { linkedPRs: [link(1), link(9)] as never }), row(2)]);
    await press(/^Approve .* #1 /, 1);
    expect(titles()).toEqual(["Task 1", "Task 2"]);
    expect(within(rowOf(1)).getAllByTestId("pr-approval")[0].textContent).toContain("Approved");
  });

  it("holds the next row's button for a moment, since it has just moved under the hand", async () => {
    approves(1);
    show([row(1), row(2)]);
    await press(/^Approve/, 1);
    await press(/^Approve/, 2);
    expect(api.post).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(within(rowOf(2)).getByRole("button", { name: /^Approve/ }).getAttribute("aria-disabled")).toBe("false"));
  });

  it("leaves a refused one on its row with the reason, and what it is now", async () => {
    api.post.mockRejectedValue(conflict("It has a newer commit. Look at it and approve again."));
    api.get.mockResolvedValue({ linkedPRs: [link(1, { headSha: "c".repeat(40) })], approvals: [] });
    show([row(1), row(2)]);
    await press(/^Approve/, 1);
    expect(titles()).toEqual(["Task 1", "Task 2"]);
    expect(within(rowOf(1)).getByRole("alert").textContent).toBe("It has a newer commit. Look at it and approve again.");
    expect(within(rowOf(1)).getByRole("button", { name: /^Approve ccccccc/ })).toBeTruthy();
  });

  it("keeps one that somebody else approved first, and says so", async () => {
    api.post.mockRejectedValue(conflict("Bob approved it first."));
    api.get.mockResolvedValue({ linkedPRs: [link(1)], approvals: [approval(1)] });
    show([row(1), row(2)]);
    await press(/^Approve/, 1);
    expect(within(rowOf(1)).getByRole("alert").textContent).toBe("Bob approved it first.");
  });

  it("is not offered to somebody who may not, and nothing offers to send it back yet", () => {
    show([row(1, { may: { ...ALL, move: false, approve: false } })]);
    expect(within(rowOf(1)).queryAllByRole("button")).toEqual([]);
    expect(screen.getByTestId("pr-approval").textContent).toContain("Not approved");
  });
});

describe("a question", () => {
  const task = (over = {}) => ({ _id: "t1", status: "asked", question, earlierQuestions: [], ...over });
  const write = (text: string) => act(async () => fireEvent.change(screen.getByRole("textbox"), { target: { value: text } }));

  it("is answered in its row, which then makes way for the next", async () => {
    api.get.mockResolvedValue(task());
    api.post.mockResolvedValue(task({ status: "todo" }));
    show([asks(1), row(2)]);
    expect(rowOf(1).textContent).toContain("Which one?");
    await press("Answer ONE-1", 1);
    await write("The first");
    await press("Answer and Continue", 1);
    expect(api.post).toHaveBeenCalledWith("/api/projects/p1/tasks/t1/answer", { question: "q1", text: "The first" });
    expect(titles()).toEqual(["Task 2"]);
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Task 2" }));
  });

  it("stays with what was written when somebody answered first", async () => {
    api.get.mockResolvedValueOnce(task()).mockResolvedValue(task({ status: "todo", question: { ...question, state: "answered", canAnswer: false, answer: { option: "", text: "The second", by: { _id: "u2", username: "bob", fullName: "Bob" }, at: "2027-01-01T00:00:00Z" } } }));
    api.post.mockRejectedValue(conflict());
    show([asks(1), row(2)]);
    await press("Answer ONE-1", 1);
    await write("The first");
    await press("Answer and Continue", 1);
    expect(titles()).toEqual(["Task 1", "Task 2"]);
    expect(within(rowOf(1)).getByTestId("question-status").textContent).toContain("Not sent: somebody answered first.");
    expect(rowOf(1).textContent).toContain("The first");
  });

  it("says that it did not load, and stays closed", async () => {
    api.get.mockRejectedValue(new Error("boom"));
    show([asks(1)]);
    await press("Answer ONE-1", 1);
    expect(within(rowOf(1)).getByRole("alert").textContent).toBe("Not loaded. Try again.");
    expect(screen.queryByTestId("question-panel")).toBeNull();
  });
});

describe("a refused change", () => {
  it("is read and declined in its row, which then makes way for the next", async () => {
    api.get.mockResolvedValue({ _id: "t1", status: "asked", decision });
    api.post.mockResolvedValue({});
    show([refusedChange(1), row(2)]);
    await press("Review Change ONE-1", 1);
    expect(screen.getByTestId("decision-patch").textContent).toContain("+ line");
    await press("Decline", 1);
    expect(titles()).toEqual(["Task 2"]);
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Task 2" }));
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it.each([
    [conflict("that decision has already been answered"), "Not recorded: it has changed or been answered."],
    [new Error("boom"), "Not recorded. Try again."],
  ])("stays when the answer is refused, and says so on the row and not in a toast: %s", async (error, said) => {
    api.get.mockResolvedValue({ _id: "t1", status: "asked", decision });
    api.post.mockRejectedValue(error);
    show([refusedChange(1), row(2)]);
    await press("Review Change ONE-1", 1);
    await press("Decline", 1);
    expect(titles()).toEqual(["Task 1", "Task 2"]);
    expect(within(rowOf(1)).getByRole("alert").textContent).toBe(said);
    expect(toast).not.toHaveBeenCalled();
    expect(api.get).toHaveBeenCalledTimes(2);
  });
});
