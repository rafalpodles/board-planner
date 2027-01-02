import { describe, expect, it } from "vitest";
import type { ApiTaskQuestion } from "@/types";
import { withoutBlockMarks, withoutRepeatedQuestion as shown } from "./question-in-comment";

// By names tsc does not follow: the worker is compiled under settings of its own
const [WORKER, REPORTER, API] = ["question", "reporter", "api"].map((file) => `../../worker/src/${file}`);
const { questionIn, ABOVE_NOT_KEPT, NOT_KEPT_ON_THE_TASK } = await import(WORKER);
const { createReporter } = await import(REPORTER);
const { ApiError } = await import(API);

const withoutRepeatedQuestion = (body: string, questions: ApiTaskQuestion[], source: "worker" | "web-ui" | "legacy" = "worker") => shown({ body, source }, questions);

const LONG = "Which database should hold the invoices once the two are one, and who moves the rows that were written before that?";
const ASKED = { text: LONG, reason: "It decides ``` the schema", options: ["Postgres", "Mongo"], recommended: "Mongo" };

/** What the worker itself writes on a task and sends to be kept, for a question as a model put it. */
async function worker(asks: object, { kept = true, whyItStopped = "" } = {}) {
  const comments: string[] = [];
  let sent: Record<string, unknown> = {};
  const api = {
    comment: async (_project: string, _task: string, body: string) => void comments.push(body),
    askQuestion: async (request: Record<string, unknown>) => {
      sent = request;
      if (!kept) throw new ApiError("refused", 412, "");
    },
  };
  const question = { ...questionIn(asks, whyItStopped), step: "implement", stepName: "Implement", stepIndex: 0 };
  await createReporter(api, { approved: "todo", review: "review", done: "done" }, () => {}).asked(
    { projectId: "p1", taskId: "t1", taskKey: "TP-1", runId: "r1" }, question, "The worktree is kept."
  );
  const { question: text, reason, options, recommended } = sent;
  const record = (over: Partial<ApiTaskQuestion> = {}) => ({ id: "q1", text, reason, options, recommended, state: "open", canAnswer: true, ...over }) as ApiTaskQuestion;
  return { comments, record };
}

const INTRO = "The execution worker stopped: the agent needs an answer before it can finish.";
const ANSWER_THERE = "Answer above to send the task back to work.";

describe("a comment that repeats the question the page shows", () => {
  it("points at the card and keeps the rest of what the worker wrote", async () => {
    const { comments, record } = await worker(ASKED);
    expect(withoutRepeatedQuestion(comments[0], [record()])).toBe(`${INTRO}\n\n${ANSWER_THERE}\n\nThe worktree is kept.`);
  });

  it("does so when options were left out, and still says that they were", async () => {
    const { comments, record } = await worker({ ...ASKED, options: ["a", "b", "c", "d", "e", "f"], recommended: "f" });
    expect(record().options).toEqual(["a", "b", "c", "f"]);
    expect(withoutRepeatedQuestion(comments[0], [record()])).toBe(
      `${INTRO}\n\n${ANSWER_THERE}\n\nThe agent listed more options than a question holds, so 2 are left out.\n\nThe worktree is kept.`
    );
  });

  it("does so when the question carries why its step stopped", async () => {
    const { comments, record } = await worker(ASKED, { whyItStopped: "ci.yml:12 needs a new secret." });
    expect(record().text).toMatch(/\n\nci\.yml:12 needs a new secret\.$/);
    expect(withoutRepeatedQuestion(comments[0], [record()])).toBe(`${INTRO}\n\n${ANSWER_THERE}\n\nThe worktree is kept.`);
  });

  it("does so for a question that had to be cut", async () => {
    const { comments, record } = await worker({ ...ASKED, text: `${LONG}\n\n${"long words ".repeat(200)}`, options: ["an option ".repeat(30)], recommended: "" });
    expect(record().text).toMatch(/…$/);
    expect(withoutRepeatedQuestion(comments[0], [record()])).toBe(`${INTRO}\n\n${ANSWER_THERE}\n\nThe worktree is kept.`);
  });

  it.each([
    ["the question is settled", { state: "answered" as const, canAnswer: false }],
    ["the reader may not answer, or the card takes no answer now", { canAnswer: false }],
  ])("does not send anybody to answer when %s", async (_name, over) => {
    const { comments, record } = await worker(ASKED);
    expect(withoutRepeatedQuestion(comments[0], [record(over)])).toBe(`${INTRO}\n\nThe question is shown above.\n\nThe worktree is kept.`);
  });

  it.each(["web-ui", "legacy"] as const)("leaves a comment from %s as it was written", async (source) => {
    const { comments, record } = await worker(ASKED);
    expect(withoutRepeatedQuestion(comments[0], [record()], source)).toBe(comments[0]);
  });

  it("shortens that one block and no other", async () => {
    const { comments, record } = await worker(ASKED);
    const code = `\`\`\`\`text\n${comments[0].match(/question\n([\s\S]*?)\n`{3,}/)![1]}\n\`\`\`\``;
    const body = `${code}\n\n${comments[0]}`;
    expect(withoutRepeatedQuestion(body, [record()])).toBe(`${code}\n\n${INTRO}\n\n${ANSWER_THERE}\n\nThe worktree is kept.`);
  });

  it("finds an earlier question too", async () => {
    const { comments, record } = await worker(ASKED);
    expect(withoutRepeatedQuestion(comments[0], [record({ id: "q2", text: "Another?" }), record({ state: "closed" })])).not.toContain("Which database");
  });

  it("leaves a question that was not kept, and the notice about it, as they were written", async () => {
    const { comments } = await worker(ASKED, { kept: false });
    const { record: another } = await worker({ ...ASKED, text: "Something else?" });
    expect(comments).toEqual([expect.stringContaining("Which database"), ABOVE_NOT_KEPT]);
    for (const body of [...comments, `${NOT_KEPT_ON_THE_TASK}\n\n${comments[0]}`]) {
      expect(withoutRepeatedQuestion(body, [another()])).toBe(body);
    }
  });

  it("keeps the notice visible even beside a question asked again in the same words", async () => {
    const { comments, record } = await worker(ASKED, { kept: false });
    expect(withoutRepeatedQuestion(comments[1], [record()])).toBe(ABOVE_NOT_KEPT);
    expect(withoutRepeatedQuestion(`${NOT_KEPT_ON_THE_TASK}\n\n${comments[0]}`, [record()])).toContain(NOT_KEPT_ON_THE_TASK);
  });
});

describe("a comment in a line of a mail", () => {
  it("shows the words of every block and none of its marks", () => {
    const body = "It was refused:\n\n```question\nno test\n```\n\nIt answered:\n\n````question\nsee ``` b\n````\n\nKept.";
    expect(withoutBlockMarks(body)).toBe("It was refused:\n\nno test\n\nIt answered:\n\nsee ``` b\n\nKept.");
  });
});
