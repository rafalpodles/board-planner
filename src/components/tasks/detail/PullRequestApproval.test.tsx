// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ApiLinkedPR, ApiPullRequestApproval } from "@/types";
import { SEEN_AFTER_MS, useSeen } from "@/hooks/use-seen";
import { PullRequestApproval as Panel, shownOf } from "./PullRequestApproval";

const { api } = vi.hoisted(() => ({ api: { post: vi.fn(), del: vi.fn() } }));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));

/** As the list draws it, which is what tells how long it has been there */
function PullRequestApproval(props: Omit<Parameters<typeof Panel>[0], "seen" | "onSaved"> & { onSaved?: Parameters<typeof Panel>[0]["onSaved"] }) {
  return <Panel onSaved={() => {}} {...props} seen={useSeen(shownOf(props.pr, props.approval))} />;
}

const HEAD = "def5678aaaa";
const URL = "https://github.com/acme/app/pull/12";
const ROUTE = "/api/projects/p1/tasks/t1/approval";
const pr = (over: Partial<ApiLinkedPR> = {}) => ({ _id: "l", provider: "github", number: 12, title: "A change", url: URL, state: "open", headSha: HEAD, baseBranch: "main", ...over }) as ApiLinkedPR;
const approval = (over: Partial<ApiPullRequestApproval> = {}): ApiPullRequestApproval => ({
  url: URL, commit: HEAD, baseBranch: "main", outOfDate: false, by: { _id: "u", username: "maya", fullName: "Maya Lin" }, at: "2027-01-02T12:15:00.000Z", ...over,
});
const draw = (over: Partial<Parameters<typeof PullRequestApproval>[0]> = {}) => {
  const onChanged = vi.fn();
  const view = render(<PullRequestApproval projectId="p1" taskId="t1" pr={pr()} mayApprove onChanged={onChanged} {...over} />);
  return { ...view, onChanged };
};
const text = () => document.body.textContent ?? "";
/** What is drawn, and what a screen reader is given in its place */
const drawn = () => document.querySelector("p > [aria-hidden]")?.textContent;
const spoken = () => document.querySelector("p > .sr-only")?.textContent?.replace(/on (2 Jan|Jan 2),? 2027, \d+:\d\d(\s[AP]M)?/, "on that day");
const approve = () => screen.queryByRole("button", { name: /^Approve def5678 of pull request #12( into .+)?$/ });
const withdraw = () => screen.queryByRole("button", { name: "Withdraw Approval of pull request #12" });
const click = (button: HTMLElement | null) => act(async () => button!.click());
const waits = (button: HTMLElement | null) => button!.getAttribute("aria-disabled") === "true";
const look = () => act(async () => void (await vi.advanceTimersByTimeAsync(SEEN_AFTER_MS)));

const refused = (status: number, message: string) => Object.assign(new Error(message), { status });
const later = () => {
  let done = () => {};
  const promise = new Promise<void>((resolve) => (done = resolve));
  return { promise, done: () => act(async () => done()) };
};
/** The task as the page reads it again: what it shows changes only when that read lands */
function onPage(reload: () => Partial<Parameters<typeof PullRequestApproval>[0]>, first: Partial<Parameters<typeof PullRequestApproval>[0]> = {}, reading?: Promise<void>) {
  function Page() {
    const [shown, setShown] = useState(first);
    return <PullRequestApproval projectId="p1" taskId="t1" pr={pr()} mayApprove {...shown} onChanged={async () => { await reading; setShown(reload()); }} />;
  }
  return render(<Page />);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.clearAllMocks();
  api.post.mockResolvedValue({ approvals: [approval()] });
  api.del.mockResolvedValue({ approvals: [] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("PullRequestApproval", () => {
  it("names the commit on the button and the branch beside it, and sends both", async () => {
    const { onChanged } = draw();
    expect(drawn()).toBe("Not approved · into main");
    expect(spoken()).toBe("Not approved: its latest commit is def5678, going into main");
    expect(approve()!.textContent).toBe("Approve\u00a0def5678");
    expect(approve()!.getAttribute("aria-label")).toBe("Approve def5678 of pull request #12 into main");
    await click(approve());
    expect(api.post).toHaveBeenCalledWith(ROUTE, { url: URL, commit: HEAD, baseBranch: "main" });
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("sends the branch it was shown going into, or none when that was not known", async () => {
    draw({ pr: pr({ baseBranch: "release/2.0" }) });
    await click(approve());
    expect(api.post).toHaveBeenCalledWith(ROUTE, { url: URL, commit: HEAD, baseBranch: "release/2.0" });
    cleanup();
    draw({ pr: pr({ baseBranch: undefined }) });
    expect([drawn(), spoken()]).toEqual(["Not approved", "Not approved: its latest commit is def5678"]);
    await click(approve());
    expect(api.post).toHaveBeenLastCalledWith(ROUTE, { url: URL, commit: HEAD, baseBranch: null });
  });

  it("says who approved and at which commit, and offers to withdraw it only", async () => {
    const given = approval();
    const { onChanged } = draw({ approval: given });
    expect(drawn()).toBe("✓ Approved by Maya Lin at def5678");
    expect(spoken()).toBe("Approved by Maya Lin at def5678, going into main, on that day");
    expect(document.querySelector("p > [aria-hidden]")!.getAttribute("title")).toBe(document.querySelector("p > .sr-only")!.textContent);
    expect(approve()).toBeNull();
    await click(withdraw());
    expect(api.del).toHaveBeenCalledWith(ROUTE, { url: URL, commit: HEAD, at: given.at });
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("shows one that a later commit has put out of date, both commits named to a screen reader, offers the later one, and withdraws the one given", async () => {
    const given = approval({ commit: "abc1234ffff", outOfDate: true });
    draw({ approval: given });
    expect(drawn()).toBe("Approval out of date: new commits since");
    expect(spoken()).toBe("Approval out of date: Maya Lin approved abc1234 on that day, and its latest commit is def5678, going into main");
    expect(approve()).not.toBeNull();
    await click(withdraw());
    expect(api.del).toHaveBeenCalledWith(ROUTE, { url: URL, commit: "abc1234ffff", at: given.at });
  });

  it("shows a refusal because the commit has moved, and reads the task again", async () => {
    api.post.mockRejectedValue(Object.assign(new Error("New commits since."), { status: 409, body: { commit: "fff" } }));
    const { onChanged } = draw();
    await click(approve());
    expect(screen.getByRole("alert").textContent).toBe("New commits since.");
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("offers nothing to somebody who may not move the task, and still says how it stands", () => {
    draw({ mayApprove: false, approval: approval() });
    expect(text()).toContain("Approved by Maya Lin");
    expect(screen.queryAllByRole("button")).toEqual([]);
    cleanup();
    draw({ mayApprove: false });
    expect(drawn()).toBe("Not approved · into main");
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it("reads the latest commit of one the board has not read, and approves nothing until it is on the screen", async () => {
    api.post.mockResolvedValue({ approvals: [], commit: HEAD });
    onPage(() => ({ pr: pr() }), { pr: pr({ headSha: null }) });
    expect(spoken()).toBe("Not approved: its latest commit is not known");
    await click(screen.getByRole("button", { name: "Read Latest Commit of pull request #12" }));
    expect(api.post).toHaveBeenCalledExactlyOnceWith(ROUTE, { url: URL, commit: null });
    expect(spoken()).toBe("Not approved: its latest commit is def5678, going into main");
    expect(screen.queryByRole("alert")).toBeNull();
    await look();
    await click(approve());
    expect(api.post).toHaveBeenLastCalledWith(ROUTE, { url: URL, commit: HEAD, baseBranch: "main" });
    cleanup();
    draw({ pr: pr({ headSha: null }), mayApprove: false });
    expect(drawn()).toBe("Not approved · into main");
    expect(screen.queryAllByRole("button")).toEqual([]);
    cleanup();
    draw({ pr: pr({ headSha: null, state: "closed" }), approval: approval({ outOfDate: true }) });
    expect(screen.getAllByRole("button")).toEqual([withdraw()]);
  });

  it.each([
    ["Approve\u00a0def5678", "Approving…", {}],
    ["Read Latest Commit", "Reading…", { pr: pr({ headSha: null }) }],
    ["Withdraw Approval", "Withdrawing…", { approval: approval() }],
  ])("says what %s is doing until the task has been read again, and a second press sends nothing", async (what, working, shown) => {
    const [answer, reading] = [later(), later()];
    api.post.mockReturnValue(answer.promise.then(() => ({ approvals: [approval()], commit: HEAD })));
    api.del.mockReturnValue(answer.promise.then(() => ({ approvals: [] })));
    draw({ ...shown, onChanged: () => reading.promise });
    const button = screen.getAllByRole<HTMLButtonElement>("button").find(({ textContent }) => textContent === what)!;
    act(() => button.focus());
    await click(button);
    expect(button.textContent).toBe(working);
    expect(button.getAttribute("aria-label")).toContain(working);
    await answer.done();
    expect([waits(button), button.getAttribute("aria-busy"), document.activeElement === button]).toEqual([true, "true", true]);
    await click(button);
    await reading.done();
    expect([button.textContent, waits(button), document.activeElement === button]).toEqual([what, false, true]);
    expect(api.post.mock.calls.length + api.del.mock.calls.length).toBe(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("gives the focus to how it stands now when the button that was pressed has gone, and takes it from nothing else", async () => {
    const focused = () => [document.activeElement?.tagName, document.activeElement?.textContent];
    onPage(() => ({ approval: approval() }));
    expect(document.activeElement).toBe(document.body);
    act(() => approve()!.focus());
    await click(approve());
    expect(focused()).toEqual(["P", expect.stringContaining("Approved by Maya Lin at def5678, going into main")]);
    cleanup();

    const reading = later();
    onPage(() => ({ pr: pr({ state: "closed" }) }), { pr: pr({ state: "closed" }), approval: approval() }, reading.promise);
    act(() => withdraw()!.focus());
    await click(withdraw());
    await reading.done();
    expect(focused()).toEqual(["P", expect.stringContaining("Not approved: its latest commit is def5678")]);
    cleanup();

    const again = later();
    onPage(() => ({ approval: approval() }), {}, again.promise);
    const elsewhere = document.body.appendChild(document.createElement("input"));
    act(() => approve()!.focus());
    await click(approve());
    act(() => elsewhere.focus());
    await again.done();
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });

  it("sends nothing for a press that a redraw has got under, and the commit on the screen once it has been there", async () => {
    const props = { projectId: "p1", taskId: "t1", mayApprove: true, onChanged: () => {} };
    const { rerender } = render(<PullRequestApproval {...props} pr={pr({ headSha: "abc1234ffff" })} />);
    rerender(<PullRequestApproval {...props} pr={pr()} />);
    expect(waits(approve())).toBe(true);
    await click(approve());
    expect(api.post).not.toHaveBeenCalled();
    await look();
    expect(waits(approve())).toBe(false);
    await click(approve());
    expect(api.post).toHaveBeenCalledExactlyOnceWith(ROUTE, { url: URL, commit: HEAD, baseBranch: "main" });
    rerender(<PullRequestApproval {...props} pr={pr()} approval={approval()} />);
    await click(withdraw());
    expect(api.del).not.toHaveBeenCalled();
  });

  it("says that somebody withdrew it first, and reads the task again", async () => {
    api.del.mockRejectedValue(refused(404, "There is no approval to withdraw."));
    onPage(() => ({}), { approval: approval() });
    await click(withdraw());
    expect(screen.getByRole("alert").textContent).toBe("There is no approval to withdraw.");
    expect(withdraw()).toBeNull();
  });

  it("does not read the task again after a refusal that changed nothing", async () => {
    api.post.mockRejectedValue(refused(403, "No"));
    const { onChanged } = draw();
    await click(approve());
    expect(screen.getByRole("alert").textContent).toBe("No");
    expect(onChanged).not.toHaveBeenCalled();
    expect(waits(approve())).toBe(false);
  });

  it("keeps a refusal through the reading it asked for, and drops it once the commit or the approval changes after that", async () => {
    const props = { projectId: "p1", taskId: "t1", mayApprove: true, onChanged: () => {} };
    for (const next of [{ pr: pr({ headSha: "fff0000" }) }, { pr: pr(), approval: approval() }, { pr: pr({ state: "merged" }) }, { pr: pr({ baseBranch: "release" }) }]) {
      api.post.mockRejectedValue(refused(409, "It has changed."));
      const { rerender } = render(<PullRequestApproval {...props} pr={pr()} />);
      await click(approve());
      rerender(<PullRequestApproval {...props} pr={pr({ title: "Another title" })} />);
      expect(screen.getByRole("alert").textContent).toBe("It has changed.");
      rerender(<PullRequestApproval {...props} {...next} />);
      expect(screen.queryByRole("alert")).toBeNull();
      cleanup();
    }
    const reading = later();
    onPage(() => ({ pr: pr({ headSha: "abc1234ffff" }) }), {}, reading.promise);
    await click(approve());
    expect(screen.getByRole("alert").textContent).toBe("It has changed.");
    await reading.done();
    expect(text()).toContain("its latest commit is abc1234");
    expect(screen.getByRole("alert").textContent).toBe("It has changed.");
  });

  it("drops a refusal when the next press succeeds", async () => {
    api.post.mockRejectedValueOnce(refused(500, "It could not be saved."));
    draw();
    await click(approve());
    expect(screen.queryByRole("alert")).not.toBeNull();
    await click(approve());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the refusal on the screen when the pull request was closed meanwhile", async () => {
    api.post.mockRejectedValue(refused(409, "It was closed without merging. Nothing was approved."));
    onPage(() => ({ pr: pr({ state: "closed" }) }));
    await click(approve());
    expect(screen.getByRole("alert").textContent).toBe("It was closed without merging. Nothing was approved.");
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it("sends nothing until half a second has passed since what it acts on has changed: the pull request, the commit, the branch, the state or the approval", async () => {
    const props = { projectId: "p1", taskId: "t1", mayApprove: true, onChanged: () => {} };
    const given = approval({ commit: "abc1234ffff", outOfDate: true });
    for (const next of [
      { pr: pr({ headSha: "fff0000" }) },
      { pr: pr({ baseBranch: "release" }) },
      { pr: pr({ url: "https://github.com/acme/app/pull/13" }) },
      { pr: pr({ state: "merged" }) },
      { approval: { ...given, commit: "bbb0000" } },
      { approval: { ...given, at: new Date(0).toISOString() } },
      { approval: { ...given, outOfDate: false } },
    ]) {
      const { rerender } = render(<PullRequestApproval {...props} pr={pr()} approval={given} />);
      rerender(<PullRequestApproval {...props} pr={pr()} approval={given} {...next} />);
      await act(async () => void (await vi.advanceTimersByTimeAsync(499)));
      await click(withdraw());
      expect(api.del, JSON.stringify(next)).not.toHaveBeenCalled();
      await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
      await click(withdraw());
      expect(api.del).toHaveBeenCalledOnce();
      api.del.mockClear();
      cleanup();
    }
  });

  it("drops that refusal once it is open again", async () => {
    api.post.mockRejectedValue(refused(409, "It was closed without merging. Nothing was approved."));
    const props = { projectId: "p1", taskId: "t1", mayApprove: true, onChanged: () => {} };
    const { rerender } = render(<PullRequestApproval {...props} pr={pr()} />);
    await click(approve());
    rerender(<PullRequestApproval {...props} pr={pr({ state: "closed" })} />);
    rerender(<PullRequestApproval {...props} pr={pr()} />);
    expect(approve()).not.toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says that it goes into another branch than the one approved", () => {
    draw({ approval: approval({ baseBranch: "dev", outOfDate: true }) });
    expect(drawn()).toBe("Approval out of date: now goes into main");
    expect(spoken()).toBe("Approval out of date: Maya Lin approved def5678 on that day, when it went into dev, and it goes into main now");
    expect(approve()).not.toBeNull();
  });

  it("names the branch of the approval, and none where that was not known", () => {
    draw({ pr: pr({ baseBranch: null }), approval: approval({ baseBranch: "dev" }) });
    expect(spoken()).toBe("Approved by Maya Lin at def5678, going into dev, on that day");
    cleanup();
    draw({ approval: approval({ baseBranch: null }) });
    expect(spoken()).toBe("Approved by Maya Lin at def5678, on that day");
    cleanup();
    draw({ approval: approval({ baseBranch: null, outOfDate: true }) });
    expect(spoken()).toBe("Approval out of date: Maya Lin approved def5678 on that day, and it goes into main now");
  });

  it("tells a screen reader how it stands after a press that left the focus nowhere", async () => {
    onPage(() => ({ approval: approval() }));
    const live = document.querySelector('[aria-live="polite"]')!;
    expect(live.textContent).toContain("Not approved");
    expect(document.activeElement).toBe(document.body);
    await click(approve());
    expect(document.querySelector('[aria-live="polite"]')).toBe(live);
    expect(live.textContent).toContain("Approved by Maya Lin at def5678, going into main, on ");
  });

  it("keeps its words as time passes, which a screen reader would read out each time", () => {
    const given = approval();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(given.at) + 1000);
    const props = { projectId: "p1", taskId: "t1", mayApprove: true, onChanged: () => {}, pr: pr(), approval: given };
    const { rerender } = render(<PullRequestApproval {...props} />);
    const before = text();
    clock.mockReturnValue(Date.parse(given.at) + 3_600_000);
    rerender(<PullRequestApproval {...props} />);
    expect(text()).toBe(before);
    clock.mockRestore();
  });

  it("hands on the approvals the answer gave before the task is read again, and none after a refusal", async () => {
    const steps: unknown[] = [];
    const say = { onSaved: (now: unknown) => void steps.push(now), onChanged: () => void steps.push("read") };
    const given = approval();
    api.post.mockResolvedValue({ approvals: [given] });
    draw(say);
    await click(approve());
    expect(steps.splice(0)).toEqual([[given], "read"]);
    cleanup();
    draw({ ...say, approval: given });
    await click(withdraw());
    expect(steps.splice(0)).toEqual([[], "read"]);
    cleanup();
    api.post.mockRejectedValue(refused(409, "It has changed."));
    draw(say);
    await click(approve());
    expect(steps).toEqual(["read"]);
  });

  it("claims no later commit when the latest one is not known", () => {
    draw({ pr: pr({ headSha: null }), approval: approval({ outOfDate: true }) });
    expect(drawn()).toBe("Approval not confirmed");
    expect(spoken()).toBe("Approval not confirmed: Maya Lin approved def5678 on that day, and its latest commit is not known");
  });

  it("says nothing under a closed one, unless it was approved: that can be withdrawn", () => {
    draw({ pr: pr({ state: "closed" }) });
    expect(text()).toBe("");
    cleanup();
    draw({ pr: pr({ state: "closed" }), approval: approval({ commit: "abc1234ffff", outOfDate: true }) });
    expect(approve()).toBeNull();
    expect(withdraw()).not.toBeNull();
  });

  it("offers a merged one and a draft", () => {
    draw({ pr: pr({ state: "merged" }) });
    expect(approve()).not.toBeNull();
    cleanup();
    draw({ pr: pr({ draft: true }) });
    expect(approve()).not.toBeNull();
  });

  it("says that a deleted account was one", () => {
    draw({ pr: pr({ provider: "gitlab" }), approval: approval({ by: null }) });
    expect(drawn()).toContain("by a deleted user");
    expect(spoken()).toContain("by a deleted user");
  });
});
