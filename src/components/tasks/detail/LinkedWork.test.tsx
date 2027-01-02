// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, act, waitFor } from "@testing-library/react";
import { LinkedWork } from "./LinkedWork";
import type { ApiTask } from "@/types";

/**
 * BP-443. The manual refresh, and the one thing about it worth pinning: what it calls is the
 * project's sync, because there is no per-pull-request endpoint and one request to GitHub answers
 * for every open branch anyway.
 */

const { api, toast } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn() },
  toast: vi.fn(),
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/components/tasks/TaskLinks", () => ({ TaskLinks: () => <div /> }));

const task = (over: Partial<ApiTask> = {}) =>
  ({
    _id: "t1",
    taskNumber: 5,
    title: "A task",
    linkedPRs: [
      {
        _id: "l1",
        provider: "github",
        number: 12,
        title: "Keep the header visible",
        state: "open",
        url: "https://github.com/o/r/pull/12",
        mergedAt: null,
        updatedAt: "2026-09-01T00:00:00Z",
        ci: "failure",
        ciLabel: "e2e",
      },
    ],
    ...over,
  }) as unknown as ApiTask;

function renderSection(over: Partial<React.ComponentProps<typeof LinkedWork>> = {}) {
  const onChanged = vi.fn();
  render(
    <LinkedWork
      projectId="p1"
      projectKey="BP"
      task={task()}
      columns={[]}
      categories={[]}
      onChanged={onChanged}
      onApprovals={() => {}}
      onAddChild={() => {}}
      {...over}
    />
  );
  return { onChanged };
}

const clickRefresh = async () =>
  act(async () => {
    screen.getByRole("button", { name: /Refresh PR Status/ }).click();
  });

beforeEach(() => {
  vi.clearAllMocks();
  api.post.mockResolvedValue({ synced: true });
});

afterEach(cleanup);

describe("the linked pull request", () => {
  it("shows what CI said, next to the link to the pull request", () => {
    renderSection();

    expect(screen.getByRole("link").getAttribute("href")).toBe("https://github.com/o/r/pull/12");
    expect(screen.getByTestId("pr-state").getAttribute("data-look")).toBe("failure");
    // In words on the row, not only in a tooltip — and said once, not twice
    expect(screen.getByText("e2e failed")).toBeTruthy();
  });

  // There is nothing to refresh the status of until something is linked
  it("offers no refresh when nothing is linked", () => {
    renderSection({ task: task({ linkedPRs: [] }) });

    expect(screen.queryByRole("button", { name: /Refresh/ })).toBeNull();
  });

  /**
   * GitLab has its own sync, in project settings. The button used to appear here and POST to the
   * GitHub endpoint, which answered "…is not a GitHub repository" every time — a correct sentence
   * under a wrong label.
   */
  it("offers no refresh when every link is GitLab's", () => {
    const merge = { ...(task().linkedPRs ?? [])[0], provider: "gitlab" };
    renderSection({ task: task({ linkedPRs: [merge] } as never) });

    expect(screen.getByTestId("pr-state")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Refresh/ })).toBeNull();
  });
});

describe("refreshing", () => {
  /**
   * One GitHub request answers for every open branch, so the links that come back are the
   * project's — but `taskNumber` is what keeps the merged-to-ready_to_test move to this task.
   * Without it a button called "Refresh PR status" moved other people's tasks between columns,
   * under the clicking user's name.
   */
  it("asks the project's sync, but names the task it is allowed to move", async () => {
    const { onChanged } = renderSection();

    await clickRefresh();

    expect(api.post).toHaveBeenCalledWith("/api/projects/p1/github/sync", { taskNumber: 5 }, { relayed: true });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  /**
   * A refresh that found nothing is otherwise indistinguishable from a button that did nothing —
   * and "it worked" is not the same answer as "nothing has changed". `tasksWritten` is the sync's
   * own count of what it rewrote, so zero means nothing moved anywhere, not merely nothing here.
   */
  it("says which of the three things happened", async () => {
    api.post.mockResolvedValue({ tasksWritten: 1, autoTransitioned: 0 });
    renderSection();
    await clickRefresh();
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Pull requests refreshed", "success"));

    api.post.mockResolvedValue({ tasksWritten: 0, autoTransitioned: 0 });
    await clickRefresh();
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        "Pull requests refreshed; nothing has changed since the last check",
        "success"
      )
    );

    api.post.mockResolvedValue({ tasksWritten: 1, autoTransitioned: 1 });
    await clickRefresh();
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        "Pull requests refreshed; this task moved to Ready to Test",
        "success"
      )
    );
  });

  /**
   * An unconfigured token and an unreachable GitHub send somebody to different places, and the
   * route already says which — so the message it gave is the one shown, not a sentence of ours.
   */
  it("shows the reason the sync gave rather than a generic one", async () => {
    api.post.mockRejectedValue(new Error("A repository URL and a GitHub token must be configured"));
    const { onChanged } = renderSection();

    await clickRefresh();

    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        "A repository URL and a GitHub token must be configured",
        "error"
      )
    );
    expect(onChanged).not.toHaveBeenCalled();
  });

  // A sync is a network round trip over somebody else's API; the button has to say it is busy and
  // refuse a second click while it is
  it("says it is working, and comes back afterwards", async () => {
    let finish: (v: unknown) => void = () => {};
    api.post.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    renderSection();

    await clickRefresh();
    const button = screen.getByRole("button", { name: /Refreshing/ });
    expect((button as HTMLButtonElement).disabled).toBe(true);

    await act(async () => finish({}));
    await waitFor(() => expect(screen.getByRole("button", { name: /Refresh PR Status/ })).toBeTruthy());
  });

  it("keeps the pull requests in one order, whatever order they come in, and holds every button for a moment when the list changes", async () => {
    const [first] = task().linkedPRs!;
    const at = (repository: string, number: number) => ({ ...first, _id: `${repository}${number}`, number, url: `https://github.com/${repository}/pull/${number}`, headSha: `${number}`.padEnd(40, "a") });
    const [nine, ten, other] = [at("o/r", 9), at("o/r", 10), at("o/a", 11)];
    const shown = (...linkedPRs: object[]) => (
      <LinkedWork projectId="p1" projectKey="BP" task={task({ linkedPRs: linkedPRs as never })} columns={[]} categories={[]} onChanged={() => {}} onApprovals={() => {}} onAddChild={() => {}} mayApprove />
    );
    const links = () => screen.getAllByRole("link").map((link) => link.getAttribute("href")!.slice("https://github.com/".length));
    const buttons = () => screen.getAllByRole("button", { name: /^Approve/ }).map((button) => button.getAttribute("aria-disabled"));
    const { rerender } = render(shown(ten, nine));
    expect(links()).toEqual(["o/r/pull/9", "o/r/pull/10"]);
    rerender(shown(nine, ten));
    expect(links()).toEqual(["o/r/pull/9", "o/r/pull/10"]);
    expect(buttons()).toEqual(["false", "false"]);

    rerender(shown(nine, other, ten));
    expect(links()).toEqual(["o/a/pull/11", "o/r/pull/9", "o/r/pull/10"]);
    expect(buttons()).toEqual(["true", "true", "true"]);
    await act(async () => screen.getAllByRole("button", { name: /^Approve/ })[0].click());
    expect(api.post).not.toHaveBeenCalled();
    await waitFor(() => expect(buttons()).toEqual(["false", "false", "false"]));
  });

  it("holds the buttons for a moment when a new report moves them, and not when the same proof is read again", async () => {
    const link = { ...task().linkedPRs![0], headSha: "a".repeat(40) };
    const reported = (...checks: string[]) => ({
      pullRequests: [{
        url: link.url, state: "open", commit: link.headSha, verdict: "proven", against: [], ci: "success",
        reports: checks.map((name) => ({ commit: link.headSha, standing: "current", checks: [{ name, result: "passed" }], fromWorker: true, machine: "laptop", owner: "ann", at: "2027-01-01T12:00:00.000Z" })),
      }],
      lastRunWithoutPullRequest: null,
    });
    const shown = (...checks: string[]) => (
      <LinkedWork projectId="p1" projectKey="BP" task={task({ linkedPRs: [link], proof: reported(...checks) } as never)} columns={[]} categories={[]} onChanged={() => {}} onApprovals={() => {}} onAddChild={() => {}} mayApprove />
    );
    const approve = () => screen.getByRole("button", { name: /^Approve/ });
    const { rerender } = render(shown("build"));
    rerender(shown("build"));
    expect(approve().getAttribute("aria-disabled")).toBe("false");
    rerender(shown("build", "review"));
    expect(approve().getAttribute("aria-disabled")).toBe("true");
    await act(async () => approve().click());
    expect(api.post).not.toHaveBeenCalled();
    await waitFor(() => expect(approve().getAttribute("aria-disabled")).toBe("false"));
  });
});

describe("what is proven about a pull request (BP-1291)", () => {
  const proof = (over: { url: string } & Record<string, unknown>) => ({ state: "open", commit: "a1b2c3d4", verdict: "proven", against: [], ci: "success", reports: [], ...over });
  const unread = proof({ url: "https://github.com/o/r/pull/40", state: null, commit: null, verdict: "notProven", ci: null });

  it("sits under the pull request it is about", () => {
    const links = [12, 13].map((number) => ({ ...task().linkedPRs[0], number, url: `https://github.com/o/r/pull/${number}` }));
    const about13 = proof({ url: links[1].url });
    renderSection({ task: task({ linkedPRs: links, proof: { pullRequests: [about13], lastRunWithoutPullRequest: null } } as never) });

    const shown = screen.getByTestId("pr-proof");
    expect(shown.parentElement!.querySelector("a")!.getAttribute("href")).toBe(links[1].url);
  });

  it("keeps its link to CI out of the row, which is a link itself", () => {
    const [link] = task().linkedPRs;
    const failed = proof({ url: link.url, verdict: "notProven", ci: "failure", failedCheck: "e2e", ciUrl: "https://ci.test/7" });
    renderSection({ task: task({ proof: { pullRequests: [failed], lastRunWithoutPullRequest: null } } as never) });

    expect(screen.getByRole("link", { name: /^e2e/ }).parentElement!.closest("a")).toBeNull();
    expect(document.querySelectorAll("a a")).toHaveLength(0);
  });

  it("shows one a run reported and the board has not read, to a reader too", () => {
    renderSection({ readOnly: true, task: task({ linkedPRs: [], proof: { pullRequests: [unread], lastRunWithoutPullRequest: null } } as never) });

    expect(screen.getByRole("link", { name: "o/r/pull/40" }).getAttribute("href")).toBe(unread.url);
    expect(screen.getByTestId("pr-proof").textContent).toContain("the board has not read it yet");
  });

  const withProof = (over: object, linkedPRs = task().linkedPRs) =>
    renderSection({ task: task({ linkedPRs, proof: { pullRequests: [proof({ url: task().linkedPRs[0].url })], lastRunWithoutPullRequest: null, ...over } } as never) });

  it("reads GitLab's from the link it stands under", () => {
    const [link] = task().linkedPRs;
    const proofs = { pullRequests: [proof({ url: link.url, verdict: "notProven", ci: null })] };
    withProof(proofs, [{ ...link, provider: "gitlab" }]);
    expect(screen.getByTestId("pr-proof").textContent).toContain("GitLab CI is not read");
  });

  it("says nobody reported only where somebody would have", () => {
    withProof({ expectsReports: false });
    expect(screen.queryByText("Agent Checks")).toBeNull();
    cleanup();
    withProof({ expectsReports: true });
    expect(screen.getByText("Agent Checks")).toBeTruthy();
  });

  it("says since when the board cannot read GitHub, and only of what may have moved", () => {
    const stopped = /GitHub not read since 1 Jan( 2027)?\. Newer commits may be missing\./;
    const githubRejectedAt = "2027-01-01T12:00:00.000Z";
    const [link] = task().linkedPRs;
    withProof({});
    expect(screen.queryByText(stopped)).toBeNull();
    for (const [over, said] of [
      [{ state: "open" }, true],
      [{ state: "merged" }, false],
      [{ state: "open", provider: "gitlab" }, false],
    ] as const) {
      cleanup();
      withProof({ githubRejectedAt }, [{ ...link, ...over } as never]);
      expect(screen.queryByText(stopped) !== null, JSON.stringify(over)).toBe(said);
    }
    cleanup();
    withProof({ githubRejectedAt, pullRequests: [unread] }, []);
    expect(screen.getByText(stopped)).toBeTruthy();
  });

  it("counts those left out", () => {
    withProof({ omitted: 3 });
    expect(screen.getByText("3 more pull requests")).toBeTruthy();
  });

  it("adds nothing to a task with no proof", () => {
    renderSection({ task: task({ linkedPRs: [] }) });
    expect(screen.queryByTestId("pr-proof")).toBeNull();
  });
});
