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
  outOfDate: false,
  checks: [{ name: "build", result: "passed" }],
  fromWorker: true,
  machine: "build-mini",
  owner: "ann",
  at: new Date(Date.now() - 5 * 60_000).toISOString(),
  ...over,
});
const older = (over: Partial<ApiCheckReport> = {}) => report({ commit: OLDER, outOfDate: true, ...over });
const refusal = { name: "review", result: "refused" as const };

const show = (over: Partial<ApiPullRequestProof> = {}, provider?: "gitlab") =>
  render(
    <PullRequestProof
      proof={{ url: "https://github.com/o/r/pull/1", state: "open", commit: HEAD, verdict: "proven", ci: "success", ciUrl: null, reports: [], ...over }}
      provider={provider}
    />
  );
const firstLine = () => screen.getByTestId("pr-proof").querySelector("p")!.textContent;
const reports = () => screen.queryAllByTestId("check-report");

describe("the first line", () => {
  it.each([
    [{}, "✓ Proven: CI passed on a1b2c3d"],
    [{ verdict: "waiting", ci: "running" }, "● Not Proven Yet: CI is running on a1b2c3d"],
    [{ verdict: "notProven", ci: "failure" }, "✕ Not Proven: CI failed on a1b2c3d"],
    [{ verdict: "notProven", ci: "failure", failedCheck: "e2e" }, "✕ Not Proven: CI failed in e2e on a1b2c3d"],
    [{ verdict: "notProven", ci: "none" }, "Not Proven: no CI result for a1b2c3d"],
    [{ verdict: "notProven", ci: "unknown" }, "Not Proven: CI was not read for a1b2c3d"],
    [{ verdict: "notProven", ci: null, commit: null }, "Not Proven: its latest commit is not known"],
    [{ verdict: "notProven", ci: null, commit: null, state: null }, "Not Proven: the board has not read this pull request"],
  ] as [Partial<ApiPullRequestProof>, string][])("says %o as %s", (over, line) => {
    show(over);
    expect(firstLine()).toBe(line);
  });

  it("names a refusal of that commit beside what CI said", () => {
    const reported = { verdict: "notProven" as const, reports: [report({ checks: [refusal] })] };
    show(reported);
    expect(firstLine()).toBe("✕ Not Proven: CI passed on a1b2c3d, but a check refused it");
    cleanup();
    show({ ...reported, ci: "running" });
    expect(firstLine()).toBe("✕ Not Proven: CI is running on a1b2c3d, and a check refused it");
  });

  it("blames no one for what GitLab does not tell the board", () => {
    show({ verdict: "notProven", ci: null, commit: null }, "gitlab");
    expect(firstLine()).toBe("Not Proven: the board reads no CI from GitLab");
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

  it.each([
    [null, "Not Reported"],
    [[], "No Result for This Commit"],
  ])("with %o say %s and nothing of a pass", (checks, said) => {
    show({ verdict: "notProven", ci: "none", reports: [report({ checks })] });
    expect(reports()[0].textContent).toContain(said);
    expect(reports()[0].textContent).not.toMatch(/✓|passed/);
  });

  it("colours a pass only when a machine reported it for the current commit", () => {
    const tick = () => screen.getByText("✓", { selector: "li span" }).className;
    show({ verdict: "notProven", ci: "none", reports: [report()] });
    expect(tick()).toContain("text-success");
    for (const other of [older(), report({ fromWorker: false }), report({ outOfDate: null })]) {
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
      "On a1b2c3d, reported by build-mini, ann's machine, 5m ago",
      "On a1b2c3d, reported by build-mini, a machine with no owner, 5m ago",
      "On a1b2c3d, reported by a machine removed since, 5m ago",
      "On a1b2c3d, posted by a person, not a worker, 5m ago",
    ]);
  });
});

describe("reports for another commit", () => {
  it("show the first of them, marked, when there is none for the current one", () => {
    show({ reports: [older(), older()] });
    expect(reports()).toHaveLength(1);
    expect(reports()[0].textContent).toMatch(/^Out of Date/);
    expect(screen.getByRole("button", { name: "Show 1 Out of Date" })).toBeTruthy();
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
    expect(screen.getByText("4 more are not shown.")).toBeTruthy();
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
