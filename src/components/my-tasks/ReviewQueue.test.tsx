// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SEEN_AFTER_MS } from "@/hooks/use-seen";
import { ReviewQueue } from "./ReviewQueue";
import { COMMENTS_CHANGED, wasSettled } from "@/lib/send-back-words";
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
  by: { _id: "u1", username: "ann", fullName: "Ann" }, at: "2027-01-01T00:00:00Z", ...over,
});
const BOB = { by: { _id: "u2", username: "bob", fullName: "Bob" } };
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
const look = () => act(async () => void (await vi.advanceTimersByTimeAsync(SEEN_AFTER_MS)));
/** A press at once, as the second one of a double click */
const pressAgain = (name: RegExp | string, n: number) => act(async () => fireEvent.click(within(rowOf(n)).getByRole("button", { name })));
const press = async (name: RegExp | string, n: number) => {
  await look();
  await pressAgain(name, n);
};
const waits = (name: RegExp | string, n: number) => within(rowOf(n)).getByRole("button", { name }).getAttribute("aria-disabled") === "true";
/** An answer of the server that comes when the test says so */
const later = () => {
  let arrive = (_: unknown) => {};
  const answer = new Promise((resolve) => (arrive = resolve));
  return { answer, arrive: (body: unknown) => act(async () => arrive(body)) };
};
const conflict = (message = "no") => Object.assign(new Error(message), { status: 409, body: {} });

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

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
    await press(/^Approve #1 /, 1);
    expect(titles()).toEqual(["Task 1", "Task 2"]);
    expect(within(rowOf(1)).getAllByTestId("pr-approval")[0].textContent).toContain("Approved");
  });

  it("leaves a refused one on its row with the reason, and what it is now", async () => {
    api.post.mockRejectedValue(conflict("It has a newer commit. Look at it and approve again."));
    api.get.mockResolvedValue({ linkedPRs: [link(1, { headSha: "c".repeat(40) })], approvals: [] });
    show([row(1), row(2)]);
    await press(/^Approve/, 1);
    expect(titles()).toEqual(["Task 1", "Task 2"]);
    expect(within(rowOf(1)).getByRole("alert").textContent).toBe("It has a newer commit. Look at it and approve again.");
    await press(/^Approve #1 /, 1);
    expect(api.post).toHaveBeenLastCalledWith("/api/projects/p1/tasks/t1/approval", { url: link(1).url, commit: "c".repeat(40), baseBranch: "main" });
  });

  const closed = (n: number) => link(n, { state: "closed" });
  const mergedNow = (n: number) => link(n, { state: "merged" });
  it.each([
    ["the other pull request was merged", false, [link(1), link(8)], { linkedPRs: [link(1), mergedNow(8)], approvals: [approval(1)] }],
    ["the other pull request was closed", false, [link(1), link(8)], { linkedPRs: [link(1), closed(8)], approvals: [approval(1)] }],
    ["its only pull request was closed", true, [link(1)], { linkedPRs: [closed(1)], approvals: [] }],
    ["its only pull request was merged", true, [link(1)], { linkedPRs: [mergedNow(1)], approvals: [] }],
    ["somebody else approved it first", true, [link(1)], { linkedPRs: [link(1)], approvals: [approval(1, BOB)] }],
  ])("lets a task go that turns out to have nothing left to approve, and does not call it approved: %s", async (_what, isRefused, links, now) => {
    if (isRefused) api.post.mockRejectedValue(conflict());
    else approves(1);
    api.get.mockResolvedValue(now);
    show([row(1, { linkedPRs: links as never }), row(2), row(3)]);
    await look();
    const button = within(rowOf(1)).getByRole("button", { name: /^Approve #1 / });
    button.focus();
    await act(async () => fireEvent.click(button));
    expect(titles()).toEqual(["Task 2", "Task 3"]);
    expect(screen.getByRole("status").textContent).toBe("Nothing left to approve: ONE-1.");
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Task 2" }));
  });

  it("keeps a task whose merged pull request the done column still asks about, though another was closed", async () => {
    api.post.mockRejectedValue(conflict());
    api.get.mockResolvedValue({ linkedPRs: [closed(1), mergedNow(8)], approvals: [] });
    show([row(1, { linkedPRs: [link(1), link(8)] as never, approvalAsked: [link(8).url] })]);
    await press(/^Approve #1 /, 1);
    expect(titles()).toEqual(["Task 1"]);
    expect(within(rowOf(1)).getByRole("button", { name: /^Approve #8 / })).toBeTruthy();
  });

  it("says in one breath which tasks went with it", async () => {
    api.post.mockRejectedValue(conflict());
    api.get.mockResolvedValue({ linkedPRs: [link(1)], approvals: [approval(1, BOB)] });
    show([row(1), row(2, { linkedPRs: [link(1)] as never }), row(3)]);
    await press(/^Approve #1 /, 1);
    expect(titles()).toEqual(["Task 3"]);
    expect(screen.getByRole("status").textContent).toBe("Nothing left to approve: ONE-1, ONE-2.");
  });

  it("does not name who approved a pull request that was closed since", async () => {
    approves(1);
    api.get.mockResolvedValue({ linkedPRs: [link(1), link(2), closed(8)], approvals: [approval(1), approval(8, BOB)] });
    show([row(1, { linkedPRs: [link(1), link(2), link(8)] as never, approvals: [approval(8, BOB)] })]);
    await press(/^Approve #1 /, 1);
    await look();
    approves(2);
    await press(/^Approve #2 /, 1);
    expect(screen.getByRole("status").textContent).toBe("ONE-1 approved");
  });

  it("keeps a task whose pull requests were all unlinked: a person has to look", async () => {
    api.post.mockRejectedValue(conflict());
    api.get.mockResolvedValue({ linkedPRs: [], approvals: [] });
    show([row(1)]);
    await press(/^Approve #1 /, 1);
    expect(titles()).toEqual(["Task 1"]);
  });

  it("is not offered for a merged one, and does not wait for it once the others are approved", async () => {
    approves(1);
    const merged = link(9, { state: "merged" });
    show([row(1, { linkedPRs: [link(1), merged] as never }), row(2)]);
    expect(within(rowOf(1)).getAllByTestId("pr-approval")).toHaveLength(1);
    await press(/^Approve #1 /, 1);
    expect(titles()).toEqual(["Task 2"]);
  });

  it("is offered for merged ones where the done column asks for it, until one that is enough is approved", async () => {
    const merged = [link(1, { state: "merged" }), link(8, { state: "merged" }), link(9, { state: "merged" })];
    const asked = [link(8).url, link(9).url];
    api.get.mockResolvedValue({ linkedPRs: merged, approvals: [approval(1)] });
    show([row(1, { linkedPRs: merged as never, approvalAsked: asked })]);
    approves(1);
    await press(/^Approve #1 /, 1);
    expect(titles()).toEqual(["Task 1"]);
    expect(within(rowOf(1)).getByRole("button", { name: /^Approve #8 / })).toBeTruthy();
    approves(9);
    await press(/^Approve #9 /, 1);
    expect(screen.getByText("Nothing waits for you.")).toBeTruthy();
  });

  it("still waits for an open one beside a merged one that was approved for the rule", async () => {
    const merged = link(9, { state: "merged" });
    api.get.mockResolvedValue({ linkedPRs: [link(1), merged], approvals: [approval(9)] });
    show([row(1, { linkedPRs: [link(1), merged] as never, approvalAsked: [link(9).url] })]);
    approves(9);
    await press(/^Approve #9 /, 1);
    expect(titles()).toEqual(["Task 1"]);
    expect(within(rowOf(1)).getByRole("button", { name: /^Approve #1 / })).toBeTruthy();
  });

  it("is not offered to somebody who may not", () => {
    show([row(1, { may: { ...ALL, move: false, approve: false } })]);
    expect(within(rowOf(1)).queryAllByRole("button")).toEqual([]);
    expect(screen.getByTestId("pr-approval").textContent).toContain("Not approved");
  });
});

describe("sending back", () => {
  const sendable = (n: number, over: Partial<ApiReviewRow> = {}) => row(n, { sendBack: true, ...over });
  const pullRequest = (n: number) => ({ url: link(n).url, number: n, title: `Change ${n}`, branch: `feature/${n}` });
  const taskOf = (n: number, over = {}) => ({ _id: `t${n}`, status: "checking", linkedPRs: [link(n)], approvals: [], sendBack: { pullRequest: pullRequest(n), canSend: true }, ...over });
  const PICKABLE = { pullRequest: pullRequest(1), canSend: true, canPick: true };
  const box = (n: number) => within(rowOf(n)).getByRole("textbox", { name: "What to Change" }) as HTMLTextAreaElement;
  const write = (n: number, value: string) => act(async () => void fireEvent.change(box(n), { target: { value } }));
  const unsent = (n: number) => within(rowOf(n)).getByTestId("send-back-unsent").textContent;
  const sentBy = (over = {}) => ({ pullRequest: pullRequest(1), canSend: false, sent: { remarks: "Theirs", by: BOB.by, at: "2027-01-02T00:00:00Z", ...over } });
  async function start(rows = [sendable(1), sendable(2)], now: object = taskOf(1)) {
    api.get.mockResolvedValue(now);
    show(rows);
    await press("Send Back ONE-1", 1);
  }

  it("is offered only where the server says so", () => {
    show([sendable(1), row(2)]);
    expect(within(rowOf(1)).getByRole("button", { name: "Send Back ONE-1" }).textContent).toBe("Send Back");
    expect(within(rowOf(2)).queryByRole("button", { name: /Send Back/ })).toBeNull();
  });

  it("opens the form under the pull request the row names, and adds no words to it", async () => {
    await start();
    expect(api.get).toHaveBeenCalledWith("/api/projects/p1/tasks/t1");
    expect(document.activeElement).toBe(box(1));
    expect(within(rowOf(1)).getByTestId("send-back-headline").parentElement!.className).toBe("sr-only");
    expect(within(rowOf(1)).getAllByText(/Change 1/)).toHaveLength(1);
    expect(within(rowOf(1)).queryByText("Delivered Work")).toBeNull();
    expect(within(rowOf(1)).getByRole("button", { name: /^Approve/ })).toBeTruthy();
  });

  it("names the pull request where the row has two", async () => {
    const two = [link(1), link(9)] as never;
    await start([sendable(1, { linkedPRs: two })], taskOf(1, { linkedPRs: two }));
    expect(within(screen.getByTestId("send-back-panel")).getByRole("link", { name: "#1 Change 1" })).toBeTruthy();
  });

  it("names one the row does not show, though it shows another", async () => {
    await start([sendable(1)], taskOf(1, { sendBack: { pullRequest: pullRequest(7), canSend: true } }));
    expect(within(screen.getByTestId("send-back-panel")).getByRole("link", { name: "#7 Change 7" })).toBeTruthy();
  });

  it("takes the task off the list once it is sent, says so, and moves the focus to the next one", async () => {
    api.post.mockResolvedValue(taskOf(1, { status: "todo" }));
    await start();
    await write(1, "Use the helper");
    await press("Send Back", 1);
    expect(api.post).toHaveBeenCalledWith("/api/projects/p1/tasks/t1/send-back", { pullRequest: link(1).url, remarks: "Use the helper" });
    expect(titles()).toEqual(["Task 2"]);
    expect(screen.getAllByRole("status")[0].textContent).toBe("ONE-1 sent back");
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Task 2" }));
  });

  it("sends the comments that were picked", async () => {
    const comment = { id: "c1", version: "v1", author: "bob", bot: false, place: "a.ts:3", resolved: false, outdated: false, text: "Rename it", at: "2027-01-01T00:00:00Z", url: "" };
    await start([sendable(1)], taskOf(1, { sendBack: PICKABLE }));
    api.get.mockResolvedValue({ comments: [comment], incomplete: false });
    await press("Pick Comments", 1);
    await act(async () => fireEvent.click(within(rowOf(1)).getByRole("checkbox")));
    api.post.mockRejectedValueOnce(Object.assign(conflict(COMMENTS_CHANGED), { body: { comments: [{ ...comment, version: "v2" }], incomplete: false } }));
    await press("Send Back", 1);
    expect(titles()).toEqual(["Task 1"]);
    await act(async () => fireEvent.click(within(rowOf(1)).getByRole("checkbox")));
    api.post.mockResolvedValue(taskOf(1));
    await press("Send Back", 1);
    expect(api.post.mock.calls.at(-1)![1].comments).toEqual([{ id: "c1", version: "v2" }]);
    expect(screen.getByText("Nothing waits for you.")).toBeTruthy();
  });

  it("keeps what was typed and the focus when it is refused", async () => {
    await start();
    await write(1, "Use the helper");
    api.post.mockRejectedValue(conflict("no"));
    const button = within(rowOf(1)).getByRole("button", { name: "Send Back" });
    await look();
    button.focus();
    await act(async () => fireEvent.click(button));
    expect(box(1).value).toBe("Use the helper");
    expect(document.activeElement).toBe(button);
    expect(within(rowOf(1)).getByTestId("send-back-status").textContent).toBe("Not sent: the task has changed.");
  });

  it("does not take a row away with what is being written in it", async () => {
    await start();
    await write(1, "Use the helper");
    api.post.mockRejectedValue(conflict(wasSettled("merged")));
    api.get.mockResolvedValue(taskOf(1, { linkedPRs: [link(1, { state: "merged" })], sendBack: undefined }));
    await press("Send Back", 1);
    expect(titles()).toEqual(["Task 1", "Task 2"]);
    expect(unsent(1)).toContain("Use the helper");
    expect(within(rowOf(1)).getByTestId("send-back-headline").textContent).toBe("Not sent: the pull request was merged");
    await press("Close", 1);
    expect(titles()).toEqual(["Task 2"]);
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Task 2" }));
  });

  it("nor when the same pull request is approved in another row", async () => {
    const shared = [link(1)] as never;
    await start([sendable(1), row(2, { linkedPRs: shared })]);
    await write(1, "Use the helper");
    api.post.mockResolvedValue({ approvals: [approval(1)] });
    await press(/^Approve/, 2);
    expect(titles()).toEqual(["Task 1"]);
    expect(box(1).value).toBe("Use the helper");
    await press("Cancel", 1);
    expect(screen.getByText("Nothing waits for you.")).toBeTruthy();
  });

  it("leaves the list as well when it had arrived and only the answer was lost", async () => {
    await start();
    await write(1, "Use the helper");
    api.post.mockRejectedValue(conflict("no"));
    api.get.mockResolvedValue(taskOf(1, { status: "todo", sendBack: sentBy({ remarks: "Use the helper" }) }));
    await press("Send Back", 1);
    expect(titles()).toEqual(["Task 2"]);
    expect(screen.getAllByRole("status")[0].textContent).toBe("ONE-1 sent back");
  });

  it("says that somebody else sent it back first, beside what was not sent", async () => {
    await start();
    await write(1, "Use the helper");
    api.post.mockRejectedValue(conflict("no"));
    api.get.mockResolvedValue(taskOf(1, { status: "todo", sendBack: sentBy() }));
    await press("Send Back", 1);
    expect(within(rowOf(1)).getByTestId("sent-back-remarks").textContent).toBe("Theirs");
    expect(unsent(1)).toContain("Use the helper");
    await press("Close", 1);
    expect(screen.queryByTestId("send-back-panel")).toBeNull();
    expect(within(rowOf(1)).queryByRole("button", { name: /Send Back/ })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Task 1" }));
  });

  it("keeps the draft behind Cancel, which gives the focus back to the button", async () => {
    await start();
    await write(1, "Use the helper");
    await press("Cancel", 1);
    expect(document.activeElement).toBe(within(rowOf(1)).getByRole("button", { name: "Send Back ONE-1" }));
    await press("Send Back ONE-1", 1);
    expect(box(1).value).toBe("Use the helper");
  });

  it.each([
    ["is not offered any more", () => Promise.resolve(taskOf(1, { sendBack: undefined })), "The task has changed."],
    ["did not load", () => Promise.reject(new Error("boom")), "Not loaded. Try again."],
  ])("says when it %s", async (_, answer, said) => {
    show([sendable(1)]);
    api.get.mockImplementation(answer);
    await press("Send Back ONE-1", 1);
    expect(within(rowOf(1)).getByRole("alert").textContent).toBe(said);
    expect(within(rowOf(1)).queryByRole("textbox")).toBeNull();
  });

  it("gives the focus to the task when the button goes", async () => {
    show([sendable(1)]);
    api.get.mockResolvedValue(taskOf(1, { sendBack: undefined }));
    within(rowOf(1)).getByRole("button", { name: "Send Back ONE-1" }).focus();
    await press("Send Back ONE-1", 1);
    expect(within(rowOf(1)).queryByRole("button", { name: /Send Back/ })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Task 1" }));
  });

  it("moves no button under the hand when the comments arrive", async () => {
    await start(undefined, taskOf(1, { sendBack: PICKABLE }));
    await look();
    expect(waits(/^Approve/, 2)).toBe(false);
    api.get.mockResolvedValue({ comments: [], incomplete: false });
    await pressAgain("Pick Comments", 1);
    expect(waits(/^Approve/, 2)).toBe(true);
  });

  it("says why an empty form is gone when its comments could not be read for it", async () => {
    await start(undefined, taskOf(1, { sendBack: PICKABLE }));
    await look();
    api.get.mockImplementation((path: string) => (path.endsWith("/comments") ? Promise.reject(conflict("no")) : Promise.resolve(taskOf(1, { sendBack: undefined }))));
    await pressAgain("Pick Comments", 1);
    expect(within(rowOf(1)).getByTestId("send-back-headline").textContent).toBe("The task has changed");
    await press("Close", 1);
    expect(screen.queryByTestId("send-back-panel")).toBeNull();
  });

  it("holds an empty form in the list only as long as there is something to send back", async () => {
    await start([sendable(1)], taskOf(1, { sendBack: PICKABLE }));
    api.get.mockResolvedValue(taskOf(1, { linkedPRs: [link(1, { state: "merged" })], sendBack: undefined }));
    api.post.mockRejectedValue(conflict("no"));
    await press(/^Approve/, 1);
    expect(screen.getByText("Nothing waits for you.")).toBeTruthy();
  });

  it("acts only on what has been on the screen for a moment", async () => {
    await start();
    await act(async () => fireEvent.change(box(1), { target: { value: "x" } }));
    await pressAgain("Send Back", 1);
    await act(async () => fireEvent.submit(box(1).closest("form")!));
    expect(api.post).not.toHaveBeenCalled();
    expect(waits(/^Approve/, 2)).toBe(true);
    await press("Cancel", 1);
    await pressAgain("Send Back ONE-1", 1);
    expect(within(rowOf(1)).queryByRole("textbox")).toBeNull();
  });

  it("does not open on a press as the list appears, and reads the task once for two", async () => {
    const { answer, arrive } = later();
    api.get.mockReturnValue(answer);
    show([sendable(1)]);
    await pressAgain("Send Back ONE-1", 1);
    expect(api.get).not.toHaveBeenCalled();
    await press("Send Back ONE-1", 1);
    await look();
    await pressAgain("Loading… ONE-1", 1);
    expect(api.get).toHaveBeenCalledTimes(1);
    await arrive(taskOf(1));
    expect(box(1)).toBeTruthy();
  });

  it("does not forget what was typed by the second click on Send Back", async () => {
    await start();
    await write(1, "Use the helper");
    api.post.mockRejectedValue(conflict("no"));
    api.get.mockResolvedValue(taskOf(1, { linkedPRs: [link(1, { state: "merged" })], sendBack: undefined }));
    await press("Send Back", 1);
    await pressAgain("Close", 1);
    expect(unsent(1)).toContain("Use the helper");
    await press("Close", 1);
    expect(titles()).toEqual(["Task 2"]);
  });

  it("leaves the focus in the form of another row that the reader went on to", async () => {
    await start();
    const { answer, arrive } = later();
    api.get.mockReturnValue(answer);
    await press("Send Back ONE-2", 2);
    box(1).focus();
    await arrive(taskOf(2));
    expect(box(2)).toBeTruthy();
    expect(document.activeElement).toBe(box(1));
  });

  it("takes the focus from elsewhere in its own row", async () => {
    show([sendable(1)]);
    const { answer, arrive } = later();
    api.get.mockReturnValue(answer);
    await press("Send Back ONE-1", 1);
    within(rowOf(1)).getByRole("button", { name: /^Approve/ }).focus();
    await arrive(taskOf(1));
    expect(document.activeElement).toBe(box(1));
  });

  it("does not read a task again that was sent back while its approval was under way", async () => {
    await start();
    const { answer, arrive } = later();
    api.post.mockImplementation((path: string) => (path.endsWith("/approval") ? answer.then(() => Promise.reject(conflict("no"))) : Promise.resolve(taskOf(1))));
    await press(/^Approve/, 1);
    await write(1, "Use the helper");
    await press("Send Back", 1);
    expect(titles()).toEqual(["Task 2"]);
    const asked = api.get.mock.calls.length;
    await arrive(null);
    expect(api.get).toHaveBeenCalledTimes(asked);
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

  it.each([["Approve", "approved"], ["Reject", "rejected"]] as const)("that is a plan is named so, and %s takes it out of the list and says so", async (button, verdict) => {
    const plan = { ...question, kind: "plan", text: "What Changes: keep the owner", plan: { basis: "b1", edited: false, finished: false, ranSince: false, agentPlans: true } };
    api.get.mockResolvedValue(task({ question: plan }));
    api.post.mockResolvedValue(task({ question: { ...plan, state: "answered", answer: { option: "", text: "", verdict } } }));
    show([row(1, { waitsFor: "question", status: "asked", question: plan as never, linkedPRs: undefined }), row(2)]);
    expect(rowOf(1).textContent).toContain("Plan");
    expect(rowOf(1).textContent).not.toContain("Question");
    expect(rowOf(1).querySelector("p")?.textContent).toBe("What Changes: keep the owner");

    await press("Review Plan ONE-1", 1);
    const panel = within(rowOf(1)).getByTestId("question-panel");
    expect(panel.getAttribute("aria-labelledby")!.split(" ").map((id) => document.getElementById(id)?.textContent)).toEqual(["Plan waits for approval"]);
    expect([waits("Approve", 1), waits("Reject", 1)]).toEqual([true, true]);
    await pressAgain("Reject", 1);
    await pressAgain("Approve", 1);
    expect(api.post).not.toHaveBeenCalled();
    await press(button, 1);
    expect(api.post).toHaveBeenCalledWith("/api/projects/p1/tasks/t1/answer", { question: "q1", verdict, basis: "b1" });
    expect(titles()).toEqual(["Task 2"]);
    expect(screen.getByRole("status").textContent).toBe(`ONE-1 plan ${verdict}`);
  });

  it("of an agent session is answered in its row too, with nothing said of a run to continue", async () => {
    const ofSession = { ...question, askedBy: { kind: "session", stepName: "" } };
    api.get.mockResolvedValue(task({ question: ofSession }));
    api.post.mockResolvedValue(task({ question: ofSession }));
    show([row(1, { waitsFor: "question", status: "asked", question: ofSession as never, linkedPRs: undefined }), row(2)]);
    expect(rowOf(1).textContent).toContain("Question");
    expect(rowOf(1).textContent).toContain("Which one?");

    await press("Answer ONE-1", 1);
    expect(within(rowOf(1)).getByTestId("question-panel").textContent).toContain("An agent needs an answer");
    expect(within(rowOf(1)).queryByRole("button", { name: "Answer and Continue" })).toBeNull();
    await write("The first");
    await press("Answer", 1);
    expect(api.post).toHaveBeenCalledWith("/api/projects/p1/tasks/t1/answer", { question: "q1", text: "The first" });
    expect(titles()).toEqual(["Task 2"]);
  });

  it("of an agent session that has gone says so once the row is opened, and takes no answer", async () => {
    const ofSession = { ...question, askedBy: { kind: "session", stepName: "" } };
    api.get.mockResolvedValue(task({ question: { ...ofSession, state: "closed", canAnswer: false } }));
    show([row(1, { waitsFor: "question", status: "asked", question: ofSession as never, linkedPRs: undefined })]);

    await press("Answer ONE-1", 1);
    expect(within(rowOf(1)).getByTestId("question-panel").textContent).toContain("Not answered: the agent stopped waiting");
    expect(screen.queryByRole("textbox")).toBeNull();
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

describe("a button acts only on what has been on the screen for a moment", () => {
  const opened = { question: { status: "asked", question, earlierQuestions: [] }, verdict: { status: "asked", decision } };
  const readsBoth = () =>
    api.get.mockImplementation((path: string) => {
      const _id = path.split("/").pop()!;
      return Promise.resolve({ ...(_id === "t1" || _id === "t2" ? opened.verdict : opened.question), _id });
    });
  const sent = () => api.post.mock.calls.map(([path, body]) => [/tasks\/(\w+)\//.exec(path)![1], body.verdict ?? path.split("/").pop()]);

  it("not as the list appears", async () => {
    show([row(1)]);
    await pressAgain(/^Approve/, 1);
    expect(api.post).not.toHaveBeenCalled();
    expect(waits(/^Approve/, 1)).toBe(true);
    await look();
    expect(waits(/^Approve/, 1)).toBe(false);
  });

  it("approve: the next row, and the eleventh in the place of the tenth", async () => {
    api.post.mockImplementation((_path: string, { url }: { url: string }) => Promise.resolve({ approvals: [approval(Number(url.split("/").pop()))] }));
    show(Array.from({ length: 12 }, (_, at) => row(at + 1)));
    await press(/^Approve/, 3);
    await pressAgain(/^Approve/, 4);
    await pressAgain(/^Approve/, 11);
    expect(sent()).toEqual([["t3", "approval"]]);
    await press(/^Approve/, 11);
    expect(sent()).toHaveLength(2);
  });

  it("decline: the change below", async () => {
    readsBoth();
    api.post.mockResolvedValue({});
    show([refusedChange(1), refusedChange(2)]);
    await press(/^Review Change/, 1);
    await press(/^Review Change/, 2);
    await press("Decline", 1);
    await pressAgain("Decline", 2);
    await pressAgain("Give Up", 2);
    expect(sent()).toEqual([["t1", "decline"]]);
    expect(screen.queryByRole("dialog")).toBeNull();
    await press("Decline", 2);
    expect(sent()).toHaveLength(2);
  });

  it("accept: the change below, and the dialog that opens under the hand", async () => {
    readsBoth();
    api.post.mockResolvedValue({});
    show([refusedChange(1), refusedChange(2)]);
    await press(/^Review Change/, 1);
    await press(/^Review Change/, 2);
    await press("Accept and Push", 1);
    const confirm = () => act(async () => fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Accept and Push" })));
    await confirm();
    expect(api.post).not.toHaveBeenCalled();
    await look();
    await confirm();
    expect(sent()).toEqual([["t1", "accept"]]);
    await pressAgain("Accept and Push", 2);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("answer: the question below, by the button and by the form", async () => {
    readsBoth();
    api.post.mockResolvedValue(opened.question);
    show([asks(3), asks(4)]);
    for (const n of [3, 4]) {
      await press(/^Answer O/, n);
      await act(async () => fireEvent.change(within(rowOf(n)).getByRole("textbox"), { target: { value: "So" } }));
    }
    await press("Answer and Continue", 3);
    await pressAgain("Answer and Continue", 4);
    await act(async () => fireEvent.submit(within(rowOf(4)).getByRole("textbox").closest("form")!));
    expect(sent()).toEqual([["t3", "answer"]]);
    await press("Answer and Continue", 4);
    expect(sent()).toHaveLength(2);
  });

  it("nor while another row opens above it", async () => {
    readsBoth();
    show([refusedChange(1), row(5)]);
    await press(/^Review Change/, 1);
    await pressAgain(/^Approve/, 5);
    await pressAgain("Close ONE-1", 1);
    expect(api.post).not.toHaveBeenCalled();
    expect(screen.getByTestId("decision-panel")).toBeTruthy();
  });
});

describe("where the focus goes", () => {
  it("stays with somebody who has gone on to another row meanwhile", async () => {
    api.get.mockResolvedValue({ _id: "t2", status: "asked", question, earlierQuestions: [] });
    const approving = later();
    api.post.mockReturnValue(approving.answer);
    show([row(1), asks(2), row(3)]);
    await press("Answer ONE-2", 2);
    await press(/^Approve/, 1);
    const box = screen.getByRole("textbox");
    box.focus();
    await approving.arrive({ approvals: [approval(1)] });
    expect(titles()).toEqual(["Task 2", "Task 3"]);
    expect(document.activeElement).toBe(box);
  });

  it("goes to a row that is still there when two approvals were under way", async () => {
    const [first, second] = [later(), later()];
    api.post.mockReturnValueOnce(first.answer).mockReturnValueOnce(second.answer);
    show([row(1), row(2), row(3)]);
    await press(/^Approve/, 1);
    await pressAgain(/^Approve/, 2);
    (document.activeElement as HTMLElement).blur();
    await second.arrive({ approvals: [approval(2)] });
    (document.activeElement as HTMLElement).blur();
    await first.arrive({ approvals: [approval(1)] });
    expect(titles()).toEqual(["Task 3"]);
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Task 3" }));
  });
});

describe("where the focus goes in a row that still waits", () => {
  const shared = (n: number, ...links: number[]) => row(n, { linkedPRs: links.map((each) => link(each)) as never });
  const approve = async (number: number) => {
    await look();
    const button = within(rowOf(1)).getByRole("button", { name: new RegExp(`^Approve #${number} `) });
    button.focus();
    await act(async () => fireEvent.click(button));
  };
  const line = () => document.activeElement?.closest("[data-testid=pr-approval]");

  it("is its next pull request, even when the same approval takes another row away", async () => {
    api.post.mockResolvedValue({ approvals: [approval(7)] });
    show([shared(1, 7, 8), shared(2, 7), row(3)]);
    await approve(7);
    expect(titles()).toEqual(["Task 1", "Task 3"]);
    expect(rowOf(1).contains(document.activeElement)).toBe(true);
    expect(document.activeElement!.textContent).toContain("Not approved");
    expect(line()).toBe(within(rowOf(1)).getAllByTestId("pr-approval")[1]);
  });

  it("is the one left before it", async () => {
    api.post.mockResolvedValue({ approvals: [approval(8)] });
    show([shared(1, 7, 8), row(3)]);
    await approve(8);
    expect(line()).toBe(within(rowOf(1)).getAllByTestId("pr-approval")[0]);
  });
});

it("keeps the focus in a row whose approval is withdrawn, whatever leaves the list with it", async () => {
  api.del.mockResolvedValue({ approvals: [] });
  api.get.mockResolvedValue({ _id: "t1", status: "checking", linkedPRs: [link(7), link(8)], approvals: [] });
  show([row(1, { linkedPRs: [link(7), link(8)] as never, approvals: [approval(8)] as never }), row(2, { approvals: [approval(2)] as never }), row(3)]);
  await look();
  const button = within(rowOf(1)).getByRole("button", { name: /^Withdraw/ });
  button.focus();
  await act(async () => fireEvent.click(button));
  expect(titles()).toEqual(["Task 1", "Task 3"]);
  expect(document.activeElement).toBe(within(rowOf(1)).getAllByTestId("pr-approval")[1].querySelector("p"));
});

describe("a row somebody else has approved", () => {
  it("is not called the reader's own work", async () => {
    api.post.mockResolvedValue({ approvals: [approval(1, BOB)] });
    show([row(1), row(2)]);
    await press(/^Approve/, 1);
    expect(titles()).toEqual(["Task 2"]);
    expect(screen.getByRole("status").textContent).toBe("ONE-1 approved by Bob");
  });

  it("is said apart from the reader's own, and both are named where both approved", async () => {
    api.post.mockResolvedValue({ approvals: [approval(1)] });
    show([row(1), row(2, { linkedPRs: [link(1), link(2)] as never, approvals: [approval(2, BOB)] as never })]);
    await press(/^Approve/, 1);
    expect(screen.getByRole("status").textContent).toBe("ONE-1 approved; ONE-2 approved by you and Bob");
  });
});

describe("a pull request on two tasks", () => {
  const shared = (n: number, ...links: number[]) => row(n, { linkedPRs: links.map((each) => link(each)) as never });

  it("takes both off the list with one approval", async () => {
    api.post.mockResolvedValue({ approvals: [approval(7)] });
    show([shared(1, 7), shared(2, 7), row(3)]);
    await press(/^Approve/, 1);
    expect(titles()).toEqual(["Task 3"]);
    expect(screen.getByRole("status").textContent).toBe("ONE-1, ONE-2 approved");
  });

  it("is approved on the other as well when that waits for another one", async () => {
    api.post.mockResolvedValue({ approvals: [approval(7)] });
    show([shared(1, 7), shared(2, 7, 8)]);
    await press(/^Approve/, 1);
    expect(within(rowOf(2)).getAllByTestId("pr-approval").map((each) => /Not approved|Approved/.exec(each.textContent!)![0])).toEqual(["Approved", "Not approved"]);
  });

  it("is not taken for approved where the board read another commit of it", async () => {
    api.post.mockResolvedValue({ approvals: [approval(7)] });
    show([shared(1, 7), row(2, { linkedPRs: [link(7, { headSha: "c".repeat(40) })] as never })]);
    await press(/^Approve/, 1);
    expect(titles()).toEqual(["Task 2"]);
    expect(screen.getByTestId("pr-approval").textContent).toContain("Not approved");
  });
});

it("sends with a verdict the commit that was on the screen", async () => {
  api.get.mockResolvedValue({ _id: "t1", status: "asked", decision });
  api.post.mockResolvedValue({});
  show([refusedChange(1)]);
  await press(/^Review Change/, 1);
  await press("Decline", 1);
  expect(api.post).toHaveBeenCalledWith("/api/projects/p1/tasks/t1/decision", { verdict: "decline", commit: HEAD });
});
