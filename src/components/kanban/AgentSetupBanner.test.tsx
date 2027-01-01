// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import type { ApiProject } from "@/types";

const { api } = vi.hoisted(() => ({ api: { get: vi.fn() } }));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));

const { AgentSetupBanner } = await import("./AgentSetupBanner");

const OWNER = { _id: "p1", key: "PAY", name: "Payments", permissions: ["project.read", "worker.manage"] } as unknown as ApiProject;
const MEMBER = { ...OWNER, permissions: ["project.read"] } as unknown as ApiProject;

function setup(over: Record<string, unknown> = {}) {
  return {
    offered: true,
    steps: [
      { key: "agent", state: "waiting", detail: "" },
      { key: "machine", state: "todo", detail: "" },
      { key: "task", state: "todo", detail: "" },
    ],
    ...over,
  };
}

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("AgentSetupBanner (BP-1155)", () => {
  it("opens the board's setup for its owner when it is empty and no machine runs it", async () => {
    api.get.mockResolvedValue(setup());
    render(<AgentSetupBanner project={OWNER} looksEmpty />);
    const link = (await screen.findByTestId("agent-setup-banner")).querySelector("a");
    expect(link?.getAttribute("href")).toBe("/setup/agent?project=PAY");
    expect(api.get).toHaveBeenCalledWith("/api/onboarding/agent-setup?project=p1");
  });

  it("does not ask somebody to connect a machine that is connected", async () => {
    api.get.mockResolvedValue(setup({ machineConnected: true }));
    render(<AgentSetupBanner project={OWNER} looksEmpty />);
    const banner = await screen.findByTestId("agent-setup-banner");
    expect(banner.textContent).toContain("Your machine does not run this board yet.");
    expect(banner.textContent).not.toContain("connect this Mac");
  });

  it("asks nothing for a board with tasks, or for someone who cannot manage its machines", () => {
    render(<AgentSetupBanner project={OWNER} looksEmpty={false} />);
    render(<AgentSetupBanner project={MEMBER} looksEmpty />);
    expect(api.get).not.toHaveBeenCalled();
    expect(screen.queryByTestId("agent-setup-banner")).toBeNull();
  });

  it.each([
    ["the setup is no longer offered", setup({ offered: false })],
    ["a machine already runs the board", setup({ steps: [{ key: "machine", state: "done", detail: "" }, { key: "task", state: "todo", detail: "" }] })],
    ["the board had tasks after all", setup({ steps: [{ key: "agent", state: "waiting", detail: "" }, { key: "machine", state: "todo", detail: "" }] })],
  ])("stays hidden when %s", async (_why, answer) => {
    api.get.mockResolvedValue(answer);
    render(<AgentSetupBanner project={OWNER} looksEmpty />);
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId("agent-setup-banner")).toBeNull();
  });
});
