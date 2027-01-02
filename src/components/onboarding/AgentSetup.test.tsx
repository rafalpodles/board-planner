// @vitest-environment happy-dom
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiAgentSetup } from "@/types";

const get = vi.fn();
const api = { get, put: vi.fn() };
vi.mock("@/hooks/use-api", () => ({ useApi: () => api, API_WRITE_EVENT: "bp:api-write" }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { username: "alex", role: "admin" } }) }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const { AgentSetup } = await import("./AgentSetup");
const { useSetupGuide } = await import("@/hooks/use-setup-guide");

const DONE: ApiAgentSetup = {
  since: "2026-12-30T10:00:00.000Z",
  variant: "board",
  offered: true,
  prompt: "Set up the board PAY",
  machineConnected: true,
  projectId: "p1",
  projectKey: "PAY",
  steps: [
    { key: "agent", state: "done", detail: "Connected over MCP" },
    { key: "machine", state: "done", detail: "Live" },
    { key: "task", state: "done", detail: "PAY-1 · README section" },
  ],
  run: null,
  needsAgent: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});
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

describe("the way to the docs (BP-1324)", () => {
  const link = () => screen.queryByRole("link", { name: "What to Do When a Step Fails" });

  it("is there while a step is left, and gone once every step is done", async () => {
    await shown({ steps: DONE.steps.map((step) => (step.key === "task" ? { ...step, state: "waiting" } : step)) });
    expect(link()?.getAttribute("href")).toBe(
      "https://board-planner.com/docs/getting-started/set-up-with-your-coding-agent/#when-a-step-fails"
    );
    cleanup();
    await shown({});
    expect(link()).toBeNull();
  });
});

/** On different moments the two would judge different agents */
describe("the moment the checklist and the setup guide send (BP-1249)", () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const STARTED = ago(30_000);
  const sent = (path: string) =>
    get.mock.calls.map(([url]) => new URL(url, "http://x")).filter((url) => url.pathname === path).at(-1)?.searchParams.get("since");

  async function checklist(project: string | undefined, over: Partial<ApiAgentSetup> = {}) {
    get.mockImplementation(async (url: string) =>
      url.includes("/setup-guide") ? { show: true, steps: [] } : { ...DONE, ...over, since: new URL(url, "http://x").searchParams.get("since") ?? STARTED }
    );
    render(<AgentSetup project={project} />);
    await screen.findByTestId("setup-step-task");
  }
  async function guide(ref: string) {
    const path = `/api/projects/${ref}/setup-guide`;
    const before = get.mock.calls.length;
    renderHook(() => useSetupGuide(ref, `/projects/${ref}`, true));
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(before));
    return sent(path);
  }

  it("is never borrowed from a visit to New Project by a board made another way", async () => {
    localStorage.setItem("agent-setup-since", ago(60_000));
    expect(await guide("PAY")).toBeNull();
    await checklist("PAY");
    expect(sent("/api/onboarding/agent-setup")).toBeNull();
  });

  it("becomes the board's own once the New Project screen sees the board appear", async () => {
    const opened = ago(60_000);
    localStorage.setItem("agent-setup-since", opened);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await checklist(undefined, { variant: "new", projectId: null, projectKey: null });
      expect(await guide("PAY")).toBeNull();
      get.mockImplementation(async () => ({ ...DONE, variant: "new", since: opened }));
      await vi.advanceTimersByTimeAsync(3_500);
    } finally {
      vi.useRealTimers();
    }
    cleanup();
    expect(await guide("PAY")).toBe(opened);
    await checklist("p1");
    expect(sent("/api/onboarding/agent-setup")).toBe(opened);
  });

  it("stays the New Project screen's own when the board was already there as it opened", async () => {
    localStorage.setItem("agent-setup-since", ago(60_000));
    await checklist(undefined, { variant: "new" });
    cleanup();
    expect(await guide("PAY")).toBeNull();
  });

  it.each(["PAY", "p1", "pay"])("is found as %s after an invitation opened the board by its id", async (ref) => {
    await checklist("p1");
    cleanup();
    get.mockClear();
    expect(await guide(ref)).toBe(STARTED);
    await checklist(ref);
    expect(sent("/api/onboarding/agent-setup")).toBe(STARTED);
  });

  it("is spent for both by Run, under every name, and another board's stays", async () => {
    const opened = ago(60_000);
    for (const entry of ["", ":PAY", ":p1", ":OTHER"]) localStorage.setItem(`agent-setup-since${entry}`, opened);
    await checklist("p1", { run: { projectId: "p1", projectKey: "PAY", taskId: "t1", taskNumber: 1, agentId: "a1", status: "todo" } });
    fireEvent.click(screen.getByTestId("run-first-task"));
    await waitFor(() => expect(Object.keys(localStorage)).toEqual(["agent-setup-since:OTHER"]));
    expect(await guide("PAY")).toBeNull();
  });
});

describe("the end of the setup when nothing can run the first task (BP-1191)", () => {
  it("says the task has no agent, and leads to where one is set and to the task", async () => {
    await shown({ needsAgent: { taskNumber: 1, maySetDefault: true } });

    expect(screen.getByTestId("setup-needs-agent").textContent).toBe(
      "PAY-1 has no agent to run it. Set a Default Agent or Choose One on the Task"
    );
    expect(screen.getByRole("link", { name: "Set a Default Agent" }).getAttribute("href")).toBe("/projects/PAY/settings?section=workers");
    expect(screen.getByRole("link", { name: "Choose One on the Task" }).getAttribute("href")).toBe("/projects/PAY/tasks/1");
    expect(screen.queryByTestId("setup-finished")).toBeNull();
  });

  it("leaves the settings out for somebody who may not change them", async () => {
    await shown({ needsAgent: { taskNumber: 1, maySetDefault: false } });

    expect(screen.getByTestId("setup-needs-agent").textContent).toBe(
      "PAY-1 has no agent to run it. Choose One on the Task"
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
