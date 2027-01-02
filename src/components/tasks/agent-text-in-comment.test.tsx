// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MarkdownContent } from "@/components/ui/MarkdownContent";

// By names tsc does not follow: the worker is compiled under settings of its own
const [REPORTER, QUOTE, SCRUB, REPAIR, RED_ON_BASE] = ["reporter", "quote", "scrub", "repair", "red-on-base"].map((file) => `../../../worker/src/${file}`);
const { createReporter } = await import(REPORTER);
const { quoteUntrusted } = await import(QUOTE);
const { scrub } = await import(SCRUB);
const { inItsWords, unrepaired } = await import(REPAIR);
const { besideRefusal } = await import(RED_ON_BASE);

const RECORD_CHARS = 2_000;
const TASK = { projectId: "p1", taskId: "t1", taskKey: "TP-1", runId: "r1" };
const CUT = `P [truncated to ${RECORD_CHARS} characters]`;
const PEOPLE = [{ username: "ann", fullName: "Ann Lee" }];

/** What the next run is given of it: the run's record, quoted for the agent. */
const nextRunReads = (text: string): string =>
  quoteUntrusted(scrub(text).slice(0, RECORD_CHARS), { limit: 4_000, keep: "start" }).split("\n").slice(1, -1).join("\n");

async function commentOn(end: "blocked" | "gateRejected", text: string): Promise<string> {
  const bodies: string[] = [];
  const api = { comment: async (_project: string, _task: string, body: string) => void bodies.push(body), setStatus: async () => {} };
  const reporter = createReporter(api, { approved: "todo", review: "review", done: "done" }, () => {});
  await (end === "blocked" ? reporter.blocked(TASK, text, "Kept at `/wt`.") : reporter.gateRejected(TASK, "review", text, "bp-1/worker", "", "Kept at `/wt`.", "In **web**:"));
  return bodies[0];
}

const AROUND = {
  blocked: ["The execution worker stopped: the agent reported it could not finish.", "Kept at /wt."],
  gateRejected: ["The execution worker blocked the merge at the review gate.", "In web:", "Kept at /wt.", "The work is pushed to bp-1/worker for inspection."],
};

function shown(body: string) {
  const { container } = render(<MarkdownContent mentions={PEOPLE} scope={{ key: "TP", formerKeys: [] }} quotesInBlocks>{body}</MarkdownContent>);
  const blocks = [...container.querySelectorAll("pre > code.language-question")].map((code) => code.textContent?.replace(/\n$/, ""));
  const around = [...container.children].filter((child) => child.tagName !== "PRE");
  const result = { blocks, around: around.map((child) => `${child.tagName} ${child.textContent}`), drawn: container.querySelectorAll("a, img, h1, h2, li, table, hr, blockquote, .mention").length };
  cleanup();
  return result;
}

afterEach(cleanup);

const WRITTEN: [string, string][] = [
  ["a question with a list and a file name", "Which database?\n\n1. Postgres\n2. Mongo\n   - see `db/schema.sql`\n\n* or __neither__"],
  ["fences of both kinds", "a\n```\n## b\n~~~\n`````\nc\n``````question\nd"],
  ["a long run of backticks", `a\n${"`".repeat(900)}\n# b`],
  ["HTML, links, pictures and a comment", "<b>x</b> <!-- y\n[z](https://example.com) ![p](https://example.com/p.png)\n</code></pre>\n-->"],
  ["line breaks of every kind", "a\r```\r# b\r\n```\r\nc\u2028```\u2029# d\u0085e"],
  ["characters that do not show", "pay\u202eload a\u200bb \u2066c\u2069 \u0007d\u001b[31me \u{e0041}f"],
  ["tables, quotes, rules and indentation", "    a\n\n> b\n\n| c | d |\n|---|---|\n| e | f |\n\n---\n\ng\n==="],
  ["a name, a task and an address", "@ann see TP-7 at https://example.com/x"],
  ["a backslash and entities", "a \\` b &lt;c&gt; &#96;&#96;&#96;\n\\```\nd\\"],
  ["what the parser would take long to follow outside a block", `the suite printed\n${">".repeat(40)}\n${"- ".repeat(41)}\n@ann look`],
  ["more than the record holds, with characters nobody is shown", `   ${"a line of it\r\n".repeat(150)}${"word ".repeat(40)}`],
  ["more than the record holds", `${"a line of it\n".repeat(153)}twelve chars\u{1f600}`],
];

describe.each(["blocked", "gateRejected"] as const)("the text of an agent in the comment of a run that ended %s", (end) => {
  it.each(WRITTEN)("is what the next run reads, and nothing but text: %s", async (_what, text) => {
    const { blocks, around, drawn } = shown(await commentOn(end, text));

    expect(blocks).toEqual([nextRunReads(text)]);
    expect(around.filter((line) => line !== CUT)).toEqual(AROUND[end].map((line) => `P ${line}`));
    expect(around.includes(CUT)).toBe(text.length > RECORD_CHARS);
    expect(drawn).toBe(0);
  });

  it("is so for any mix of what Markdown gives a meaning", async () => {
    const parts = ["`", "```", "~~~", "\n", "\n\n", "\r", " ", "    ", "\t", "#", ">", "- ", "1. ", "<pre>", "</pre>", "<!--", "]", "[a](b)", "\\", "question", "x", "\u200d", "\u202e", "|", "---", "*"];
    let seed = 1317;
    const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    for (let round = 0; round < 300; round++) {
      const text = Array.from({ length: 1 + next(30) }, () => parts[next(parts.length)]).join("");
      const read = nextRunReads(text);
      const { blocks, around } = shown(await commentOn(end, text));
      expect(blocks, JSON.stringify(text)).toEqual(read ? [read] : []);
      expect(around, JSON.stringify(text)).toEqual(AROUND[end].map((line) => `P ${line}`));
    }
  });
});

describe("an agent's answer to a refusal, in the comment on that refusal", () => {
  const ONLY_WITH_CHANGE = { kind: "only-with-change", newlyRed: ['a "quoted" test'], alreadyRed: ["b"] };

  it.each(['it holds "access_token": "', "KEY=", "-----BEGIN PRIVATE KEY-----", `${"- ".repeat(41)}\n@ann`])("stays in its block whatever it ends with: %s", async (answer) => {
    const bodies: string[] = [];
    const api = { comment: async (_project: string, _task: string, body: string) => void bodies.push(body), setStatus: async () => {} };
    const beside = [unrepaired([], "and it answered", inItsWords(answer)), besideRefusal(ONLY_WITH_CHANGE)].join("\n\n");
    await createReporter(api, { approved: "todo", review: "review", done: "done" }, () => {}).gateRejected(TASK, "tests", "2 failed", "bp-1/worker", "", beside);

    const { blocks, around } = shown(bodies[0]);
    expect(blocks).toEqual(["2 failed", inItsWords(answer).split("\n").slice(1, -1).join("\n")]);
    expect(around.at(-1)).toBe("P The work is pushed to bp-1/worker for inspection.");
    expect(around).toContain('UL \na "quoted" test\n');
  });
});
