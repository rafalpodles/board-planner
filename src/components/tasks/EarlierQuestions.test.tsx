// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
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
    expect(unanswered.textContent).toMatch(/Question 2\?Asked .*Nobody answered it here/);
    expect(answered.textContent).toMatch(/Question 1\?BAnswered by Ben Two/);
  });

  it("is not there when nothing was asked", () => {
    const { container } = render(<EarlierQuestions questions={[]} />);
    expect(container.innerHTML).toBe("");
  });
});
