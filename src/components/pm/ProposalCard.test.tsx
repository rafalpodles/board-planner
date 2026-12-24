// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import type { ApiPmProposal } from "@/types";

const post = vi.fn();
const get = vi.fn();
const emitBoardRefresh = vi.fn();
vi.mock("@/hooks/use-api", () => ({ useApi: () => ({ post, get }) }));
vi.mock("@/lib/board-refresh", () => ({ emitBoardRefresh }));

const { ProposalCard } = await import("./ProposalCard");

const pending = (summaries: string[]): ApiPmProposal => ({
  status: "pending",
  operations: summaries.map((summary) => ({ kind: "column.add", summary, applied: false })),
  decidedBy: null,
  decidedAt: null,
  error: "",
});

function show(proposal: ApiPmProposal) {
  const onDecided = vi.fn();
  render(<ProposalCard projectId="p1" messageId="m1" proposal={proposal} onDecided={onDecided} />);
  return onDecided;
}

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

describe("ProposalCard", () => {
  it("applies through the proposal's route and refreshes the board", async () => {
    const applied = { ...pending(['Add column "QA"']), status: "applied" as const };
    post.mockResolvedValue(applied);
    const onDecided = show(pending(['Add column "QA"']));

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(onDecided).toHaveBeenCalledWith(applied));
    expect(post).toHaveBeenCalledWith("/api/projects/p1/pm/proposals/m1", { decision: "apply" });
    expect(emitBoardRefresh).toHaveBeenCalledWith("p1");
  });

  it("asks to apply several changes together", () => {
    show(pending(['Add column "QA"', 'Add column "Design"']));

    expect(screen.getByRole("button", { name: "Apply All" })).toBeTruthy();
    expect(screen.getByText("Applied together, in this order.")).toBeTruthy();
  });

  it("shows a refusal and keeps the buttons when the person's role does not allow the change", async () => {
    post.mockRejectedValue(Object.assign(new Error("Your role on this board does not let you change the columns"), { status: 403 }));
    const onDecided = show(pending(['Add column "QA"']));

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    expect((await screen.findByRole("alert")).textContent).toContain("does not let you change the columns");
    expect(onDecided).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Apply" })).toBeTruthy();
  });

  it("reads the proposal back after any other failure, and refreshes the board when part of it was applied", async () => {
    post.mockRejectedValue(Object.assign(new Error("A board may have at most 20 columns"), { status: 400 }));
    const fresh = { ...pending(["A", "B"]), status: "failed" as const, error: "B: limit" };
    fresh.operations[0].applied = true;
    get.mockResolvedValue({ messages: [{ _id: "m1", proposal: fresh }] });
    const onDecided = show(pending(["A", "B"]));

    fireEvent.click(screen.getByRole("button", { name: "Apply All" }));

    await waitFor(() => expect(onDecided).toHaveBeenCalledWith(fresh));
    expect(emitBoardRefresh).toHaveBeenCalledWith("p1");
  });

  it("says Applying only on the button pressed", async () => {
    let settle: (value: unknown) => void = () => {};
    post.mockReturnValue(new Promise((resolve) => (settle = resolve)));
    show(pending(["A"]));

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    expect(screen.queryByText("Applying…")).toBeNull();
    expect(screen.getAllByRole("button").every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    await act(async () => settle({ ...pending(["A"]), status: "dismissed" }));
  });

  it("offers no buttons once decided, and says why a failed one was not applied", () => {
    show({ ...pending(['Add column "QA"']), status: "failed", error: "A board may have at most 20 columns" });

    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("Not applied")).toBeTruthy();
    expect(screen.getByText("A board may have at most 20 columns")).toBeTruthy();
  });
});
