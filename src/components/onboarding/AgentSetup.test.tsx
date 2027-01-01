// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiAgentSetup } from "@/types";

const get = vi.fn();
const api = { get, put: vi.fn() };
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { username: "alex", role: "admin" } }) }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const { AgentSetup } = await import("./AgentSetup");

const DONE: ApiAgentSetup = {
  since: "2026-12-30T10:00:00.000Z",
  variant: "board",
  offered: true,
  prompt: "Set up the board PAY",
  machineConnected: true,
  projectKey: "PAY",
  steps: [
    { key: "agent", state: "done", detail: "Connected over MCP" },
    { key: "machine", state: "done", detail: "Live" },
    { key: "task", state: "done", detail: "PAY-1 · README section" },
  ],
  run: null,
  needsAgent: null,
};

beforeEach(() => localStorage.clear());
afterEach(cleanup);

async function shown(over: Partial<ApiAgentSetup>) {
  get.mockResolvedValue({ ...DONE, ...over });
  render(<AgentSetup project="PAY" />);
  await screen.findByTestId("setup-step-task");
}

describe("a machine that cannot run the board's checks (BP-1249)", () => {
  it("is a link to where the board's own commands are set, with no Run and no finish", async () => {
    await shown({
      steps: DONE.steps.map((step) =>
        step.key === "machine"
          ? {
              ...step,
              state: "waiting",
              detail: "No package-lock.json. Set commands in Project settings → Workers.",
              href: "/projects/PAY/settings?section=workers",
              linkText: "Project settings → Workers",
            }
          : step
      ),
    });

    const row = screen.getByTestId("setup-step-machine");
    expect(row.getAttribute("data-state")).toBe("waiting");
    const link = screen.getByRole("link", { name: "Project settings → Workers" });
    expect(link.getAttribute("href")).toBe("/projects/PAY/settings?section=workers");
    expect(row.textContent).toContain("No package-lock.json. Set commands in Project settings → Workers.");
    expect(screen.queryByTestId("run-first-task")).toBeNull();
    expect(screen.queryByTestId("setup-finished")).toBeNull();
  });
});

describe("the end of the setup when nothing can run the first task (BP-1191)", () => {
  it("says the board has no default agent, and leads to where one is set and to the task", async () => {
    await shown({ needsAgent: { taskNumber: 1, maySetDefault: true } });

    expect(screen.getByTestId("setup-needs-agent").textContent).toBe(
      "PAY has no default agent, so nothing can run its first task yet. Set a Default Agent, or choose one for the task alone: Open PAY-1"
    );
    expect(screen.getByRole("link", { name: "Set a Default Agent" }).getAttribute("href")).toBe("/projects/PAY/settings?section=workers");
    expect(screen.getByRole("link", { name: "Open PAY-1" }).getAttribute("href")).toBe("/projects/PAY/tasks/1");
    expect(screen.queryByTestId("setup-finished")).toBeNull();
  });

  it("leaves the settings out for somebody who may not change them", async () => {
    await shown({ needsAgent: { taskNumber: 1, maySetDefault: false } });

    expect(screen.getByTestId("setup-needs-agent").textContent).toBe(
      "PAY has no default agent, so nothing can run its first task yet. Choose one on the task: Open PAY-1"
    );
    expect(screen.queryByRole("link", { name: "Set a Default Agent" })).toBeNull();
  });

  it("still says the task is no longer waiting when it is not", async () => {
    await shown({});

    expect(screen.getByTestId("setup-finished").textContent).toContain("Its first task is no longer waiting to start.");
    expect(screen.queryByTestId("setup-needs-agent")).toBeNull();
  });

  it("says nothing of it while the setup itself is unfinished", async () => {
    await shown({
      needsAgent: { taskNumber: 1, maySetDefault: true },
      steps: DONE.steps.map((step) => (step.key === "machine" ? { ...step, state: "waiting" } : step)),
    });

    expect(screen.queryByTestId("setup-needs-agent")).toBeNull();
  });
});
