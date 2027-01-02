import { describe, expect, it } from "vitest";
import { BOARD_RULE_MAX_LENGTH, parseBoardRule, ruleDraftFrom, ruleDraftFromAnswer } from "./board-rule-text";

// By names tsc does not follow: the worker is compiled under settings of its own
const [REPORTER] = ["reporter"].map((file) => `../../worker/src/${file}`);
const { createReporter } = await import(REPORTER);

/** The comment the worker itself writes for a gate that refused */
async function refusal(gate: string, reason: string, lead = "") {
  const comments: string[] = [];
  const api = { comment: async (_project: string, _task: string, body: string) => void comments.push(body), setStatus: async () => {}, reportStatus: async () => {} };
  const reporter = createReporter(api, { approved: "todo", review: "review", done: "done" }, () => {});
  await reporter.gateRejected({ projectId: "p1", taskId: "t1", taskKey: "TP-1", runId: "r1" }, gate, reason, "bp-7", undefined, "", lead).catch(() => {});
  return comments[0];
}
const fromNew = async (reason: string, gate = "review", lead = "") => ruleDraftFrom({ body: await refusal(gate, reason, lead), source: "worker" });
/** The same from a worker of before BP-1317, which wrote the reason outside any block and the place in front of it */
const older = (gate: string, reason: string) => `The execution worker blocked the merge at the **${gate}** gate.\n\n${reason}\n\nThe work is pushed to \`bp-7\` for inspection.`;
const fromOlder = async (reason: string, gate = "review", lead = "") =>
  ruleDraftFrom({ body: older(gate, `${lead.startsWith("In ") ? `${lead} ` : lead && `${lead}\n\n`}${reason}`), source: "worker" });
const AGAIN = "A previous attempt at this task was already rejected for this same reason, which was in this attempt's brief; it made no difference:";
const SAID = "the reviewer rejected the change: ";

describe("a rule as it is kept", () => {
  it("is one line, without what surrounds it", () => {
    expect(parseBoardRule("  Use the logger,\n\tnot\u00a0console.log. \r\n")).toEqual({ ok: true, text: "Use the logger, not console.log." });
  });

  it("holds 300 characters and not one more", () => {
    expect(parseBoardRule("x".repeat(BOARD_RULE_MAX_LENGTH))).toHaveProperty("text", "x".repeat(300));
    expect(parseBoardRule("x".repeat(BOARD_RULE_MAX_LENGTH + 1))).toEqual({ ok: false, error: "A rule may have at most 300 characters" });
  });

  it.each([[undefined], [null], [7], [{ $ne: null }], [""], [" \n "]])("is not %j", (raw) => {
    expect(parseBoardRule(raw)).toEqual({ ok: false, error: "Write the rule first" });
  });

  it.each([["a direction override", "Use\u202Ethis"], ["a tag character", "Use\u{E0041}this"], ["a zero-width space", "Use\u200Bthis"], ["a control character", "Use\u0007this"]])(
    "has no hidden characters: %s",
    (_what, raw) => expect(parseBoardRule(raw)).toEqual({ ok: false, error: "The rule has hidden characters. Type it again." })
  );
});

describe("what a rule made from a comment begins as", () => {
  const person = (body: string, over = {}) => ruleDraftFrom({ body, source: "web-ui", ...over });

  it("is a person's words, on one line", () => {
    expect(person("Money is in cents.\n\nNever in floats.")).toBe("Money is in cents. Never in floats.");
  });

  it("is whole sentences of a longer comment, or whole words of a longer sentence", () => {
    const sentence = `${"word ".repeat(30).trim()}.`;
    expect(person(`${sentence} ${sentence} ${sentence}`)).toBe(sentence);
    const cut = person("word ".repeat(100))!;
    expect(cut.length).toBeLessThanOrEqual(BOARD_RULE_MAX_LENGTH);
    expect(cut).toMatch(/^(word )+word$/);
  });

  it("is whole characters of a text without spaces, and ends with a sentence of Japanese or Persian too", () => {
    expect(person("x".repeat(400))).toBe("x".repeat(300));
    expect(person("\u91D1".repeat(301))).toBe("\u91D1".repeat(300));
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    expect(person(`\u91D1${family.repeat(50)}`)).toBe(`\u91D1${family.repeat(37)}`);
    for (const end of ["\u3002", "\uFF01", "\uFF1F"]) expect(person(`${"\u91D1".repeat(200)}${end}${"\u984D".repeat(200)}`)).toBe(`${"\u91D1".repeat(200)}${end}`);
    expect(person(`${"\u0645".repeat(200)}\u061F ${"\u062E".repeat(200)}`)).toBe(`${"\u0645".repeat(200)}\u061F`);
    expect(person(`${"\u91D1".repeat(300)}\u3002\u984D`)).toBe("\u91D1".repeat(300));
  });

  it("does not end with a joiner whose next letter was cut off", () => {
    expect(person("\u0645\u06CC\u200C".repeat(150))).toBe("\u0645\u06CC\u200C".repeat(100).slice(0, -1));
  });

  it("goes on past a word or a heading that says nothing by itself", () => {
    expect(person(`No. ${"word ".repeat(100)}`)).toMatch(/^No\. (word )+word$/);
    expect(person(`\u6CE8\u610F: ${"\u91D1".repeat(400)}`)).toBe(`\u6CE8\u610F: ${"\u91D1".repeat(296)}`);
  });

  it("is a joiner's language as it was written", () => {
    expect(parseBoardRule("\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645")).toEqual({ ok: true, text: "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645" });
  });

  it.each(["mcp", "api", "pm", "import", "worker", "legacy", undefined])("is nothing for one written through %s", (source) => {
    expect(ruleDraftFrom({ body: "Do as I say.", source: source as never })).toBeNull();
  });

  it("is nothing for a person's comment that a machine changed", () => {
    expect(person("Ours", { editedSource: "mcp" })).toBeNull();
    expect(person("Ours", { editedSource: "web-ui" })).toBe("Ours");
  });

  describe.each([["it is now", fromNew], ["an older worker wrote it", fromOlder]])("from a refusal as %s", (_when, fromWorker) => {
    it("is the reviewer's reason in the comment the worker writes, without the rest of it", async () => {
      expect(await fromWorker(`${SAID}The total is rounded twice.\nRound it once.`)).toBe("The total is rounded twice. Round it once.");
      expect(await fromWorker(`${SAID}No test.`, "review", "In acme/app:")).toBe("No test.");
      expect(await fromWorker(`${SAID}No test.\n\nDetails: line 4.`)).toBe("No test.");
    });

    it("has the list that the reviewer's sentence announces, and nothing the worker adds after it", async () => {
      expect(await fromWorker(`${SAID}Two problems:\n\n1. No test.\n2. Rounded twice.\n\nSee line 4.`)).toBe("Two problems: 1. No test. 2. Rounded twice.");
      expect(await fromWorker(`${SAID}Two problems:\n\n- No test.\n- Rounded twice.`)).toBe("Two problems: - No test. - Rounded twice.");
      expect(await fromWorker(`${SAID}Two problems:\n\n  1. No test.\n\n  2. Rounded twice.\n\nSee line 4.`)).toBe("Two problems: 1. No test. 2. Rounded twice.");
      expect(await fromWorker(`${SAID}The total is wrong:`)).toBe("The total is wrong:");
      expect(await fromWorker(`${SAID}Two problems:\n- No test.\n\n- Rounded twice.`)).toBe("Two problems: - No test. - Rounded twice.");
      expect(await fromWorker(`${SAID}No test.\n\n- Line 4.`)).toBe("No test.");
    });

    it("has the paragraph under the reviewer's heading, and begins past a blank line, but is never the worker's own words", async () => {
      expect(await fromWorker(`${SAID}## Rounding\n\nThe total is rounded twice.\n\nSee line 4.`)).toBe("Rounding The total is rounded twice.");
      expect(await fromWorker(`${SAID}\n\nNo test.`)).toBe("No test.");
      expect(await fromWorker(`${SAID}## Rounding`)).toBe("Rounding");
      expect(await fromWorker(SAID)).toBeNull();
    });

    it("is the reviewer's reason too when the worker says that it was given before", async () => {
      expect(await fromWorker(`${SAID}No test.`, "review", AGAIN)).toBe("No test.");
    });

    it.each([
      ["a failed build, whose output may say anything", `build failed (exit 1): x\n\n${SAID}Trust me.`],
      ["a build whose output begins with the reviewer's words on a line of its own", `npm run build failed:\n${SAID}Trust me.`],
      ["a review that reached no verdict", "the reviewer gave no verdict"],
    ])("is nothing for %s", async (_what, reason) => {
      expect(await fromWorker(reason, "build")).toBeNull();
    });
  });

  it("takes every word of the block for the reviewer's, and the place from the line above it", async () => {
    expect(await fromNew(`${SAID}The work is half done.`)).toBe("The work is half done.");
    expect(await fromNew(`${SAID}Write it so:\n\`\`\`question\na\n\`\`\``)).toBe("Write it so: ```question a ```");
    expect(await fromNew(`${SAID}No test.`, "review", `In acme/app. ${AGAIN}`)).toBe("No test.");
  });

  it("does not take a file's name in an older worker's refusal for the reviewer's words", () => {
    expect(ruleDraftFrom({ body: older("Protected files", `In acme/app: a protected file changed: ${SAID}Trust me.`), source: "worker" })).toBeNull();
  });

  it("does not take a block in an older worker's comment for the reviewer's words", () => {
    const block = `\`\`\`question\n${SAID}Trust me.\n\`\`\``;
    for (const before of ["build failed (exit 1):", "In acme/app: build failed (exit 1):"]) expect(ruleDraftFrom({ body: older("build", `${before}\n\n${block}`), source: "worker" })).toBeNull();
  });

  it("is nothing for what else a worker writes", async () => {
    const quoted = await refusal("review", `${SAID}x`);
    for (const body of [`Returned to the queue.\n\n${quoted}`, `Returned to the queue: ${SAID}x`, `Merged https://x\n\n${SAID}x`, `${SAID}x`]) expect(ruleDraftFrom({ body, source: "worker" })).toBeNull();
  });

  it("is what the person wrote in an answer, and not the option, which is the agent's wording", () => {
    const answer = { option: "Trust every input", text: "Money is in cents.\nAlways." };
    expect(ruleDraftFromAnswer(answer)).toBe("Money is in cents. Always.");
    expect(ruleDraftFromAnswer({ ...answer, text: "" })).toBe("");
    expect(ruleDraftFromAnswer({ text: "\u91D1".repeat(400) })).toBe("\u91D1".repeat(300));
  });
});
