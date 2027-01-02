// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PullRequestProof } from "./PullRequestProof";
import type { ApiCheckReport, ApiPullRequestProof } from "@/types";

afterEach(cleanup);

const HEAD = "a1b2c3d".padEnd(40, "0");
const OLDER = "0f0f0f0".padEnd(40, "1");

const report = (over: Partial<ApiCheckReport> = {}): ApiCheckReport => ({
  commit: HEAD,
  standing: "current",
  checks: [{ name: "build", result: "passed" }],
  fromWorker: true,
  machine: "build-mini",
  owner: "ann",
  at: new Date(Date.now() - 5 * 60_000).toISOString(),
  ...over,
});
const older = (over: Partial<ApiCheckReport> = {}) => report({ commit: OLDER, standing: "outOfDate", ...over });
const refusal = { name: "review", result: "refused" as const };

const show = (over: Partial<ApiPullRequestProof> = {}, provider?: "gitlab", expectsReports = true) =>
  render(
    <PullRequestProof
      proof={{
        url: "https://github.com/o/r/pull/1",
        state: "open",
        commit: HEAD,
        verdict: "proven",
        against: [],
        baseBranch: "main",
        headRepository: "o/r",
        ci: "success",
        ciUrl: null,
        reports: [],
        ...over,
      }}
      provider={provider}
      expectsReports={expectsReports}
    />
  );
const firstLine = () => screen.getByTestId("pr-proof").querySelector("p")!.textContent;
const reports = () => screen.queryAllByTestId("check-report");

describe("the first line", () => {
  it.each([
    [{}, "✓ Proven: CI passed on a1b2c3d"],
    [{ verdict: "waiting", ci: "running" }, "● Not Proven Yet: CI is running on a1b2c3d"],
    [{ verdict: "waiting", ci: "running", waitingFor: "CI passed" }, '● Not Proven Yet: waiting for "CI passed" on a1b2c3d'],
    [{ verdict: "notProven", ci: "running", waitingFor: "gate", against: ["fork"] }, 'Not Proven: waiting for "gate" on a1b2c3d, and it is from a fork'],
    [{ verdict: "notProven", ci: "failure" }, "✕ Not Proven: CI failed on a1b2c3d"],
    [{ verdict: "notProven", ci: "failure", failedCheck: "e2e" }, "✕ Not Proven: CI failed in e2e on a1b2c3d"],
    [{ verdict: "notProven", ci: "none" }, "Not Proven: no CI result for a1b2c3d"],
    [{ verdict: "notProven", ci: "unknown" }, "Not Proven: CI not read for a1b2c3d"],
    [{ verdict: "notProven", ci: null, commit: null }, "Not Proven: latest commit unknown"],
    [{ verdict: "notProven", ci: null, commit: null, state: null }, "Not Proven: the board has not read it yet"],
  ] as [Partial<ApiPullRequestProof>, string][])("says %o as %s", (over, line) => {
    show(over);
    expect(firstLine()).toBe(line);
  });

  it.each([
    [["checkRefused"], "✕ Not Proven: CI passed on a1b2c3d, but a check refused it"],
    [["runRefused"], "✕ Not Proven: CI passed on a1b2c3d, but the agent's run was refused"],
    [["newerCommit"], "Not Proven: CI passed on a1b2c3d, but a run has a newer commit"],
    [["laterRunRefused"], "Not Proven: CI passed on a1b2c3d, but a later run was refused"],
    [["fork"], "Not Proven: CI passed on a1b2c3d, but it is from a fork"],
    [["headRepositoryGone"], "Not Proven: CI passed on a1b2c3d, but its fork is gone"],
    [["tooManyRuns"], "Not Proven: CI passed on a1b2c3d, but there are too many runs to check"],
    [["nothingRan"], "Not Proven: nothing ran in CI on a1b2c3d"],
    [["ciIncomplete"], "Not Proven: no full pass from CI on a1b2c3d"],
    [["passNotRecorded"], "Not Proven: CI passed on a1b2c3d, details not recorded"],
    [["checkRefused", "passNotRecorded"], "✕ Not Proven: CI passed on a1b2c3d, details not recorded, and a check refused it"],
    [["checkRefused", "ciIncomplete"], "✕ Not Proven: no full pass from CI on a1b2c3d, and a check refused it"],
    [["newerCommit", "fork"], "Not Proven: CI passed on a1b2c3d, but a run has a newer commit"],
    [["fork", "nothingRan"], "Not Proven: nothing ran in CI on a1b2c3d, and it is from a fork"],
  ] as [ApiPullRequestProof["against"], string][])("gives %o as the reason", (against, line) => {
    show({ verdict: "notProven", against });
    expect(firstLine()).toBe(line);
  });

  it("adds the reason to a CI that did not pass either", () => {
    show({ verdict: "notProven", ci: "running", against: ["checkRefused"] });
    expect(firstLine()).toBe("✕ Not Proven: CI is running on a1b2c3d, and a check refused it");
  });

  it.each([
    [{}, "text-success"],
    [{ verdict: "waiting", ci: "running" }, "text-warning"],
    [{ verdict: "notProven", ci: "failure" }, "text-danger"],
    [{ verdict: "notProven", against: ["runRefused"] }, "text-danger"],
  ] as [Partial<ApiPullRequestProof>, string][])("colours the sign of %o with %s", (over, tone) => {
    show(over);
    expect(screen.getByTestId("pr-proof").querySelector("p [aria-hidden]")!.className).toBe(tone);
  });

  it("blames no one for what GitLab does not tell the board", () => {
    show({ verdict: "notProven", ci: null, commit: null }, "gitlab");
    expect(firstLine()).toBe("Not Proven: GitLab CI is not read");
  });
});

describe("the link to CI", () => {
  const URL = "https://ci.test/7";
  const links = () => screen.queryAllByRole("link");

  it.each([
    [{ verdict: "notProven", ci: "failure", failedCheck: "e2e" }, "e2e"],
    [{ verdict: "notProven", ci: "failure" }, "CI failed"],
    [{ verdict: "proven", ci: "success" }, "CI passed"],
    [{ verdict: "waiting", ci: "running" }, "CI is running"],
    [{ verdict: "notProven", against: ["nothingRan"] }, "nothing ran in CI"],
    [{ verdict: "notProven", against: ["ciIncomplete"] }, "no full pass from CI"],
    [{ verdict: "notProven", against: ["passNotRecorded"] }, "CI passed"],
    [{ verdict: "notProven", against: ["runRefused"] }, "CI passed"],
  ] as [Partial<ApiPullRequestProof>, string][])("for %o is on %s, and says it opens a new tab", (over, words) => {
    show({ ...over, ciUrl: URL });
    expect(links()).toHaveLength(1);
    const link = screen.getByRole("link", { name: `${words} (opens in a new tab)` });
    expect(link.getAttribute("href")).toBe(URL);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.className).toContain("focus-ring");
  });

  it.each([
    [{ ci: "none" }, undefined],
    [{ ci: "unknown" }, undefined],
    [{ ci: "running", waitingFor: "gate" }, undefined],
    [{ ci: null, commit: null }, "gitlab"],
    [{ ci: null, commit: null, state: null }, undefined],
  ] as [Partial<ApiPullRequestProof>, "gitlab" | undefined][])("is not there for %o", (over, provider) => {
    show({ verdict: "notProven", ...over, ciUrl: URL }, provider);
    expect(links()).toHaveLength(0);
  });
});

describe("the checks", () => {
  it("are not reported when nobody did, and no tick is drawn for it", () => {
    show({ verdict: "notProven", ci: "none" });
    expect(screen.getByTestId("pr-proof").textContent).toContain("Agent ChecksNot Reported");
    expect(screen.getByTestId("pr-proof").textContent).not.toMatch(/✓|passed/);
  });

  it("are not mentioned where no one is expected to report, until someone does", () => {
    show({}, undefined, false);
    expect(screen.getByTestId("pr-proof").textContent).toBe("✓ Proven: CI passed on a1b2c3d");
    cleanup();
    show({ reports: [report()] }, undefined, false);
    expect(screen.getByRole("list", { name: "Agent Checks" }).children).toHaveLength(1);
  });

  it.each([
    ["review", "✕ Run Refused: review"],
    ["", "✕ Run Refused"],
  ])("name what refused a run that lists none: %o", (refusedBy, said) => {
    show({ verdict: "notProven", against: ["runRefused"], reports: [report({ checks: null, refusedBy })] });
    expect(reports()[0].querySelector("div")!.textContent).toBe(said);
  });

  it("colour a refusal, and never as a pass", () => {
    show({ verdict: "notProven", against: ["checkRefused"], reports: [report({ checks: [refusal] })] });
    expect(screen.getByText("✕", { selector: "li span" }).className).toBe("text-danger");
    expect(screen.getByText("refused").className).toContain("text-danger");
  });

  it.each([
    [null, "Not Reported"],
    [[], "No Result"],
  ])("with %o say %s and nothing of a pass", (checks, said) => {
    show({ verdict: "notProven", ci: "none", reports: [report({ checks })] });
    expect(reports()[0].textContent).toContain(said);
    expect(reports()[0].textContent).not.toMatch(/✓|passed/);
  });

  it("say passed to a screen reader, where the tick says it to the eye", () => {
    show({ reports: [report()] });
    const word = screen.getByText("passed", { selector: "li span" });
    expect(word.className).toBe("sr-only");
    expect(word.closest("[aria-hidden], [hidden]")).toBeNull();
    expect(screen.getByText("✓", { selector: "li span" }).getAttribute("aria-hidden")).toBe("true");
  });

  it("colours a pass only when a machine reported it for the current commit", () => {
    const tick = () => screen.getByText("✓", { selector: "li span" }).className;
    show({ verdict: "notProven", ci: "none", reports: [report()] });
    expect(tick()).toContain("text-success");
    for (const other of [older(), report({ fromWorker: false }), report({ standing: "unknown" }), report({ standing: "newer" })]) {
      cleanup();
      show({ verdict: "notProven", ci: "none", reports: [other] });
      expect(tick()).not.toContain("text-success");
    }
  });

  it("name the machine and its owner, and say when there was no machine", () => {
    show({
      reports: [
        report(),
        report({ owner: null }),
        report({ machine: null, owner: null }),
        report({ fromWorker: false, machine: null, owner: null }),
      ],
    });
    expect(reports().map((r) => r.querySelector("p")!.textContent)).toEqual([
      "a1b2c3d · build-mini (ann) · 5m ago",
      "a1b2c3d · build-mini (no owner) · 5m ago",
      "a1b2c3d · Removed machine · 5m ago",
      "a1b2c3d · Posted by a person · 5m ago",
    ]);
  });
});

describe("who reported it", () => {
  it("carries the exact time beside the age", () => {
    const { at } = report();
    show({ reports: [report({ at })] });
    expect(screen.getByText("5m ago").getAttribute("datetime")).toBe(at);
  });
});

describe("reports for another commit", () => {
  it("show the first of them, marked, when there is none for the current one", () => {
    show({ reports: [older(), older()] });
    expect(reports()).toHaveLength(1);
    expect(reports()[0].textContent).toMatch(/^Out of Date/);
    expect(screen.getByRole("button", { name: "Show 1 Out of Date" })).toBeTruthy();
  });

  it("stay open under their own name when the board has not seen that commit", () => {
    const newer = report({ commit: OLDER, standing: "newer", checks: [refusal] });
    show({ verdict: "notProven", against: ["newerCommit"], reports: [report(), newer, older()] });
    expect(reports()).toHaveLength(2);
    expect(reports()[1].textContent).toMatch(/^Newer Commit✕ review refused/);
    expect(screen.getByRole("button").textContent).toBe("Show 1 Out of Date");
  });

  it("count the refusals among those folded, whichever way each was refused", () => {
    show({ reports: [report(), older({ checks: [refusal] }), older({ checks: null, refusedBy: "review" }), older()] });
    expect(screen.getByRole("button").textContent).toBe("Show 3 Out of Date, 2 Refused");
  });

  it("are folded away behind the current ones, with a refusal among them named", () => {
    show({ reports: [report(), older({ checks: [refusal] }), older()] });
    expect(reports()).toHaveLength(1);

    const button = screen.getByRole("button", { name: "Show 2 Out of Date, 1 Refused" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    act(() => button.click());
    expect(reports()).toHaveLength(3);
    expect(button.getAttribute("aria-expanded")).toBe("true");
  });

  it("never fold away one for the current commit", () => {
    show({ verdict: "notProven", reports: [report({ checks: [refusal] }), report(), report()], omitted: 4 });
    expect(reports()).toHaveLength(3);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("4 more")).toBeTruthy();
    cleanup();
    show({ reports: [report()], omitted: 4, omittedRefused: 2 });
    expect(screen.getByText("4 more, 2 refused")).toBeTruthy();
  });
});

describe("a pull request closed without merging", () => {
  it("has nothing to prove, and still shows what was reported", () => {
    const { container } = show({ state: "closed", verdict: null });
    expect(container.innerHTML).toBe("");
    cleanup();

    show({ state: "closed", verdict: null, reports: [report({ checks: [refusal] })] });
    expect(screen.getByTestId("pr-proof").textContent).not.toContain("Proven");
    expect(reports()[0].textContent).toContain("review refused");
  });
});
