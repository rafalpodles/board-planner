// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";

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
