import { describe, expect, it } from "vitest";
import type { ApiTaskQuestion } from "@/types";
import { withoutRepeatedQuestion } from "./question-in-comment";

// By a name tsc does not follow: the worker is compiled under settings of its own
const WORKER = "../../worker/src/question";
const { literally, questionText } = await import(WORKER);

const LONG = "Which database should hold the invoices once the two are one, and who moves the rows that were written before that?";
const asked = (over: Partial<ApiTaskQuestion> = {}) =>
  ({ id: "q1", text: LONG, reason: "It decides ``` the schema", options: ["Postgres", "Mongo"], recommended: "Mongo", state: "open", ...over }) as ApiTaskQuestion;
const comment = (q: ApiTaskQuestion) =>
  `The execution worker stopped.\n\n${literally(questionText(q))}\n\nThe worktree is kept.`;

describe("a comment that repeats the question the page shows", () => {
  it("points at the card and keeps the rest of what the worker wrote", () => {
    const shown = withoutRepeatedQuestion(comment(asked()), [asked()]);
    expect(shown).toMatch(/^The execution worker stopped\.\n\nThe question is shown above, on this task\. Answer it there: .*\n\nThe worktree is kept\.$/);
  });

  it("asks for no answer once the question is settled", () => {
    expect(withoutRepeatedQuestion(comment(asked()), [asked({ state: "answered" })])).toContain("The question is shown above, on this task.\n");
  });

  it("finds an earlier question too", () => {
    expect(withoutRepeatedQuestion(comment(asked()), [asked({ id: "q2", text: "Another?" }), asked({ state: "closed" })])).not.toContain("Which database");
  });

  it("leaves every other block alone", () => {
    const body = comment(asked({ text: "Something else?" }));
    expect(withoutRepeatedQuestion(body, [asked()])).toBe(body);
    expect(withoutRepeatedQuestion(body, [])).toBe(body);
  });
});
