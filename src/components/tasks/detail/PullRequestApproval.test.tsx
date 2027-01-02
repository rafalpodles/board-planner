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
const approve = () => screen.queryByRole("button", { name: /^Approve #12( into .+)?$/ });
const withdraw = () => screen.queryByRole("button", { name: "Withdraw Approval of pull request #12" });
const click = (button: HTMLElement | null) => act(async () => button!.click());
const waits = (button: HTMLElement | null) => button!.getAttribute("aria-disabled") === "true";
/** Nothing a person reads about an approval names a commit */
const names = () => [text(), ...[...document.querySelectorAll("[title], [aria-label]")].flatMap((each) => [each.getAttribute("title"), each.getAttribute("aria-label")])].join(" ");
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
  it("names the pull request on the button and the branch beside it, and sends the commit that is on the screen", async () => {
    const { onChanged } = draw();
    expect(drawn()).toBe("Not Approved · into main");
    expect(spoken()).toBe("Not approved, going into main");
    expect(approve()!.textContent).toBe("Approve #12");
    expect(approve()!.getAttribute("aria-label")).toBe("Approve #12 into main");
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
    expect([drawn(), spoken()]).toEqual(["Not Approved", "Not approved"]);
    await click(approve());
    expect(api.post).toHaveBeenLastCalledWith(ROUTE, { url: URL, commit: HEAD, baseBranch: null });
  });

  it("says who approved, and offers to withdraw it only", async () => {
    const given = approval();
    const { onChanged } = draw({ approval: given });
    expect(drawn()).toBe("✓ Approved by Maya Lin");
    expect(spoken()).toBe("Approved by Maya Lin, going into main, on that day");
    expect(document.querySelector("p > [aria-hidden]")!.getAttribute("title")).toBe(document.querySelector("p > .sr-only")!.textContent);
    expect(approve()).toBeNull();
    await click(withdraw());
    expect(api.del).toHaveBeenCalledWith(ROUTE, { url: URL, commit: HEAD, at: given.at });
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("shows one that a later commit has put out of date, offers to approve again, and withdraws the one given", async () => {
    const given = approval({ commit: "abc1234ffff", outOfDate: true });
    draw({ approval: given });
    expect(drawn()).toBe("Approval Out of Date: new commits since");
    expect(spoken()).toBe("Approval out of date: Maya Lin approved it on that day, and there are new commits since");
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
    expect(drawn()).toBe("Not Approved · into main");
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it("reads the latest commit of one the board has not read, and approves nothing until it is on the screen", async () => {
    api.post.mockResolvedValue({ approvals: [], commit: HEAD });
    onPage(() => ({ pr: pr() }), { pr: pr({ headSha: null }) });
    expect(spoken()).toBe("Not approved: its latest commit is not known");
    await click(screen.getByRole("button", { name: "Read Latest Commit of pull request #12" }));
    expect(api.post).toHaveBeenCalledExactlyOnceWith(ROUTE, { url: URL, commit: null });
    expect(spoken()).toBe("Not approved, going into main");
    expect(screen.queryByRole("alert")).toBeNull();
    await look();
    await click(approve());
    expect(api.post).toHaveBeenLastCalledWith(ROUTE, { url: URL, commit: HEAD, baseBranch: "main" });
    cleanup();
    draw({ pr: pr({ headSha: null }), mayApprove: false });
    expect(drawn()).toBe("Not Approved · into main");
    expect(screen.queryAllByRole("button")).toEqual([]);
    cleanup();
    draw({ pr: pr({ headSha: null, state: "closed" }), approval: approval({ outOfDate: true }) });
    expect(screen.getAllByRole("button")).toEqual([withdraw()]);
  });

  it.each([
    ["Approve #12", "Approving…", {}],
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
    expect(focused()).toEqual(["P", expect.stringContaining("Approved by Maya Lin, going into main")]);
    cleanup();

    const reading = later();
    onPage(() => ({ pr: pr({ state: "closed" }) }), { pr: pr({ state: "closed" }), approval: approval() }, reading.promise);
    act(() => withdraw()!.focus());
    await click(withdraw());
    await reading.done();
    expect(focused()).toEqual(["P", "No ApprovalNo approval"]);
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
    for (const next of [{ pr: pr({ headSha: "fff0000" }) }, { pr: pr(), approval: approval() }, { pr: pr({ state: "merged" }), needed: true }, { pr: pr({ baseBranch: "release" }) }]) {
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
    expect(approve()).not.toBeNull();
    expect(screen.getByRole("alert").textContent).toBe("It has changed.");
  });

  describe("new commits that came while the page was open", () => {
    const LATER = "abc1234ffff";
    const at = (headSha: string | null, over: Partial<ApiLinkedPR> = {}) => pr({ headSha, ...over });
    const page = (first: Partial<Parameters<typeof PullRequestApproval>[0]>) => {
      const all = { projectId: "p1", taskId: "t1", mayApprove: true, onChanged: () => {}, pr: pr(), ...first };
      const { rerender } = render(<PullRequestApproval {...all} />);
      return (next: Partial<typeof all>) => rerender(<PullRequestApproval {...all} {...next} />);
    };

    it("are said before a press can approve them, and no longer once it has", async () => {
      const show = page({});
      show({ pr: at(LATER) });
      expect(drawn()).toBe("New Commits Since · into main");
      expect(spoken()).toBe("New commits since. Not approved, going into main");
      await look();
      await click(approve());
      expect(api.post).toHaveBeenCalledWith(ROUTE, { url: URL, commit: LATER, baseBranch: "main" });
      show({ pr: at(LATER), approval: approval({ commit: LATER }) });
      expect(drawn()).toBe("✓ Approved by Maya Lin");
      show({ pr: at(LATER) });
      expect(drawn()).toBe("Not Approved · into main");
    });

    it("stay said after a refused press", async () => {
      api.post.mockRejectedValue(refused(500, "No"));
      const show = page({});
      show({ pr: at(LATER) });
      await look();
      await click(approve());
      expect(drawn()).toBe("New Commits Since · into main");
    });

    it("are left to the refusal that says them, and said again of those that come after it", async () => {
      api.post.mockRejectedValue(Object.assign(refused(409, "New commits since. Nothing was approved."), { body: { commit: LATER } }));
      let show = (_next: ApiLinkedPR) => {};
      function Page() {
        const [now, setNow] = useState(pr());
        show = setNow;
        return <PullRequestApproval projectId="p1" taskId="t1" mayApprove pr={now} onChanged={() => setNow(at(LATER))} />;
      }
      render(<Page />);
      await click(approve());
      expect(text().match(/New commits since/g)).toHaveLength(1);
      expect(drawn()).toBe("Not Approved · into main");
      act(() => show(at("fff0000")));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(drawn()).toBe("New Commits Since · into main");
    });

    it("are said once too when the task could not be read again", async () => {
      api.post.mockRejectedValue(Object.assign(refused(409, "New commits since. Nothing was approved."), { body: { commit: LATER } }));
      page({});
      await click(approve());
      expect(text().match(/New commits since/g)).toHaveLength(1);
      expect(drawn()).toBe("Not Approved · into main");
    });

    it("stay said beside a refusal about something else", async () => {
      api.post.mockRejectedValue(Object.assign(refused(409, "It goes into next now. Nothing was approved."), { body: { commit: LATER } }));
      const show = page({});
      show({ pr: at(LATER) });
      await look();
      await click(approve());
      expect(screen.getByRole("alert").textContent).toBe("It goes into next now. Nothing was approved.");
      expect(drawn()).toBe("New Commits Since · into main");
    });

    it("are said of an approval that was out of date already, and not where the line says it by itself", () => {
      const old = approval({ commit: "9990000", outOfDate: true });
      const show = page({ approval: old });
      expect(drawn()).toBe("Approval Out of Date: new commits since");
      show({ pr: at(LATER), approval: old });
      expect(drawn()).toBe("New Commits Since · into main");
      cleanup();
      page({ approval: approval() })({ pr: at(LATER), approval: approval({ outOfDate: true }) });
      expect(drawn()).toBe("Approval Out of Date: new commits since");
    });

    it("are not said of the first commit read, of one taken back, of an approved one, or to somebody who may not approve", () => {
      const read = page({ pr: at(null) });
      read({ pr: at(HEAD) });
      expect(drawn()).toBe("Not Approved · into main");
      read({ pr: at(LATER) });
      expect(drawn()).toBe("New Commits Since · into main");
      cleanup();
      const show = page({});
      show({ pr: at(LATER) });
      show({ pr: at(HEAD) });
      expect(drawn()).toBe("Not Approved · into main");
      show({ pr: at(LATER), approval: approval({ commit: LATER }) });
      expect(drawn()).toBe("✓ Approved by Maya Lin");
      show({ pr: at(LATER), mayApprove: false });
      expect(drawn()).toBe("Not Approved · into main");
    });

    it("are said too when the latest commit was not known in between", () => {
      const show = page({});
      show({ pr: at(null) });
      show({ pr: at(LATER) });
      expect(drawn()).toBe("New Commits Since · into main");
    });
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
    expect(text()).not.toContain("Not approved");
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
    expect(drawn()).toBe("Approval Out of Date: now goes into main");
    expect(spoken()).toBe("Approval out of date: Maya Lin approved it on that day, when it went into dev, and it goes into main now");
    expect(approve()).not.toBeNull();
  });

  it("names the branch of the approval, and none where that was not known", () => {
    draw({ pr: pr({ baseBranch: null }), approval: approval({ baseBranch: "dev" }) });
    expect(spoken()).toBe("Approved by Maya Lin, going into dev, on that day");
    cleanup();
    draw({ approval: approval({ baseBranch: null }) });
    expect(spoken()).toBe("Approved by Maya Lin, on that day");
    cleanup();
    draw({ approval: approval({ baseBranch: null, outOfDate: true }) });
    expect(spoken()).toBe("Approval out of date: Maya Lin approved it on that day, and it goes into main now");
  });

  it("tells a screen reader how it stands after a press that left the focus nowhere", async () => {
    onPage(() => ({ approval: approval() }));
    const live = document.querySelector('[aria-live="polite"]')!;
    expect(live.textContent).toContain("Not approved");
    expect(document.activeElement).toBe(document.body);
    await click(approve());
    expect(document.querySelector('[aria-live="polite"]')).toBe(live);
    expect(live.textContent).toContain("Approved by Maya Lin, going into main, on ");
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
    expect(drawn()).toBe("Approval Not Confirmed");
    expect(spoken()).toBe("Approval not confirmed: Maya Lin approved it on that day, and its latest commit is not known");
  });

  it.each(["closed", "merged"] as const)("says nothing under a %s one, unless it was approved: that stays, and can be withdrawn", (state) => {
    draw({ pr: pr({ state }) });
    expect(document.body.querySelector("[data-testid=pr-approval]")).toBeNull();
    cleanup();
    draw({ pr: pr({ state }), approval: approval() });
    expect(drawn()).toBe("✓ Approved by Maya Lin");
    expect(screen.getAllByRole("button")).toEqual([withdraw()]);
    cleanup();
    draw({ pr: pr({ state }), approval: approval({ commit: "abc1234ffff", outOfDate: true }) });
    expect(drawn()).toBe("Approval Out of Date: new commits since");
    expect(screen.getAllByRole("button")).toEqual([withdraw()]);
  });

  it("offers a merged one while its task needs the approval to be done, and never a closed one", async () => {
    draw({ pr: pr({ state: "merged" }), needed: true });
    expect(drawn()).toBe("Not Approved · into main");
    await click(approve());
    expect(api.post).toHaveBeenCalledWith(ROUTE, { url: URL, commit: HEAD, baseBranch: "main" });
    cleanup();
    draw({ pr: pr({ state: "merged" }), approval: approval({ outOfDate: true }), needed: true });
    expect(approve()).not.toBeNull();
    cleanup();
    draw({ pr: pr({ state: "merged", headSha: null }), needed: true });
    expect(screen.getByRole("button", { name: "Read Latest Commit of pull request #12" })).toBeTruthy();
    cleanup();
    draw({ pr: pr({ state: "closed" }), needed: true });
    expect(text()).toBe("");
  });

  it("says that nothing is approved once the approval of a merged one is withdrawn", async () => {
    onPage(() => ({ pr: pr({ state: "merged" }) }), { pr: pr({ state: "merged" }), approval: approval() });
    await click(withdraw());
    expect([drawn(), spoken()]).toEqual(["No Approval", "No approval"]);
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it("names a merge request as GitLab writes it", () => {
    const onGitlab = pr({ provider: "gitlab" });
    draw({ pr: onGitlab, approval: approval({ outOfDate: true, commit: "abc1234ffff" }) });
    expect(screen.getAllByRole("button").map((each) => [each.textContent, each.getAttribute("aria-label")])).toEqual([
      ["Withdraw Approval", "Withdraw Approval of pull request !12"],
      ["Approve !12", "Approve !12 into main"],
    ]);
  });

  it.each([
    ["none", {}],
    ["one", { approval: approval() }],
    ["one of an earlier commit", { approval: approval({ commit: "abc1234ffff", outOfDate: true }) }],
    ["one for another branch", { approval: approval({ baseBranch: "dev", outOfDate: true }) }],
    ["one nobody can confirm", { pr: pr({ headSha: null }), approval: approval({ outOfDate: true }) }],
  ])("names no commit where there is %s", (_what, over) => {
    draw(over);
    expect(names()).toContain("pprov");
    expect(names()).not.toMatch(/def5678|abc1234/);
  });

  it("offers a draft", () => {
    draw({ pr: pr({ draft: true }) });
    expect(approve()).not.toBeNull();
  });

  it("says that a deleted account was one", () => {
    draw({ pr: pr({ provider: "gitlab" }), approval: approval({ by: null }) });
    expect(drawn()).toContain("by a deleted user");
    expect(spoken()).toContain("by a deleted user");
  });
});
