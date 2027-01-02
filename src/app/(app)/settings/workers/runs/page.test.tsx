// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { ApiFleetRun } from "@/types";

const { api, toast, replace, auth } = vi.hoisted(() => ({
  api: { get: vi.fn() },
  toast: vi.fn(),
  replace: vi.fn(),
  auth: { isAdmin: true, isLoading: false },
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => auth }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace }) }));

const { default: FleetRunsPage } = await import("./page");

function run(over: Partial<ApiFleetRun> = {}): ApiFleetRun {
  return {
    _id: "r1",
    taskKey: "BP-158",
    agentName: "Default",
    outcome: "failed",
    refusedBy: "",
    detail: "the build failed: 2 tests red",
    fromWorker: true,
    minutes: 4,
    costUsd: 0.42,
    finishedAt: new Date().toISOString(),
    projectKey: "BP",
    projectName: "Board Planner",
    projectDeleted: false,
    workerName: "owner-mac",
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.isAdmin = true;
  auth.isLoading = false;
});

afterEach(cleanup);

/**
 * BP-432: `AgentRun.detail` was written by the worker on every exit and rendered nowhere. The fleet
 * page can only report a run in flight — every exit clears the run identity it reads — so the
 * account a finished run left behind was reachable only through a Mongo shell.
 */
describe("the fleet's run history", () => {
  it("never shows a cost nobody reported as zero, and explains one that is only part of it", async () => {
    api.get.mockResolvedValue([run({ costUsd: null, costComplete: false }), run({ _id: "r2", costUsd: 1.2, costComplete: false })]);

    render(<FleetRunsPage />);

    expect(await screen.findByText("Not reported")).toBeTruthy();
    expect(screen.getByText("$1.20+")).toBeTruthy();
    expect(screen.getByText(/A plus after a cost/)).toBeTruthy();
    expect(screen.queryByText("$0.00")).toBeNull();
  });

  it("says how often a run repaired its change, and nothing of it for a run that did not", async () => {
    api.get.mockResolvedValue([run({ costComplete: true, repairs: 2, repairCostUsd: 0.3 }), run({ _id: "r2", repairs: 0, repairCostUsd: null }), run({ _id: "r3" })]);

    render(<FleetRunsPage />);

    expect((await screen.findAllByTestId("run-repairs")).map((each) => each.textContent)).toEqual(["2 repairs, $0.30 of the cost"]);
  });

  it("renders what a finished run said on the way out", async () => {
    api.get.mockResolvedValue([run()]);

    render(<FleetRunsPage />);

    expect((await screen.findByTestId("run-detail")).textContent).toBe(
      "the build failed: 2 tests red"
    );
  });

  it("names the task, the project, the agent and the machine that ran it", async () => {
    api.get.mockResolvedValue([run()]);

    render(<FleetRunsPage />);

    expect(await screen.findByText("BP-158")).toBeTruthy();
    expect(screen.getByText("Board Planner")).toBeTruthy();
    expect(screen.getByText("Default")).toBeTruthy();
    expect(screen.getByText("owner-mac")).toBeTruthy();
  });

  it("names a run's project as deleted once the project is gone", async () => {
    api.get.mockResolvedValue([run({ projectKey: "", projectName: "", projectDeleted: true })]);

    render(<FleetRunsPage />);

    expect(await screen.findByText("Deleted project")).toBeTruthy();
    expect(screen.getByText("BP-158")).toBeTruthy();
  });

  it("shows every long value whole as text rather than only in a title", async () => {
    const agentName = "Implement, review twice, run the full end-to-end suite and merge";
    const workerName = "rafal-macbook-pro-m3-max-studio-office-second-desk";
    const projectName = "Customer onboarding and billing platform migration board";
    const taskKey = "RECURRODEMOBOARD-1234";
    api.get.mockResolvedValue([
      run({ agentName, workerName, projectName, taskKey, minutes: 125, costUsd: 123.45 }),
    ]);

    render(<FleetRunsPage />);

    await screen.findByText(agentName);
    for (const text of [agentName, workerName, projectName, taskKey]) {
      expect(screen.getByText(text).closest("[title]")).toBeNull();
    }
    const cells = Array.from(screen.getByTestId("fleet-run").querySelectorAll("td"));
    expect(cells.map((cell) => cell.textContent)).toEqual([
      expect.stringMatching(/^Failed/),
      `Task${taskKey}Project${projectName}`,
      `Agent${agentName}Machine${workerName}`,
      "Took125 min",
      "Cost$123.45",
    ]);
    for (const cell of cells) {
      expect(cell.className).not.toMatch(/truncate|line-clamp/);
      expect(cell.innerHTML).not.toMatch(/truncate|line-clamp/);
    }
  });

  it("labels every value, for the narrow layout without headers and for two values in one column", async () => {
    api.get.mockResolvedValue([run({ agentName: "", workerName: "" })]);

    render(<FleetRunsPage />);

    const row = await screen.findByTestId("fleet-run");
    const cells = Array.from(row.querySelectorAll("td")).map((cell) => cell.textContent);
    expect(cells).toEqual(
      expect.arrayContaining(["TaskBP-158ProjectBoard Planner", "Agent-Machine-", "Took4 min", "Cost$0.42"])
    );
  });

  it("says how the run ended", async () => {
    api.get.mockResolvedValue([run()]);

    render(<FleetRunsPage />);

    expect(await screen.findByText("Failed")).toBeTruthy();
  });

  // A refusal puts its reason in the gate's name and leaves the detail empty, so an empty detail
  // there is expected rather than missing — and "a run failed" is not what an operator can act on
  it("names the gate that refused, where there is no detail to show", async () => {
    api.get.mockResolvedValue([
      run({ outcome: "refused", refusedBy: "diff-size", detail: "" }),
    ]);

    render(<FleetRunsPage />);

    expect(await screen.findByText("Refused: diff-size")).toBeTruthy();
    expect(screen.getByTestId("run-detail-empty").textContent).toContain("diff-size");
    expect(screen.queryByTestId("run-detail")).toBeNull();
  });

  it("says so plainly when a run recorded nothing at all", async () => {
    api.get.mockResolvedValue([run({ outcome: "merged", refusedBy: "", detail: "" })]);

    render(<FleetRunsPage />);

    expect((await screen.findByTestId("run-detail-empty")).textContent).toMatch(/Nothing was recorded/);
  });

  it("says nothing has finished rather than showing an empty table", async () => {
    api.get.mockResolvedValue([]);

    render(<FleetRunsPage />);

    expect(await screen.findByText("Nothing has finished yet.")).toBeTruthy();
  });

  // The fleet console is instance-admin, and so is everything a run's detail can contain
  it("sends a non-admin away without reading anything", async () => {
    auth.isAdmin = false;

    render(<FleetRunsPage />);

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/projects"));
    expect(api.get).not.toHaveBeenCalled();
  });

  it("names the skills a run was given, each with its version and source", async () => {
    api.get.mockResolvedValue([run({ skills: [{ name: "review", source: { kind: "github", address: "https://github.com/acme/skills", commit: "c" }, revision: 7 }] })]);
    render(<FleetRunsPage />);
    expect(await screen.findByText("Skills: review v7 from GitHub")).toBeTruthy();
  });
});
