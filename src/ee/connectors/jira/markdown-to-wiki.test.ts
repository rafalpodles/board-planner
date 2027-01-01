import { describe, expect, it } from "vitest";
import { jiraWikiToMarkdown } from "@/lib/import/jira-wiki";
import { markdownToJiraWiki } from "./markdown-to-wiki";

describe("Markdown in Jira's markup", () => {
  it.each([
    ["## Steps", "h2. Steps"],
    ["**bold**, *italic* and ~~gone~~", "*bold*, _italic_ and -gone-"],
    ["__bold__ with _italic_", "*bold* with _italic_"],
    ["a * b * c, snake_case_name, 2*3*4", "a * b * c, snake_case_name, 2*3*4"],
    ["- one\n  - two\n    1. three\n- four", "* one\n** two\n**# three\n* four"],
    ["1. one\n2. two", "# one\n# two"],
    ["- [ ] open\n- [x] done", "* \\[ \\] open\n* \\[x\\] done"],
    ["[site](https://a.example/x_y_z) and <https://b.example>", "[site|https://a.example/x_y_z] and https://b.example"],
    ["`npm **run**` stays", "{{npm **run**}} stays"],
    ["> said\n> twice", "bq. said\nbq. twice"],
    ["---", "----"],
    ["| a | b |\n|---|:-:|\n| 1 | **2** |\nafter", "||a||b||\n|1|*2*|\nafter"],
    ["a macro {panel} and [~admin]", "a macro \\{panel\\} and \\[~admin\\]"],
    ["", ""],
    ["a \\{brace\\} and \\*no italics\\*, C:\\Users", "a \\{brace\\} and \\*no italics\\*, C:\\Users"],
    ["**run `npm i` now** and **[site](https://a.example)**", "*run {{npm i}} now* and *[site|https://a.example]*"],
    ["***both***", "*_both_*"],
  ])("%j", (markdown, wiki) => {
    expect(markdownToJiraWiki(markdown)).toBe(wiki);
  });

  it("leaves code as it is, and closes a block nobody closed", () => {
    expect(markdownToJiraWiki("```ts\nconst a = { b: **c** };\n# no heading\n```\n# Heading")).toBe(
      "{code:ts}\nconst a = { b: **c** };\n# no heading\n{code}\nh1. Heading"
    );
    expect(markdownToJiraWiki("```\nopen")).toBe("{code}\nopen\n{code}");
  });

  it("takes no longer over a line without end", () => {
    const started = performance.now();
    for (const piece of ["[", "**a ", "[a](", "`", "\\", "[~a", "{color:"]) jiraWikiToMarkdown(markdownToJiraWiki(piece.repeat(100_000 / piece.length)));
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("reads back as the same text", () => {
    const text = "## Steps\n\n- one **bold**\n- two\n\n[site](https://a.example)";
    expect(jiraWikiToMarkdown(markdownToJiraWiki(text))).toBe(text);
  });
});
