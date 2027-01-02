import { describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError } from "./api.js";
import { createOutbox } from "./outbox.js";
import {
  AskedByStep,
  literally,
  MAX_OPTION_CHARS,
  MAX_OPTIONS,
  MAX_REASON_CHARS,
  MAX_TEXT_CHARS,
  questionIn,
  questionText,
  stoppedForAPerson,
} from "./question.js";
import { createReporter } from "./reporter.js";
import { claimedTask } from "./__fixtures__/task.js";

const ASKED = { text: "Which database?", reason: "It decides the schema", options: ["Postgres", "Mongo"], recommended: "Postgres" };
const BY_STEP: AskedByStep = { ...ASKED, step: "implement", stepName: "Implement", stepIndex: 1 };
const ENTRY = { key: "implement", name: "Implement" };
const result = (over: object) => ({ status: "completed" as const, summary: "", filesChanged: [], testsAdded: [], blockedReason: "", ...over });

describe("what a model asked", () => {
  it("is carried with the step that asked", () => {
    expect(stoppedForAPerson(result({ status: "needs_answer", question: ASKED }), ENTRY, 1)).toEqual({ kind: "asked", question: BY_STEP });
    expect(stoppedForAPerson(result({ status: "blocked", blockedReason: "no" }), ENTRY, 1)).toEqual({ kind: "blocked", reason: "no" });
    expect(stoppedForAPerson(result({ question: ASKED }), ENTRY, 1)).toBeNull();
  });

  it.each([undefined, null, "Which?", { text: " \u200b " }, { text: 7 }])("ends blocked when the question is %j", (question) => {
    expect(stoppedForAPerson(result({ status: "needs_answer", question, blockedReason: "unclear" }), ENTRY, 0)).toEqual({ kind: "blocked", reason: "unclear" });
    expect(stoppedForAPerson(result({ status: "needs_answer", question }), ENTRY, 0)).toMatchObject({ kind: "blocked", reason: expect.stringMatching(/asked for an answer/) });
  });

  it("is bounded, and a cut can be seen", () => {
    const long = "word ".repeat(1_000);
    const asked = questionIn({ text: long, reason: long, options: [long, "b", "c", "d", "e"], recommended: long })!;

    expect(asked.text.length).toBeLessThanOrEqual(MAX_TEXT_CHARS);
    expect(asked.reason.length).toBeLessThanOrEqual(MAX_REASON_CHARS);
    expect(asked.options).toHaveLength(MAX_OPTIONS);
    expect(asked.options[0].length).toBeLessThanOrEqual(MAX_OPTION_CHARS);
    for (const cut of [asked.text, asked.reason, asked.options[0]]) expect(cut).toMatch(/…$/);
    expect(asked.recommended).toBe(asked.options[0]);
    expect(questionText(asked).length).toBeLessThan(2_000);
  });

  it("does not end a cut in half a character", () => {
    const { text } = questionIn({ text: `${"a".repeat(MAX_TEXT_CHARS - 2)}\u{1F600}${"b".repeat(50)}` })!;
    expect(text).toBe(`${"a".repeat(MAX_TEXT_CHARS - 2)}…`);
  });

  it("holds nothing a person is not shown, and no secret", () => {
    const secret = "ghp_0123456789abcdefghijABCDEFGHIJ012345";
    const asked = questionIn({
      text: `Which\u202e one\u{E0041}?`,
      reason: `the key is ${secret}`,
      options: ["Post\u200bgres\nand a second line", "", "Postgres and a second line"],
      recommended: "Postgres  and a second line",
    })!;

    expect(asked.text).toBe("Which one?");
    expect(asked.reason).not.toContain("ghp_0123456789");
    expect(asked.options).toEqual(["Postgres and a second line"]);
    expect(asked.recommended).toBe("Postgres and a second line");
  });

  it("recommends nothing that is not among the options", () => {
    expect(questionIn({ ...ASKED, recommended: "Oracle" })?.recommended).toBe("");
  });
});

describe("the question in a comment", () => {
  it("is shown as written, in a block it cannot close", () => {
    const text = "# Title\n[x](javascript:alert(1)) @anna\n````\n<!-- hidden -->";
    const shown = literally(text);

    expect(shown.split("\n")).toEqual(["`````text", ...text.split("\n"), "`````"]);
  });

  it("needs no scrolling to be read to its end", () => {
    const words = "every word of it ".repeat(40).trim();
    const token = "x".repeat(300);
    const body = literally(`${words}\n\n${token}`).split("\n").slice(1, -1);

    expect(Math.max(...body.map((line) => line.length))).toBeLessThanOrEqual(88);
    expect(body.join(" ").replace(/\s+/g, " ")).toContain(words);
    expect(body.join("")).toContain(token);
  });
});

const TASK = claimedTask();
const STATUSES = { approved: "ready", review: "checking", done: "shipped" };
const REQUEST = {
  kind: "question", taskId: TASK.taskId, runId: TASK.runId, question: "Which database?", reason: "It decides the schema",
  options: ["Postgres", "Mongo"], recommended: "Postgres", step: "implement", stepName: "Implement", stepIndex: 1,
};

function board(askQuestion: ApiClient["askQuestion"], setStatus: ApiClient["setStatus"] = async () => {}) {
  const calls: string[] = [];
  const api = {
    comment: vi.fn<ApiClient["comment"]>(async () => void calls.push("comment")),
    askQuestion: vi.fn<ApiClient["askQuestion"]>(async (request) => (calls.push("question"), askQuestion(request))),
    setStatus: vi.fn<ApiClient["setStatus"]>(async (...args) => (calls.push("move"), setStatus(...args))),
  };
  let stored = "";
  const outbox = createOutbox({ read: () => stored, write: (text) => void (stored = text) }, vi.fn());
  return { api: api as typeof api & ApiClient, calls, outbox, reporter: createReporter(api as never, STATUSES, vi.fn(), outbox) };
}
const answers = (status: number) => async () => {
  throw new ApiError("refused", status, "");
};

describe("reporting a question", () => {
  it("comments it literally and leaves the record, which moves the task by itself", async () => {
    const { api, calls, reporter, outbox } = board(async () => {});
    await reporter.asked(TASK, BY_STEP, "\n\nThe worktree is kept.");

    expect(calls).toEqual(["comment", "question"]);
    expect(api.comment.mock.calls[0][2]).toBe(
      "The execution worker stopped: the agent needs an answer before it can finish.\n\n```text\nWhich database?\n\nWhy it matters: It decides the schema\n\nOptions:\n1. Postgres (recommended)\n2. Mongo\n```\n\nThe worktree is kept."
    );
    expect(api.askQuestion).toHaveBeenCalledWith(REQUEST);
    expect(outbox.pending()).toBe(0);
  });

  it.each([404, 405, 400, 422])("comments and moves as it always did where the board answers %i", async (status) => {
    const { api, calls, reporter, outbox } = board(answers(status));
    await reporter.asked(TASK, BY_STEP, "");

    expect(calls).toEqual(["comment", "question", "move"]);
    expect(api.setStatus).toHaveBeenCalledWith(TASK.projectId, TASK.taskId, "checking", { endedWithQuestion: true });
    expect(outbox.pending()).toBe(0);
  });

  it("keeps the question through a redeploy, and delivers it as a question", async () => {
    let up = false;
    const down = answers(404);
    const { api, reporter, outbox } = board(async () => (up ? undefined : down()), async () => (up ? undefined : down()));
    await reporter.asked(TASK, BY_STEP, "");
    expect(outbox.pending()).toBe(1);

    up = true;
    api.setStatus.mockClear();
    expect(await outbox.flush(api)).toEqual({ delivered: 1, pending: 0, dropped: 0 });
    expect(api.askQuestion).toHaveBeenLastCalledWith(REQUEST);
    expect(api.setStatus).not.toHaveBeenCalled();
  });

  it.each([500, 401, 403, 409])("asks again later after %i, and moves nothing meanwhile", async (status) => {
    const { api, reporter, outbox } = board(answers(status));
    await reporter.asked(TASK, BY_STEP, "");

    expect(api.setStatus).not.toHaveBeenCalled();
    expect(await outbox.flush(api)).toMatchObject({ pending: 1, dropped: 0 });
  });

  it("lets go of a question whose run no longer holds the task", async () => {
    const { api, reporter, outbox } = board(answers(412));
    await reporter.asked(TASK, BY_STEP, "");

    expect(await outbox.flush(api)).toMatchObject({ pending: 0, dropped: 1 });
    expect(api.setStatus).not.toHaveBeenCalled();
  });
});
