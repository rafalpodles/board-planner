import { describe, it, expect } from "vitest";
import { categoryAccent, defaultCategoryColor } from "./category-colors";

describe("one colour per category (BP-1205)", () => {
  it("takes the project's stored colour first", () => {
    expect(categoryAccent([{ _id: "1", name: "idea", color: "#14b8a6" }], "idea")).toBe("#14b8a6");
  });

  it("falls back to the project default, which paints idea violet", () => {
    expect(categoryAccent([], "idea")).toBe("#8b5cf6");
    expect(categoryAccent(undefined, "bug")).toBe("#ef4444");
    expect(defaultCategoryColor("idea")).toBe("#8b5cf6");
  });

  it("draws a category nobody coloured in the muted text colour", () => {
    expect(categoryAccent([], "spike")).toBe("var(--color-text-muted)");
    expect(defaultCategoryColor(undefined)).toBeUndefined();
  });
});
