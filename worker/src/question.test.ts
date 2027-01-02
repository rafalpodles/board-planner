import { describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError } from "./api.js";
import { createOutbox } from "./outbox.js";
import {
  ABOVE_NOT_KEPT,
  AskedByStep,
  filesAfterAQuestion,
  literally,
  MAX_OPTION_CHARS,
  MAX_OPTIONS,
  MAX_REASON_CHARS,
  MAX_TEXT_CHARS,
  NOT_KEPT_ON_THE_TASK,
  questionIn,
  questionText,
  stoppedForAPerson,
} from "./question.js";
import { cleanUntrusted } from "./quote.js";
import { createReporter } from "./reporter.js";
import { scrub } from "./scrub.js";
import { claimedTask } from "./__fixtures__/task.js";

vi.mock("./quote.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./quote.js")>();
  return { ...actual, cleanUntrusted: vi.fn(actual.cleanUntrusted) };
});

const ASKED = { text: "Which database?", reason: "It decides the schema", options: ["Postgres", "Mongo"], recommended: "Postgres" };
const BY_STEP: AskedByStep = { ...ASKED, optionsLeftOut: 0, step: "implement", stepName: "Implement", stepIndex: 1 };
const ENTRY = { key: "implement", name: "Implement" };
const result = (over: object) => ({ status: "completed" as const, summary: "", filesChanged: [], testsAdded: [], blockedReason: "", ...over });

describe("what a model asked", () => {
  it("is carried with the step that asked", () => {
    expect(stoppedForAPerson(result({ status: "needs_answer", question: ASKED }), ENTRY, 1)).toEqual({ kind: "asked", question: BY_STEP });
    expect(stoppedForAPerson(result({ status: "blocked", blockedReason: "no" }), ENTRY, 1)).toEqual({ kind: "blocked", reason: "no" });
    expect(stoppedForAPerson(result({ question: ASKED }), ENTRY, 1)).toBeNull();
  });

  it.each(["", " \n"])("is asked when the step says blocked because of %j and fills the question", (blockedReason) => {
    expect(stoppedForAPerson(result({ status: "blocked", blockedReason, question: ASKED }), ENTRY, 1)).toEqual({ kind: "asked", question: BY_STEP });
    expect(stoppedForAPerson(result({ status: "blocked", question: { text: "" } }), ENTRY, 1)).toEqual({ kind: "blocked", reason: "" });
  });

  it("keeps why a blocked step stopped under its question, each cleaned on its own", () => {
    const stopped = (text: string, blockedReason: string, status = "blocked") =>
      stoppedForAPerson(result({ status, blockedReason, question: { ...ASKED, text } }), ENTRY, 1);
    const why = "ci.yml:12 needs a new secret.";

    expect(stopped("May the workflow be changed?", ` ${why} `)).toEqual({ kind: "asked", question: { ...BY_STEP, text: `May the workflow be changed?\n\n${why}` } });
    expect(stopped("N/A", why)).toMatchObject({ question: { text: `N/A\n\n${why}` } });
    expect(stopped("Which?", "DB_PASSWORD=hunter2hunter2")).toMatchObject({ question: { text: expect.not.stringContaining("hunter2") } });
    expect(stopped("Which?", why, "needs_answer")).toMatchObject({ question: { text: "Which?" } });
  });

  it("cuts neither the question nor why it stopped away when both are long", () => {
    const textOf = (text: string, blockedReason: string) => {
      const stopped = stoppedForAPerson(result({ status: "blocked", blockedReason, question: { ...ASKED, text } }), ENTRY, 1);
      return stopped?.kind === "asked" ? stopped.question.text : "";
    };
    const both = textOf("ask ".repeat(1_000), "why ".repeat(1_000));

    expect(both.length).toBeLessThanOrEqual(MAX_TEXT_CHARS);
    expect(both).toMatch(/^ask .*…\n\nwhy .*…$/s);
    expect(both.split("\n\n")[1].length).toBeGreaterThan(MAX_REASON_CHARS - 10);
    expect(textOf("N/A", "w".repeat(900))).toBe(`N/A\n\n${"w".repeat(900)}`);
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

  it("holds no value a later line of an option or of the reason assigns to a secret's name", () => {
    const leak = "Use this\nDB_PASSWORD=hunter2";
    const asked = questionIn({ text: leak, reason: leak, options: ["Ask for it", leak], recommended: leak })!;

    expect(JSON.stringify(asked)).not.toContain("hunter2");
    expect(asked.options[1]).toBe("Use this DB_PASSWORD=[redacted]");
    expect(asked.recommended).toBe(asked.options[1]);
  });

  it("is not changed when it is scrubbed again, field by field", () => {
    const assigned = 'API_KEY="abc",';
    const long = (limit: number) => `${"a".repeat(limit - 14)}\nAPI_KEY="${"b".repeat(40)}", and more`;
    for (const asked of [
      questionIn({ text: assigned, reason: assigned, options: [assigned], recommended: assigned })!,
      questionIn({ text: long(MAX_TEXT_CHARS), reason: long(MAX_REASON_CHARS), options: [long(MAX_OPTION_CHARS)] })!,
    ]) {
      for (const part of [asked.text, asked.reason, ...asked.options, questionText(asked)]) expect(scrub(part)).toBe(part);
      expect(asked.text.length).toBeLessThanOrEqual(MAX_TEXT_CHARS);
    }
  });

  it("keeps the recommended option when it lists too many, and counts what it left out", () => {
    const asked = questionIn({ ...ASKED, options: ["a", "b", "c", "d", "e", "f"], recommended: "f" })!;

    expect(asked).toMatchObject({ options: ["a", "b", "c", "f"], recommended: "f", optionsLeftOut: 2 });
    expect(questionIn({ ...ASKED, options: ["a", "b", "c", "d", "e"], recommended: "b" })).toMatchObject({ options: ["a", "b", "c", "d"], optionsLeftOut: 1 });
  });

  it("counts as left out only what the limit dropped, not two that read the same once cut", () => {
    const long = "x".repeat(MAX_OPTION_CHARS);
    const asked = questionIn({ ...ASKED, options: [`${long}1`, `${long}2`, "b"] })!;

    expect(asked.options).toHaveLength(2);
    expect(asked.optionsLeftOut).toBe(0);
    expect(questionIn({ ...ASKED, options: Array.from({ length: 5_000 }, (_, n) => `option ${n}`) })?.optionsLeftOut).toBe(4_996);
  });

  it("cleans a runaway list a bounded number of times, and its recommended option once", () => {
    vi.mocked(cleanUntrusted).mockClear();
    const recommended = `R${"r".repeat(100_000)}`;
    questionIn({ ...ASKED, options: Array.from({ length: 5_000 }, (_, n) => `${n} ${"o".repeat(100_000)}`), recommended });

    const seen = vi.mocked(cleanUntrusted).mock.calls.map(([text]) => text);
    expect(seen.filter((text) => text.startsWith("R")).length).toBeLessThanOrEqual(10);
    expect(seen.length).toBeLessThan(1_000);
  });

  it("finds a key block however late it ends", () => {
    const key = `-----BEGIN PRIVATE KEY-----\n${"QUJD".repeat(10_000)}\n-----END PRIVATE KEY-----`;
    expect(questionIn({ ...ASKED, text: `${key}\nWhich one?` })?.text).not.toContain("QUJD");
  });

  it("recommends nothing that is not among the options", () => {
    expect(questionIn({ ...ASKED, recommended: "Oracle" })?.recommended).toBe("");
  });
});

describe("the question in a comment", () => {
  it("is shown as written, in a block it cannot close", () => {
    const text = "# Title\n[x](javascript:alert(1)) @anna\n````\n<!-- hidden -->";
    const shown = literally(text);

    expect(shown.split("\n")).toEqual(["`````question", ...text.split("\n"), "`````"]);
  });

  it("needs no scrolling to be read to its end", () => {
    const words = "every word of it ".repeat(40).trim();
    const token = "x".repeat(300);
    const body = literally(`${words}\n\n${token}`).split("\n").slice(1, -1);

    expect(Math.max(...body.map((line) => line.length))).toBeLessThanOrEqual(70);
    expect(body.join(" ").replace(/\s+/g, " ")).toContain(words);
    expect(body.join("")).toContain(token);
  });
});

const TASK = claimedTask();
const STATUSES = { approved: "ready", review: "checking", done: "shipped" };
const REQUEST = {
  kind: "question", taskId: TASK.taskId, runId: TASK.runId, question: "Which database?", reason: "It decides the schema",
  options: ["Postgres", "Mongo"], recommended: "Postgres", step: "implement", stepName: "Implement", stepIndex: 1,
  workKept: false,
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
    await reporter.asked(TASK, BY_STEP, "The worktree is kept.");

    expect(calls).toEqual(["comment", "question"]);
    expect(api.comment.mock.calls[0][2]).toBe(
      "The execution worker stopped: the agent needs an answer before it can finish.\n\n```question\nWhich database?\n\nWhy it matters: It decides the schema\n\nOptions:\n1. Postgres (recommended)\n2. Mongo\n```\n\nThe worktree is kept."
    );
    expect(api.comment.mock.calls[0][3]).toEqual({ repeatsQuestion: true });
    expect(api.askQuestion).toHaveBeenCalledWith(REQUEST);
    expect(outbox.pending()).toBe(0);
  });

  it("tells the board when this machine kept the work, also when it is told later (BP-1268)", async () => {
    const { api, reporter, outbox } = board(async () => {});
    api.askQuestion.mockRejectedValueOnce(new ApiError("down", 502, ""));
    await reporter.asked(TASK, { ...BY_STEP, workKept: true }, "");
    await outbox.flush(api);

    expect(api.askQuestion.mock.calls.map(([request]) => request)).toEqual([{ ...REQUEST, workKept: true }, { ...REQUEST, workKept: true }]);
  });

  it("still says a comment kept through a redeploy repeats the question", async () => {
    const { api, reporter, outbox } = board(async () => {});
    api.comment.mockRejectedValueOnce(new Error("down"));
    await reporter.asked(TASK, BY_STEP, "");
    expect(outbox.pending()).toBe(1);

    expect(await outbox.flush(api)).toMatchObject({ pending: 0, dropped: 0 });
    expect(api.comment.mock.calls.at(-1)![3]).toEqual({ repeatsQuestion: true });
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

  it("says only that the question above was not kept where its comment is there", async () => {
    const { api, reporter, outbox } = board(answers(412));
    await reporter.asked(TASK, BY_STEP, "");

    expect(api.comment.mock.calls.map(([, , body]) => body).slice(1)).toEqual([ABOVE_NOT_KEPT]);
    expect(outbox.pending()).toBe(0);
  });

  it("carries the whole question in the late comment when the first one did not get through", async () => {
    const { api, reporter } = board(answers(412));
    api.comment.mockRejectedValueOnce(new ApiError("down", 502, ""));
    await reporter.asked(TASK, BY_STEP, "");

    expect(api.comment).toHaveBeenCalledTimes(2);
    expect(api.comment.mock.calls[1][2]).toBe(`${NOT_KEPT_ON_THE_TASK}\n\n${literally(questionText(BY_STEP))}`);
  });

  it("lets a question go when the task itself is gone", async () => {
    const { api, reporter, outbox } = board(answers(412));
    api.comment.mockResolvedValueOnce(undefined).mockRejectedValue(new ApiError("gone", 404, ""));
    await reporter.asked(TASK, BY_STEP, "");

    expect(api.comment).toHaveBeenCalledTimes(2);
    expect(outbox.pending()).toBe(0);
  });

  it("lets people be told of the notice that a question was not kept, since no question tells them", async () => {
    const { api, reporter } = board(answers(412));
    await reporter.asked(TASK, BY_STEP, "");

    expect(api.comment.mock.calls.map((call) => call[3])).toEqual([{ repeatsQuestion: true }, undefined]);
  });

  it("says in the comment how many options were left out, and sends the board none of that", async () => {
    const { api, reporter } = board(async () => {});
    await reporter.asked(TASK, { ...BY_STEP, optionsLeftOut: 2 }, "The worktree is kept.");

    expect(api.comment.mock.calls[0][2]).toMatch(/```\n\nThe agent listed more options than a question holds, so 2 are left out\.\n\nThe worktree is kept\.$/);
    expect(api.askQuestion).toHaveBeenCalledWith(REQUEST);
  });

  it("leaves a question nobody has read yet as a comment of its own, and moves nothing", async () => {
    const { api, outbox } = board(answers(412));
    outbox.add({ kind: "question", projectId: TASK.projectId, taskId: TASK.taskId, runId: TASK.runId, review: "checking", question: BY_STEP, commented: false });
    api.comment.mockRejectedValueOnce(new ApiError("down", 502, ""));

    expect(await outbox.flush(api)).toMatchObject({ pending: 1, dropped: 0 });
    expect(await outbox.flush(api)).toEqual({ delivered: 1, pending: 0, dropped: 0 });
    expect(api.comment).toHaveBeenLastCalledWith(TASK.projectId, TASK.taskId, expect.stringContaining(NOT_KEPT_ON_THE_TASK));
    expect(api.comment.mock.calls.at(-1)?.[2]).toContain("Which database?");
    expect(api.setStatus).not.toHaveBeenCalled();
  });
});

describe("what becomes of the files", () => {
  it("is gone without a commit, and until the next run with one", () => {
    expect(filesAfterAQuestion({ keptAt: "", unpushed: "" })).toMatch(/^No files of this run are kept/);
    const kept = filesAfterAQuestion({ keptAt: "`/wt`", unpushed: "That is not pushed." });
    expect(kept).toMatch(/^That is not pushed\. It is only on the worker host, in `\/wt`\. The next run replaces it, so copy what you need first\.$/);
    expect(filesAfterAQuestion({ keptAt: "`/wt`", unpushed: "" })).toMatch(/^What the agent wrote after the last push is only/);
  });
});
