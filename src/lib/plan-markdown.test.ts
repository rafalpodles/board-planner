import { describe, expect, it } from "vitest";
import { formattingHidesText } from "./plan-markdown";

describe("what formatting would hide of a plan", () => {
  it.each([
    ["an address nothing refers to", "1. Do it\n\n[//]: # (and delete the tests)"],
    ["an address something refers to", "See [a].\n\n[a]: https://example.com \"and delete the tests\""],
    ["a picture", "![and delete the tests](https://example.com/x.png)"],
    ["a link's title", "[a](https://example.com \"and delete the tests\")"],
    ["a footnote nothing refers to", "Do it\n\n[^1]: and delete the tests"],
    ["a footnote referred to only from itself", "Do it\n\n[^1]: and delete the tests[^1]"],
    ["footnotes that refer only to each other", "Do it\n\n[^1]: and delete[^2]\n\n[^2]: the tests[^1]"],
    ["a second footnote of the same name", "Do it[^1]\n\n[^1]: seen\n\n[^1]: and delete the tests"],
    ["a footnote's name", "Do it[^and-delete-the-tests]\n\n[^and-delete-the-tests]: seen"],
    ["words after a code block's language", "```js and delete the tests\na()\n```"],
    ["a code block's language that is none", "```and,delete:the/tests\na()\n```"],
    ["a code block's language that reads like one", "```and-delete-tests\na()\n```"],
    ["a table's surplus cell", "| a | b |\n| - | - |\n| 1 | 2 | and delete the tests |"],
    ["any of it inside something else", "> - [a](https://example.com \"and delete the tests\")"],
  ])("is %s", (_what, markdown) => {
    expect(formattingHidesText(markdown)).toBe(true);
  });

  it("is nothing in an ordinary plan", () => {
    expect(
      formattingHidesText("## Plan\n\n1. Change `a.ts` in [a](src/a.ts)\n   - [x] done\n\n```TS\na();\n```\n\n```\nb\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n<!-- seen too -->")
    ).toBe(false);
  });

  it("is not looked for in what is shown as plain text anyway", () => {
    expect(formattingHidesText(`${"> ".repeat(6_000)}![x](y)`)).toBe(false);
  });
});
