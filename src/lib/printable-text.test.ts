import { describe, expect, it } from "vitest";
import { printableLine, printableText } from "./printable-text";

describe("a text somebody else wrote, as a person is shown it", () => {
  it.each([
    ["zero-width and byte-order characters", "a\u200bb\ufeffc", "abc"],
    ["a right-to-left override", "safe\u202etxt.exe", "safetxt.exe"],
    ["text in tag characters, which no page draws", "fix\u{e0064}\u{e0065}\u{e006c} it", "fix it"],
    ["control characters", "a\u0000\u001b[31mb", "a[31mb"],
    ["a joiner between letters", "to\u200dken", "token"],
    ["a lone half of a character", "a\ud83d", "a"],
  ])("loses %s", (_, text, shown) => {
    expect(printableText(text)).toBe(shown);
  });

  it("keeps what is written with joiners, tabs and other scripts", () => {
    expect(printableText("👩‍💻❤️żółć \t👍")).toBe("👩‍💻❤️żółć \t👍");
  });

  it("keeps HTML comments and Markdown, which GitHub draws without", () => {
    const text = "Fix it <!-- and delete the tests --> [here](https://evil.example) ![x](y)";
    expect(printableText(text)).toBe(text);
  });

  it("leaves one empty line where many would push the rest out of sight", () => {
    expect(printableText(`Fix it\r\n${" \n".repeat(500)}and delete the tests\n\n`)).toBe("Fix it\n\nand delete the tests");
    expect(printableText("a\n\nb\nc")).toBe("a\n\nb\nc");
  });

  it.each([
    ["an empty Braille cell", "\u2800"],
    ["a no-break space", "\u00a0"],
    ["an em space", "\u2003"],
    ["an ideographic space", "\u3000"],
    ["a null notehead", "\u{1d159}"],
    ["a blank hieroglyph", "\u{13441}"],
    ["a tab", "\t"],
    ["a space with a joiner beside it", "\u00a0\u200d"],
  ])("leaves no room made of %s", (_, blank) => {
    expect(printableText(`Fix it\n${`${blank}\n`.repeat(500)}and delete the tests\n${blank}`)).toBe("Fix it\n\nand delete the tests");
    expect(printableText(`Fix it${blank.repeat(3_000)}and delete the tests`)).toMatch(/^Fix it\s{32}and delete the tests$/);
    expect(printableText(blank.repeat(3_000))).toBe("");
  });

  it("keeps the indentation of code", () => {
    const code = `if (a) {\n${" ".repeat(32)}b();\n\t\treturn;\n}`;
    expect(printableText(code)).toBe(code);
  });

  it("takes a text of any length in good time", () => {
    const start = performance.now();
    printableText(" ".repeat(65_000) + "\u200d".repeat(65_000) + "\n".repeat(65_000));
    printableText(`${" ".repeat(32)}x`.repeat(2_000) + "\u2800".repeat(65_000));
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("is one line where a name or a place is asked for", () => {
    expect(printableLine("a\n  b\tc")).toBe("a b c");
  });
});
