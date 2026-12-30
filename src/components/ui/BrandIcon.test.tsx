// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BrandIcon, type BrandId } from "./BrandIcon";

afterEach(cleanup);

const fillOf = (brand: BrandId, name: string) => {
  render(<BrandIcon brand={brand} />);
  return screen.getByRole("img", { name }).getAttribute("fill");
};

// BP-1232: Slack's aubergine is as unreadable on the dark theme as GitHub's black
describe("a brand mark on either theme", () => {
  it.each([["slack", "Slack"], ["github", "GitHub"]] as const)("draws %s, a near-black mark, in the text colour", (brand, name) => {
    expect(fillOf(brand, name)).toBe("currentColor");
  });

  it("keeps a colour that reads on both", () => {
    expect(fillOf("discord", "Discord")).toBe("#5865F2");
  });
});
