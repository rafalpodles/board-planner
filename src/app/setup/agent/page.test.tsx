// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, act } from "@testing-library/react";

const { api, nav, query } = vi.hoisted(() => ({
  api: { get: vi.fn(), put: vi.fn() },
  nav: { replace: vi.fn(), push: vi.fn() },
  query: { value: "" },
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { username: "ada", role: "member" } }) }));
vi.mock("@/components/AuthGuard", () => ({ AuthGuard: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("next/navigation", () => ({ useRouter: () => nav, useSearchParams: () => new URLSearchParams(query.value) }));

const { default: AgentSetupPage } = await import("./page");

const SETUP = {
  since: "2026-12-16T00:00:00.000Z",
  variant: "board",
  prompt: "Set up Board Planner's board PAY",
  projectId: "p1",
  projectKey: "PAY",
  steps: [{ key: "agent", state: "waiting", detail: "" }],
  run: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});
afterEach(cleanup);

describe("/setup/agent (BP-1155)", () => {
  it("reads the board the invitation landed on", async () => {
    query.value = "project=p1&first=1";
    api.get.mockResolvedValue({ ...SETUP, offered: true });
    render(<AgentSetupPage />);
    expect(await screen.findByTestId("agent-setup")).toBeTruthy();
    expect(api.get.mock.calls[0][0]).toBe("/api/onboarding/agent-setup?project=p1");
    expect(screen.getByTestId("setup-skip").getAttribute("href")).toBe("/projects/PAY");
    expect(nav.replace).not.toHaveBeenCalled();
  });

  it("goes straight to the board on a first visit it is no longer offered for", async () => {
    query.value = "project=p1&first=1";
    api.get.mockResolvedValue({ ...SETUP, offered: false });
    render(<AgentSetupPage />);
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith("/projects/p1"));
    expect(screen.queryByTestId("agent-setup")).toBeNull();
  });

  it("stays on screen when opened on purpose, offered or not", async () => {
    query.value = "project=PAY";
    api.get.mockResolvedValue({ ...SETUP, offered: false });
    render(<AgentSetupPage />);
    expect(await screen.findByTestId("agent-setup")).toBeTruthy();
    expect(nav.replace).not.toHaveBeenCalled();
  });

  it("keeps each board's start apart from a new board's", async () => {
    query.value = "project=PAY";
    api.get.mockResolvedValue({ ...SETUP, offered: true });
    render(<AgentSetupPage />);
    await screen.findByTestId("agent-setup");
    expect(localStorage.getItem("agent-setup-since:PAY")).toBe(SETUP.since);
    expect(localStorage.getItem("agent-setup-since")).toBeNull();
  });
});

describe("once on screen (BP-1155)", () => {
  it("stays, rather than jumping to the board, when the setup stops being offered between polls", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      query.value = "project=p1&first=1";
      api.get.mockResolvedValueOnce({ ...SETUP, offered: true }).mockResolvedValue({ ...SETUP, offered: false });
      render(<AgentSetupPage />);
      await screen.findByTestId("agent-setup");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_500);
      });
      await waitFor(() => expect(api.get.mock.results.length).toBeGreaterThan(1));
      await act(async () => {
        await Promise.all(api.get.mock.results.map((r) => r.value));
      });
      expect(nav.replace).not.toHaveBeenCalled();
      expect(screen.getByTestId("agent-setup")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says nothing of approving a Mac when the prompt enrols none", async () => {
    query.value = "project=PAY";
    api.get.mockResolvedValue({ ...SETUP, offered: true, machineConnected: true });
    render(<AgentSetupPage />);
    await screen.findByTestId("setup-skip");
    expect(screen.queryByText(/The approval of this Mac stays yours/)).toBeNull();
  });

  it("tells who approves the Mac when the prompt enrols one", async () => {
    query.value = "project=PAY";
    api.get.mockResolvedValue({ ...SETUP, offered: true, machineConnected: false });
    render(<AgentSetupPage />);
    expect(await screen.findByText(/The approval of this Mac stays yours/)).toBeTruthy();
  });
});

describe("the prompt (BP-1155)", () => {
  it("stays the one the screen opened with, while the checklist follows the board", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      query.value = "project=PAY";
      api.get
        .mockResolvedValueOnce({ ...SETUP, offered: true, prompt: "Prompt that installs the worker", machineConnected: false })
        .mockResolvedValue({
          ...SETUP,
          offered: true,
          prompt: "Prompt for a Mac already connected",
          machineConnected: true,
          steps: [{ key: "agent", state: "done", detail: "Connected over MCP" }],
        });
      render(<AgentSetupPage />);
      expect((await screen.findByTestId("setup-prompt")).textContent).toBe("Prompt that installs the worker");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_500);
      });
      await waitFor(() => expect(screen.getByTestId("setup-step-agent").getAttribute("data-state")).toBe("done"));
      expect(screen.getByTestId("setup-prompt").textContent).toBe("Prompt that installs the worker");
      expect(screen.getByText(/The approval of this Mac stays yours/)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
