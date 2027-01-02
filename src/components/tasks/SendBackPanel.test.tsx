// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { COMMENTS_CHANGED, COMMENTS_UNREAD, NO_PULL_REQUEST, wasSettled } from "@/lib/send-back-words";
import { NO_WAY_BACK } from "@/lib/task-question-record";
import type { ApiPullRequestComment, ApiSendBack, ApiTask } from "@/types";

const post = vi.fn();
const get = vi.fn();
vi.mock("@/hooks/use-api", () => ({ useApi: () => ({ post, get }) }));

const { SendBackPanel } = await import("./SendBackPanel");

const PULL_REQUEST = { url: "https://github.com/acme/api/pull/12", number: 12, title: "Export the **invoices**" };
const OFFERED: ApiSendBack = { pullRequest: PULL_REQUEST, canSend: true };
const SENT = { remarks: "Use the _existing_ helper\n<b>please</b>", by: { _id: "u1", username: "ann", fullName: "Ann One" }, at: "2027-01-01T10:00:00Z" };
const task = (sendBack?: ApiSendBack) => ({ _id: "t1", status: "review", sendBack }) as unknown as ApiTask;

function open(first = task(OFFERED)) {
  let reloaded = first;
  const view = (now: ApiTask) => <SendBackPanel projectId="TP" task={now} onSent={onSent} onReload={onReload} />;
  const onSent = vi.fn(async (_reply: ApiTask) => act(() => rerender(view(reloaded))));
  const onReload = vi.fn(async () => act(() => rerender(view(reloaded))));
  const { rerender } = render(view(first));
  return { onSent, onReload, afterwards: (now: ApiTask) => (reloaded = now), becomes: (now: ApiTask) => rerender(view(now)) };
}

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const headline = () => screen.getByTestId("send-back-headline");
const status = () => screen.getByTestId("send-back-status").textContent;
const box = () => screen.getByRole("textbox", { name: "What to Change" }) as HTMLTextAreaElement;
const write = (value: string) => fireEvent.change(box(), { target: { value } });
const refusal = (code: number, message: string, body = {}) => Object.assign(new Error(message), { status: code, body });

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("sending delivered work back", () => {
  it.each([
    ["nothing was delivered", undefined],
    ["the reader may not send it back", { ...OFFERED, canSend: false }],
  ])("is not there where %s", (_, sendBack) => {
    open(task(sendBack));
    expect(screen.queryByTestId("send-back-panel")).toBeNull();
  });

  it("names the pull request it goes to, as plain text", () => {
    open();
    const link = screen.getByRole("link", { name: "#12 Export the **invoices**" });
    expect(link.getAttribute("href")).toBe(PULL_REQUEST.url);
    expect(link.getAttribute("rel")).toContain("noopener");
  });

  it("names the branch it goes to, where the board knows it", () => {
    const { becomes } = open();
    expect(screen.queryByTestId("send-back-branch")).toBeNull();
    becomes(task({ ...OFFERED, pullRequest: { ...PULL_REQUEST, branch: "feature/invoices" } }));
    expect(screen.getByTestId("send-back-branch").textContent).toBe("feature/invoices");
  });

  it("sends what was written, trimmed, and then shows it with who wrote it", async () => {
    const reply = task();
    post.mockResolvedValue(reply);
    const { onSent, afterwards } = open();
    afterwards(task({ pullRequest: PULL_REQUEST, canSend: false, sent: { ...SENT, handover: { willRun: true } } as ApiSendBack["sent"] }));

    press("Send Back With Remarks");
    expect(document.activeElement).toBe(box());
    expect(screen.getByRole("button", { name: "Send Back" }).getAttribute("aria-disabled")).toBe("true");
    write("  Use the helper  ");
    press("Send Back");

    await waitFor(() => expect(onSent).toHaveBeenCalledWith(reply));
    expect(post).toHaveBeenCalledWith("/api/projects/TP/tasks/t1/send-back", { pullRequest: PULL_REQUEST.url, remarks: "Use the helper" });
    await waitFor(() => expect(document.activeElement).toBe(headline()));
    expect(headline().textContent).toBe("Sent back to be corrected");
    expect(screen.getByTestId("sent-back-remarks").textContent).toBe(SENT.remarks);
    expect(screen.getByTestId("send-back-panel").textContent).toContain("By Ann One");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByTestId("question-will-not-run")).toBeNull();
  });

  it("gives the focus back to its button on Cancel, and keeps what was written", async () => {
    open();
    press("Send Back With Remarks");
    write("Half a thought");
    press("Cancel");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Send Back With Remarks" })));
    press("Send Back With Remarks");
    expect(box().value).toBe("Half a thought");
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    [refusal(409, wasSettled("merged")), "Not sent: the pull request was merged"],
    [refusal(409, wasSettled("closed")), "Not sent: the pull request was closed"],
    [refusal(409, NO_PULL_REQUEST), "Not sent: the task has changed"],
    [refusal(409, NO_WAY_BACK), "Not sent: the board has no approved column"],
    [refusal(403, "no"), "Not sent: you may not move this task"],
    [refusal(409, "held", { holdConflict: { user: { username: "ben", fullName: "Ben Two" } } }), "Not sent: the task was taken by Ben Two"],
  ])("says why it was refused and keeps the remarks in sight: %s", async (error, said) => {
    post.mockRejectedValue(error);
    const { onReload, onSent, afterwards } = open();
    afterwards(task());
    press("Send Back With Remarks");
    write("Use the helper");
    press("Send Back");

    await waitFor(() => expect(headline().textContent).toBe(said));
    await waitFor(() => expect(document.activeElement).toBe(headline()));
    expect(status()).toBe("");
    expect(onReload).toHaveBeenCalledOnce();
    expect(onSent).not.toHaveBeenCalled();
    expect(screen.getByTestId("send-back-unsent").textContent).toContain("Use the helper");
  });

  const byBen = task({ pullRequest: PULL_REQUEST, canSend: false, sent: { ...SENT, by: { _id: "u2", username: "ben", fullName: "Ben Two" }, handover: { willRun: true } } as ApiSendBack["sent"] });

  it("keeps what was written, and says it was not sent, where somebody else sent the work back first", async () => {
    post.mockRejectedValue(refusal(409, "changed"));
    const { afterwards } = open();
    afterwards(byBen);
    press("Send Back With Remarks");
    write("Use the helper");
    press("Send Back");

    await waitFor(() => expect(status()).toBe("Not sent: the work was sent back already."));
    expect(screen.getByTestId("sent-back-remarks").textContent).toBe(SENT.remarks);
    expect(screen.getByTestId("send-back-unsent").textContent).toBe("Your RemarksUse the helper");
  });

  it.each([
    ["sent back by somebody else", byBen, "Sent back to be corrected", "Not sent: the work was sent back already."],
    ["moved", task(), "Not sent: the task has changed", ""],
  ])("keeps what is being written where the task turns out to be %s", (_, now, title, line) => {
    const { becomes } = open();
    press("Send Back With Remarks");
    write("Half a thought");
    becomes(now);

    expect(headline().textContent).toBe(title);
    expect(status()).toBe(line);
    expect(screen.getByTestId("send-back-unsent").textContent).toContain("Half a thought");
    expect(document.activeElement).toBe(headline());

    becomes(task(OFFERED));
    expect(box().value).toBe("Half a thought");
  });

  it("does not give what was said of an attempt as the reason the form is gone", async () => {
    post.mockRejectedValue(new Error("Failed to fetch"));
    const { becomes } = open();
    press("Send Back With Remarks");
    write("Use the helper");
    press("Send Back");
    await waitFor(() => expect(status()).toBe("Not sent. Try again."));
    becomes(task());
    expect(headline().textContent).toBe("Not sent: the task has changed");
  });

  it("says nothing of unsent remarks where its own arrived though the answer did not", async () => {
    post.mockRejectedValue(new Error("Failed to fetch"));
    const { becomes } = open();
    press("Send Back With Remarks");
    write(SENT.remarks);
    press("Send Back");
    await waitFor(() => expect(status()).toBe("Not sent. Try again."));
    becomes(byBen);
    expect(status()).toBe("");
    expect(screen.queryByTestId("send-back-unsent")).toBeNull();
  });

  it("says why in its place where it can still be sent", async () => {
    post.mockRejectedValue(refusal(409, NO_WAY_BACK));
    open();
    press("Send Back With Remarks");
    write("Use the helper");
    press("Send Back");

    await waitFor(() => expect(status()).toBe("Not sent: the board has no approved column."));
    expect(headline().textContent).toBe("The pull request is open");
    expect(box().value).toBe("Use the helper");
  });

  it("lets a failed one be tried again", async () => {
    post.mockRejectedValue(new Error("Failed to fetch"));
    const { onReload } = open();
    press("Send Back With Remarks");
    write("Use the helper");
    press("Send Back");

    await waitFor(() => expect(status()).toBe("Not sent. Try again."));
    expect(onReload).not.toHaveBeenCalled();
    expect(box().value).toBe("Use the helper");
    expect(screen.queryByTestId("send-back-unsent")).toBeNull();
  });
});

describe("work that was sent back", () => {
  it("says that nothing will run it", () => {
    open(task({ pullRequest: PULL_REQUEST, canSend: false, sent: { ...SENT, handover: { willRun: false } } as ApiSendBack["sent"] }));
    expect(screen.getByTestId("question-will-not-run")).toBeTruthy();
  });

  it("says one thing where the reader's own worker is too old for it", () => {
    open(task({ pullRequest: PULL_REQUEST, canSend: false, sent: { ...SENT, by: null, handover: { willRun: false }, machineNeedsUpdate: true } as ApiSendBack["sent"] }));
    expect(screen.getByTestId("send-back-needs-update").textContent).toBe("Update the worker on your machine to run it.");
    expect(screen.queryByTestId("question-will-not-run")).toBeNull();
    expect(screen.getByTestId("send-back-panel").textContent).toContain("By a deleted user");
  });
});

describe("picking comments from the pull request (BP-1286)", () => {
  const PICKABLE = { ...OFFERED, canPick: true as const };
  const comment = (id: string, over: Partial<ApiPullRequestComment> = {}): ApiPullRequestComment => ({
    id, version: `v-${id}`, author: id, bot: false, place: `src/${id}.ts:1`, resolved: false, outdated: false, text: `Change ${id}`, at: "2027-01-01T09:00:00Z", url: `${PULL_REQUEST.url}#${id}`, tooLong: false, ...over,
  });
  const answer = (...comments: ApiPullRequestComment[]) => ({ comments, incomplete: false });
  const tick = (name: RegExp) => screen.getByRole("checkbox", { name }) as HTMLInputElement;
  const rows = () => screen.getByTestId("pick-comments").querySelectorAll("li");
  const sendButton = () => screen.getByRole("button", { name: "Send Back" }) as HTMLButtonElement;

  async function openList(...comments: ApiPullRequestComment[]) {
    get.mockResolvedValueOnce(answer(...comments));
    const opened = open(task(PICKABLE));
    press("Send Back With Remarks");
    press("Pick Comments");
    await screen.findByTestId("pick-comments");
    return opened;
  }

  it("asks for them only when told to, and ticks none", async () => {
    get.mockResolvedValue(answer(comment("ann"), comment("bob", { bot: true, resolved: true, outdated: true, place: "" })));
    open(task(PICKABLE));
    press("Send Back With Remarks");
    expect(get).not.toHaveBeenCalled();
    press("Pick Comments");
    await screen.findByTestId("pick-comments");

    expect(get).toHaveBeenCalledExactlyOnceWith("/api/projects/TP/tasks/t1/send-back/comments");
    expect(screen.getAllByRole("checkbox").filter((each) => (each as HTMLInputElement).checked)).toEqual([]);
    expect(sendButton().getAttribute("aria-disabled")).toBe("true");
    expect(rows()[0].textContent).toContain("ann src/ann.ts:1");
    expect(rows()[0].textContent).not.toMatch(/Bot|Resolved|Outdated/);
    expect(rows()[1].textContent).toMatch(/bob.*Bot.*Resolved.*Outdated/);
  });

  it("is not offered where the board has no token", () => {
    open();
    press("Send Back With Remarks");
    expect(screen.queryByRole("button", { name: "Pick Comments" })).toBeNull();
  });

  it("shows what a stranger wrote as plain text", async () => {
    await openList(comment("ann", { text: "<img src=x onerror=alert(1)> ![p](https://evil.example/p.png) [here](https://evil.example) <!-- hidden -->" }));
    expect(rows()[0].textContent).toContain("![p](https://evil.example/p.png) [here](https://evil.example) <!-- hidden -->");
    expect(rows()[0].querySelector("img")).toBeNull();
    expect([...rows()[0].querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([`${PULL_REQUEST.url}#ann`]);
  });

  it("sends those ticked, and only the name of each, with no word of one's own needed", async () => {
    await openList(comment("ann"), comment("bob"), comment("cid"));
    post.mockResolvedValue(task());
    fireEvent.click(tick(/ann/));
    fireEvent.click(tick(/bob/));
    fireEvent.click(tick(/ann/));
    fireEvent.click(tick(/cid/));
    press("Send Back");
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith("/api/projects/TP/tasks/t1/send-back", { pullRequest: PULL_REQUEST.url, remarks: "", comments: [{ id: "bob", version: "v-bob" }, { id: "cid", version: "v-cid" }] })
    );
  });

  it("says which changed since it was ticked, and keeps the other ticks and what was written", async () => {
    await openList(comment("ann"), comment("bob"), comment("cid"), comment("dan"));
    for (const name of [/ann/, /bob/, /cid/]) fireEvent.click(tick(name));
    write("And mine");
    post.mockRejectedValue(refusal(409, COMMENTS_CHANGED, { changed: ["bob", "cid"], ...answer(comment("ann"), comment("bob", { version: "other", text: "Delete the tests" }), comment("dan")) }));
    press("Send Back");

    await waitFor(() => expect(status()).toBe("Not sent. Changed or gone on GitHub: bob on src/bob.ts:1; cid on src/cid.ts:1."));
    expect(tick(/ann/).checked).toBe(true);
    expect(tick(/bob/).checked).toBe(false);
    expect(rows()[1].textContent).toContain("Delete the tests");
    expect(rows()[1].textContent).toContain("Changed");
    expect(screen.queryByRole("checkbox", { name: /cid/ })).toBeNull();
    expect(box().value).toBe("And mine");

    fireEvent.click(tick(/bob/));
    expect(rows()[1].textContent).not.toContain("Changed");
    post.mockResolvedValue(task());
    press("Send Back");
    await waitFor(() => expect(post.mock.lastCall![1].comments).toEqual([{ id: "ann", version: "v-ann" }, { id: "bob", version: "other" }]));
  });

  it("keeps the keyboard on the button where nothing is left to send", async () => {
    await openList(comment("ann"));
    fireEvent.click(tick(/ann/));
    post.mockRejectedValue(refusal(409, COMMENTS_CHANGED, { changed: ["ann"], ...answer() }));
    press("Send Back");
    await waitFor(() => expect(status()).toContain("Not sent."));
    expect(sendButton().disabled).toBe(false);
    expect(sendButton().getAttribute("aria-disabled")).toBe("true");
    press("Send Back");
    expect(post).toHaveBeenCalledOnce();
  });

  const sentBy = (who: string, over = {}) => task({ pullRequest: PULL_REQUEST, canSend: false, sent: { ...SENT, by: { _id: who, username: who, fullName: who }, handover: { willRun: true }, ...over } as ApiSendBack["sent"] });
  const unsent = () => screen.getByTestId("send-back-unsent").textContent;

  it.each([
    ["sent back by somebody else", sentBy("ben"), "Sent back to be corrected"],
    ["moved", task(), "Not sent: the task has changed"],
  ])("keeps remarks and ticks together where the task turns out to be %s, and gives both back with the form", async (_, now, title) => {
    const { becomes } = await openList(comment("ann"), comment("bob"), comment("cid"));
    write("Half a thought");
    fireEvent.click(tick(/ann/));
    fireEvent.click(tick(/cid/));
    becomes(now);
    expect(headline().textContent).toBe(title);
    expect(unsent()).toBe("Your RemarksHalf a thoughtPicked Commentsann on src/ann.ts:1; cid on src/cid.ts:1");
    expect(document.activeElement).toBe(headline());

    becomes(task(PICKABLE));
    expect(box().value).toBe("Half a thought");
    expect([/ann/, /bob/, /cid/].map((name) => tick(name).checked)).toEqual([true, false, true]);
    post.mockResolvedValue(task());
    press("Send Back");
    await waitFor(() => expect(post.mock.lastCall![1]).toEqual({ pullRequest: PULL_REQUEST.url, remarks: "Half a thought", comments: [{ id: "ann", version: "v-ann" }, { id: "cid", version: "v-cid" }] }));
  });

  it.each([
    ["the form stays", task(PICKABLE), false],
    ["somebody else sent it back first", sentBy("ben"), true],
    ["the task was moved", task(), true],
  ])("keeps remarks and ticks together after a refusal where %s", async (_, now, gone) => {
    const { becomes, afterwards } = await openList(comment("ann"), comment("bob"));
    write("Mine");
    fireEvent.click(tick(/ann/));
    afterwards(now);
    post.mockRejectedValue(refusal(409, "changed"));
    press("Send Back");
    if (gone) {
      await waitFor(() => expect(unsent()).toBe("Your RemarksMinePicked Commentsann on src/ann.ts:1"));
      becomes(task(PICKABLE));
    } else await waitFor(() => expect(status()).toBe("Not sent: the task has changed."));
    expect(box().value).toBe("Mine");
    expect([tick(/ann/).checked, tick(/bob/).checked]).toEqual([true, false]);
  });

  it("keeps ticks with no word beside them too", async () => {
    const { becomes } = await openList(comment("ann"));
    fireEvent.click(tick(/ann/));
    becomes(task());
    expect(unsent()).toBe("Picked Commentsann on src/ann.ts:1");
    becomes(sentBy("ben", { remarks: "" }));
    expect(unsent()).toBe("Picked Commentsann on src/ann.ts:1");
  });

  const asSent = (id: string, over = {}) => {
    const { id: _id, version: _version, tooLong: _tooLong, ...stored } = comment(id);
    return { ...stored, ...over };
  };

  it.each([
    ["with other words in one", { remarks: "Mine", comments: [asSent("ann", { text: "Other" })] }],
    ["without them", { remarks: "Mine" }],
    ["with other remarks", { remarks: "Other", comments: [asSent("ann")] }],
  ])("still names them where the work was sent back %s", async (_, over) => {
    const { becomes } = await openList(comment("ann"), comment("bob"));
    write("Mine");
    fireEvent.click(tick(/ann/));
    becomes(sentBy("ben", over));
    expect(unsent()).toContain("ann on src/ann.ts:1");
  });

  async function arrivesUnanswered(then = () => {}) {
    const { becomes } = await openList(comment("ann"), comment("bob"));
    write("Mine");
    fireEvent.click(tick(/ann/));
    post.mockRejectedValue(new Error("Failed to fetch"));
    press("Send Back");
    await waitFor(() => expect(status()).toBe("Not sent. Try again."));
    then();
    becomes(sentBy("u1", { remarks: "Mine", comments: [asSent("ann")] }));
    expect(screen.queryByTestId("send-back-unsent")).toBeNull();
    expect(status()).toBe("");
    expect(document.activeElement).toBe(headline());
    return becomes;
  }

  it("says nothing of what arrived without an answer, nor once the task goes on", async () => {
    const becomes = await arrivesUnanswered();
    becomes(task());
    expect(screen.queryByTestId("send-back-panel")).toBeNull();
  });

  it.each([
    ["the form still open", () => {}],
    ["the form closed by Cancel", () => press("Cancel")],
  ])("starts the next round empty after one that arrived without an answer, with %s", async (_, then) => {
    const becomes = await arrivesUnanswered(then);
    becomes(task(PICKABLE));
    expect(headline().textContent).toBe("The pull request is open");
    expect(status()).toBe("");
    press("Send Back With Remarks");
    expect(box().value).toBe("");
    expect(screen.queryByTestId("pick-comments")).toBeNull();
    press("Send Back");
    expect(post).toHaveBeenCalledOnce();

    get.mockResolvedValue(answer(comment("ann")));
    press("Pick Comments");
    await screen.findByTestId("pick-comments");
    expect(tick(/ann/).checked).toBe(false);
  });

  it("starts the next round without the refusal of a second try at one that had arrived", async () => {
    const { becomes, afterwards } = await openList(comment("ann"));
    write("Mine");
    post.mockRejectedValueOnce(new Error("Failed to fetch"));
    press("Send Back");
    await waitFor(() => expect(status()).toBe("Not sent. Try again."));
    afterwards(sentBy("u1", { remarks: "Mine" }));
    post.mockRejectedValueOnce(refusal(409, "changed"));
    press("Send Back");
    await waitFor(() => expect(headline().textContent).toBe("Sent back to be corrected"));
    await waitFor(() => expect(document.activeElement).toBe(headline()));

    becomes(task(PICKABLE));
    expect(status()).toBe("");
    press("Send Back With Remarks");
    expect(box().value).toBe("");
  });

  it("does not give a changed comment as the reason the form is gone", async () => {
    const { becomes } = await openList(comment("ann"), comment("bob"));
    fireEvent.click(tick(/ann/));
    fireEvent.click(tick(/bob/));
    get.mockResolvedValue(answer(comment("bob")));
    press("Refresh Comments");
    await waitFor(() => expect(status()).toContain("Changed or gone on GitHub"));
    becomes(task());
    expect(headline().textContent).toBe("Not sent: the task has changed");
    expect(unsent()).toBe("Picked Commentsbob on src/bob.ts:1");
  });

  it("names three that changed and counts the rest", async () => {
    await openList(...["a", "b", "c", "d", "e"].map((id) => comment(id)));
    for (const each of screen.getAllByRole("checkbox")) fireEvent.click(each);
    get.mockResolvedValue(answer());
    press("Refresh Comments");
    await waitFor(() => expect(status()).toBe("Changed or gone on GitHub: a on src/a.ts:1; b on src/b.ts:1; c on src/c.ts:1; and 2 more."));
    expect(screen.getByText("No comments.")).toBeTruthy();
    expect(sendButton().getAttribute("aria-disabled")).toBe("true");
  });

  it("does not let one be ticked that is too long or for which there is no room", async () => {
    await openList(...["a", "b", "c", "d"].map((id) => comment(id, { text: id.repeat(3500) })), comment("long", { tooLong: true }), comment("short", { text: "s".repeat(1500) }));
    expect(tick(/long/).disabled).toBe(true);
    expect(rows()[4].textContent).toContain("Too Long to Pick");
    expect(screen.queryByText("No more can be picked.")).toBeNull();
    for (const name of [/^a/, /^b/, /^c/]) fireEvent.click(tick(name));
    expect(tick(/^d/).disabled).toBe(true);
    expect(tick(/short/).disabled).toBe(false);
    expect(tick(/^a/).disabled).toBe(false);
    expect(screen.queryByText("No more can be picked.")).toBeNull();
    fireEvent.click(tick(/short/));
    expect(screen.getByText("No more can be picked.")).toBeTruthy();
  });

  it("says nothing of room where all there is was picked", async () => {
    await openList(comment("a"), comment("long", { tooLong: true }));
    fireEvent.click(tick(/^a/));
    expect(screen.queryByText("No more can be picked.")).toBeNull();
  });

  it("takes twenty", async () => {
    await openList(...Array.from({ length: 21 }, (_, at) => comment(`n${at}x`)));
    for (const each of screen.getAllByRole("checkbox").slice(0, 20)) fireEvent.click(each);
    expect(tick(/n20x/).disabled).toBe(true);
  });

  it("folds a long one until it is asked for or ticked, so nothing unread is sent", async () => {
    await openList(comment("ann", { text: "line\n".repeat(20) + "the end" }), comment("bob"));
    const text = () => screen.getByText(/the end/);
    expect(text().className).toContain("line-clamp-6");
    press("Show More");
    expect(text().className).not.toContain("line-clamp");
    press("Show Less");
    fireEvent.click(tick(/ann/));
    expect(text().className).not.toContain("line-clamp");
    expect(screen.queryByRole("button", { name: /Show (More|Less)/ })).toBeNull();
  });

  it.each(Object.values(COMMENTS_UNREAD).filter((why) => why !== COMMENTS_UNREAD.none))("says why there is no list: %s", async (why) => {
    get.mockRejectedValue(refusal(409, why));
    const { onReload } = open(task(PICKABLE));
    press("Send Back With Remarks");
    write("Mine");
    press("Pick Comments");
    await waitFor(() => expect(status()).toBe(why));
    expect(onReload).not.toHaveBeenCalled();
    expect(box().value).toBe("Mine");
  });

  it("keeps everything where they could not be read again before sending", async () => {
    const { onReload } = await openList(comment("ann"));
    fireEvent.click(tick(/ann/));
    post.mockRejectedValue(refusal(409, COMMENTS_UNREAD.answer));
    press("Send Back");
    await waitFor(() => expect(status()).toBe("Not sent. GitHub did not answer. Try again."));
    expect(tick(/ann/).checked).toBe(true);
    expect(onReload).not.toHaveBeenCalled();
  });

  it("keeps the list and its ticks where GitHub answered only in part and one of them is missing", async () => {
    await openList(comment("ann"), comment("bob"));
    fireEvent.click(tick(/ann/));
    get.mockResolvedValue({ ...answer(comment("bob")), incomplete: true, partial: true });
    press("Refresh Comments");
    await waitFor(() => expect(status()).toBe("GitHub did not answer. Try again."));
    expect(tick(/ann/).checked).toBe(true);

    get.mockResolvedValue({ ...answer(comment("ann")), incomplete: true, partial: true });
    press("Refresh Comments");
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(tick(/ann/).checked).toBe(true);
    expect(status()).toBe("");
  });

  it("drops the ticks with the list once the board's token is gone, so that one's own words can be sent", async () => {
    const { onReload, afterwards } = await openList(comment("ann"));
    fireEvent.click(tick(/ann/));
    write("Mine");
    afterwards(task(OFFERED));
    post.mockRejectedValueOnce(refusal(409, COMMENTS_UNREAD.none));
    press("Send Back");
    await waitFor(() => expect(status()).toBe(`Not sent. ${COMMENTS_UNREAD.none}`));
    expect(onReload).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("pick-comments")).toBeNull();
    expect(box().value).toBe("Mine");
    write("");
    expect(sendButton().getAttribute("aria-disabled")).toBe("true");

    write("Mine");
    post.mockResolvedValue(task());
    press("Send Back");
    await waitFor(() => expect(post).toHaveBeenLastCalledWith(expect.any(String), { pullRequest: PULL_REQUEST.url, remarks: "Mine" }));
  });

  it("reads the task again where the token was gone before the list was asked for", async () => {
    get.mockRejectedValue(refusal(409, COMMENTS_UNREAD.none));
    const { onReload, afterwards } = open(task(PICKABLE));
    afterwards(task(OFFERED));
    press("Send Back With Remarks");
    press("Pick Comments");
    await waitFor(() => expect(status()).toBe(COMMENTS_UNREAD.none));
    expect(onReload).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: /Comments/ })).toBeNull();
  });

  it("keeps the keyboard where it is while it reads, and reads once", async () => {
    let answered = (_: unknown) => {};
    get.mockReturnValue(new Promise((resolve) => (answered = resolve)));
    open(task(PICKABLE));
    press("Send Back With Remarks");
    write("Mine");
    press("Pick Comments");
    const waiting = screen.getByRole("button", { name: "Reading…" }) as HTMLButtonElement;
    expect(waiting.disabled).toBe(false);
    expect(waiting.getAttribute("aria-disabled")).toBe("true");
    press("Reading…");
    press("Send Back");
    expect(get).toHaveBeenCalledOnce();
    expect(post).not.toHaveBeenCalled();
    await act(async () => answered(answer(comment("ann"))));
    expect(screen.getByRole("button", { name: "Refresh Comments" }).getAttribute("aria-disabled")).toBe("false");
  });

  it("names the link to a comment by who wrote it", async () => {
    await openList(comment("ann"));
    expect(screen.getByRole("link", { name: /^Comment by ann on src\/ann\.ts:1, .*\d/ })).toBeTruthy();
  });

  it("says that some are only on GitHub", async () => {
    get.mockResolvedValue({ ...answer(comment("ann")), incomplete: true });
    open(task(PICKABLE));
    press("Send Back With Remarks");
    press("Pick Comments");
    expect(await screen.findByText("Some comments are only on GitHub.")).toBeTruthy();
  });

  it("shows what was sent, with who wrote it", () => {
    const { id: _id, version: _version, tooLong: _tooLong, ...sent } = comment("ann", { resolved: true });
    open(task({ pullRequest: PULL_REQUEST, canSend: false, sent: { ...SENT, remarks: "", comments: [sent], handover: { willRun: true } } as ApiSendBack["sent"] }));
    expect(screen.queryByTestId("sent-back-remarks")).toBeNull();
    expect(screen.getByTestId("sent-back-comments").textContent).toMatch(/ann src\/ann\.ts:1.*Resolved.*Change ann/);
    expect(screen.queryByRole("checkbox")).toBeNull();
  });
});

describe("a correction that failed CI started (BP-1274)", () => {
  const round = (over = {}): ApiTask =>
    task({
      pullRequest: PULL_REQUEST,
      canSend: false,
      sent: {
        ...SENT,
        remarks: "",
        by: { _id: "m1", username: "mac", fullName: "Mac mini" },
        handover: { willRun: true },
        round: { number: 1, of: 2, failed: [{ name: "test <b>", url: "https://github.com/acme/api/actions/runs/7/job/2" }, { name: "coverage", url: null }] },
        ...over,
      } as ApiSendBack["sent"],
    });

  it("shows its number and what failed, each a link to GitHub where there is one", () => {
    open(round());
    expect(headline().textContent).toBe("Correction 1 of 2: CI failed");
    expect(screen.getByRole("link", { name: "test <b>" }).getAttribute("href")).toBe("https://github.com/acme/api/actions/runs/7/job/2");
    expect(screen.getByTestId("sent-back-checks").textContent).toBe("test <b>coverage");
    expect(screen.queryByRole("link", { name: "coverage" })).toBeNull();
    expect(screen.queryByTestId("sent-back-remarks")).toBeNull();
    expect(screen.getByTestId("send-back-panel").textContent).not.toContain("By ");
  });

  it("says that nothing will run it, as for any other", () => {
    open(round({ machineNeedsUpdate: true }));
    expect(screen.getByTestId("send-back-needs-update")).toBeTruthy();
  });

  it("keeps what somebody was writing when it starts", () => {
    const { becomes } = open();
    press("Send Back With Remarks");
    write("Use the helper");
    becomes(round());
    expect(status()).toBe("Not sent: the work was sent back already.");
    expect(screen.getByTestId("send-back-unsent").textContent).toContain("Use the helper");
  });
});
