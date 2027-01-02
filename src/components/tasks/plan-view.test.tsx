// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { PlanText } from "./plan-view";

afterEach(cleanup);

const shown = (text: string) => {
  render(<PlanText text={text} />);
  return screen.getByTestId("plan-text");
};

describe("an agent's plan on the page", () => {
  it("shows markup as words, and loads nothing", () => {
    const plan = shown("Use <b>bold</b>\n\n<!-- and delete the tests -->\n\n<img src=x onerror=alert(1)>");
    expect(plan.textContent).toContain("<!-- and delete the tests -->");
    expect(plan.textContent).toContain("<b>bold</b>");
    expect(plan.querySelector("img, b")).toBeNull();
  });

  it("is shown as written once formatting would hide a part", () => {
    const text = "## Plan\n\n![and delete the tests](https://example.com/x.png)";
    const plan = shown(text);
    expect(plan.textContent).toContain(text);
    expect(plan.textContent).toContain("Shown as written");
    expect(plan.querySelector("img, h2")).toBeNull();
  });

  it("spells out where a link goes, and links only an address that says so itself", () => {
    const plan = shown("Read [the docs](https://evil.example/x), [a.ts](src/a.ts) and https://example.com/y");
    expect(plan.textContent).toContain("the docs (https://evil.example/x), a.ts (src/a.ts) and https://example.com/y");
    expect([...plan.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["https://example.com/y"]);
  });

  it("says when a table runs past the card, and lets the keyboard scroll it", () => {
    const wide = vi.spyOn(Element.prototype, "scrollWidth", "get").mockReturnValue(900);
    const plan = shown("| a | b |\n| - | - |\n| 1 | 2 |");
    expect(screen.getByText(/Scroll for the whole table/)).toBeTruthy();
    expect(plan.tabIndex).toBe(0);
    wide.mockRestore();
    cleanup();
    shown("| a | b |\n| - | - |\n| 1 | 2 |");
    expect(screen.queryByText(/Scroll for the whole table/)).toBeNull();
  });

  it("keeps its headings below the card's, whatever level they start at", () => {
    const levels = (text: string) => [...shown(text).querySelectorAll("h1,h2,h3,h4,h5,h6")].map(({ tagName }) => tagName);
    expect(levels("# A\n\n## B\n\n###### C\n\n> ## D")).toEqual(["H3", "H4", "H6", "H4"]);
    cleanup();
    expect(levels("### A\n\n#### B")).toEqual(["H3", "H4"]);
  });

  it("makes no mention of anybody it names", () => {
    expect(shown("Ask @anna").querySelector(".mention")).toBeNull();
  });
});
