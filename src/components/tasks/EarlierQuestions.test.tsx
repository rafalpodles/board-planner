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

  it("tells a plan from a question, with what became of it", () => {
    const by = { _id: "u", username: "ben", fullName: "Ben Two" };
    const plan = (id: string, over: Partial<ApiTaskQuestion>) => asked(id, { kind: "plan", options: [], text: `**Plan ${id}**`, ...over });
    const decided = (verdict: string, text: string) => ({ state: "answered", answer: { option: "", text, verdict, by, at: "2027-01-01T10:00:00Z" } }) as never;
    const edited = { basis: "b", edited: true, agentPlans: true, ranSince: true, finished: false };
    render(<EarlierQuestions questions={[plan("3", { ...decided("approved", "leave b.ts") as object, plan: edited }), plan("2", decided("rejected", "too wide")), plan("1", {})]} />);

    expect(screen.getByText("Earlier Questions and Plans (3)")).toBeTruthy();
    const [approved, rejected, unread] = screen.getAllByRole("listitem", { hidden: true }).map((item) => item.textContent);
    expect(approved).toMatch(/^Plan · .*Plan 3\s*Remarksleave b\.tsApproved by Ben Two.*Out of date: the task was edited$/);
    expect(rejected).toMatch(/Plan 2\s*Whytoo wideRejected by Ben Two/);
    expect(unread).toMatch(/Not decided/);
  });

  it("says that an approval was used up, and not that it is out of date as well", () => {
    const answer = { option: "", text: "", verdict: "approved", by: null, at: "2027-01-01T10:00:00Z" } as never;
    const plan = { basis: "b", edited: true, agentPlans: true, ranSince: true, finished: true };
    render(<EarlierQuestions questions={[asked("1", { kind: "plan", options: [], state: "answered", answer, plan })]} />);
    const text = screen.getAllByRole("listitem", { hidden: true })[0].textContent;
    expect(text).toContain("Approved, task finished");
    expect(text).not.toContain("Out of date");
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

  it("offers a rule beside what a person wrote about a plan, and not beside a bare verdict", () => {
    const verdict = (text: string) => ({ option: "", text, verdict: "rejected", by: null, at: "2027-01-01T10:00:00Z" }) as never;
    const plan = (id: string, text: string) => asked(id, { kind: "plan", options: [], state: "answered", answer: verdict(text) });
    const make = vi.fn();
    render(<EarlierQuestions questions={[plan("2", ""), plan("1", "Money is in cents.")]} onMakeRule={make} />);
    fireEvent.click(within(screen.getAllByTestId("plan-verdict")[1]).getByRole("button", { name: "Make It a Rule", hidden: true }));
    expect(make.mock.calls).toEqual([["Money is in cents."]]);
    expect(screen.getAllByRole("button", { name: "Make It a Rule", hidden: true })).toHaveLength(1);
  });

  it("is not there when nothing was asked", () => {
    const { container } = render(<EarlierQuestions questions={[]} />);
    expect(container.innerHTML).toBe("");
  });
});
