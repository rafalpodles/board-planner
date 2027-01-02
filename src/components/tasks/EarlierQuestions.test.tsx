// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ApiTaskQuestion } from "@/types";
import { EarlierQuestions } from "./EarlierQuestions";

afterEach(cleanup);

const asked = (id: string, over: Partial<ApiTaskQuestion> = {}) =>
  ({ id, kind: "question", askedBy: { kind: "worker" }, text: `Question ${id}?`, reason: "", options: ["A", "B"], recommended: "", state: "closed", canAnswer: false,
    askedAt: "2027-01-01T09:00:00Z", answer: null, ...over }) as ApiTaskQuestion;

describe("earlier questions", () => {
  it("keeps who answered what readable, closed until somebody opens it", () => {
    render(<EarlierQuestions questions={[asked("2"), asked("1", { state: "answered", answer: { option: "B", text: "", by: { _id: "u", username: "ben", fullName: "Ben Two" }, at: "2027-01-01T10:00:00Z" } as never })]} />);
    expect((screen.getByTestId("earlier-questions") as HTMLDetailsElement).open).toBe(false);
    expect(screen.getByText("Earlier Questions from Agents (2)")).toBeTruthy();
    const [unanswered, answered] = screen.getAllByRole("listitem", { hidden: true });
    expect(unanswered.textContent).toMatch(/Question 2\?Asked .*· Not answered$/);
    expect(answered.textContent).toMatch(/Question 1\?BAnswered by Ben Two/);
  });

  it("offers a rule beside an answer only, with what the person wrote, and to nobody who may not make one", () => {
    const answer = { option: "B", text: "Money is in cents.", by: null, at: "2027-01-01T10:00:00Z" };
    const questions = [asked("3", { state: "open" }), asked("2"), asked("1", { state: "answered", answer })];
    const make = vi.fn();
    const { rerender } = render(<EarlierQuestions questions={questions} onMakeRule={make} />);
    const button = screen.getByRole("button", { name: "Make It a Rule", hidden: true });
    expect(within(screen.getAllByTestId("question-answer")[0]).getByRole("button", { hidden: true })).toBe(button);
    fireEvent.click(button);
    expect(make.mock.calls).toEqual([["Money is in cents."]]);
    rerender(<EarlierQuestions questions={questions} />);
    expect(screen.queryByRole("button", { name: "Make It a Rule", hidden: true })).toBeNull();
  });

  it("is not there when nothing was asked", () => {
    const { container } = render(<EarlierQuestions questions={[]} />);
    expect(container.innerHTML).toBe("");
  });
});
