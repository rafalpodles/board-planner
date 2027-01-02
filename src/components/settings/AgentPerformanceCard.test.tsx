// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { AgentPerformance } from "@/lib/agent-performance";

const api = { get: vi.fn() };
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));

const { AgentPerformanceCard } = await import("./AgentPerformanceCard");

function agent(over: Partial<AgentPerformance> = {}): AgentPerformance {
  return {
    id: "a1",
    name: "Ship It",
    deleted: false,
    runs: 9,
    delivered: 6,
    mergeRefused: 0,
    merged: { asDelivered: 0, changedFirst: 0, unknown: 0 },
    unlinked: 0,
    questions: 0,
    undelivered: [],
    medianMinutes: 14,
    costUsd: 3.5,
    costComplete: true,
    ...over,
  };
}
const answer = (...agents: AgentPerformance[]) => api.get.mockResolvedValue({ agents });
const figure = (label: string) => screen.getByText(label, { selector: "dt" }).nextElementSibling!.textContent;
const show = () => render(<AgentPerformanceCard projectId="BP" />);

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

it("shows each agent's numbers, with delivered told apart from merged", async () => {
  answer(agent({ mergeRefused: 2, questions: 1, merged: { asDelivered: 3, changedFirst: 1, unknown: 1 }, unlinked: 1 }));
  show();

  await screen.findByText("Ship It");
  expect(figure("Delivered")).toBe("6 of 92 stopped at the merge");
  expect(figure("Merged")).toBe("53 as delivered1 changed first1 unknown1 not linked");
  expect(figure("Questions")).toBe("1");
  expect(figure("Median Time")).toBe("14 min");
  expect(figure("Cost")).toBe("$3.50");
  expect(screen.getByText(/^Changed first:/)).toBeTruthy();
  expect(screen.getByText(/^Unknown: the run did not record its pull request/)).toBeTruthy();
});

it("says a cost nobody reported was not reported, never $0", async () => {
  answer(agent({ costUsd: null, costComplete: false }));
  show();

  await screen.findByText("Ship It");
  expect(figure("Cost")).toBe("Not reported");
  expect(document.body.textContent).not.toContain("$0");
});

it("lists why runs did not deliver in the order it was given, the checks by name", async () => {
  answer(agent({ undelivered: [{ outcome: "refused", refusedBy: "review-gate", count: 2 }, { outcome: "blocked", refusedBy: "", count: 1 }] }));
  show();

  const row = await screen.findByTestId("agent-performance");
  expect(within(row).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Refused: review-gate (2)", "Went to a human (1)"]);
});

it("marks an agent that no longer exists", async () => {
  answer(agent({ deleted: true }));
  show();

  expect(await screen.findByText("Deleted")).toBeTruthy();
});

it("asks again for another period", async () => {
  answer(agent());
  show();
  await screen.findByText("Ship It");
  expect(api.get).toHaveBeenLastCalledWith("/api/projects/BP/runs/agents?days=30");

  answer();
  fireEvent.change(screen.getByLabelText("Period"), { target: { value: "365" } });

  expect(await screen.findByText("No run finished in this period.")).toBeTruthy();
  expect(api.get).toHaveBeenLastCalledWith("/api/projects/BP/runs/agents?days=365");
});

it("does not call a failed read an empty period, and can be asked again", async () => {
  api.get.mockRejectedValue(new Error("down"));
  show();
  await screen.findByTestId("agent-performance-error");
  expect(screen.queryByText("No run finished in this period.")).toBeNull();

  answer(agent());
  fireEvent.click(screen.getByRole("button"));
  expect(await screen.findByText("Ship It")).toBeTruthy();
});
