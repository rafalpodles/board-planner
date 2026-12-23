// @vitest-environment happy-dom
import { afterEach, describe, it, expect } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { Badge } from "./Badge";

afterEach(cleanup);

describe("Badge", () => {
  it("tints a theme accent at full strength, and pulls a project colour toward the text", () => {
    render(
      <>
        <Badge accent="var(--color-primary)">Active</Badge>
        <Badge color="#facc15">Custom</Badge>
      </>
    );
    const theme = screen.getByText("Active");
    const custom = screen.getByText("Custom");
    expect(theme.className.split(/\s+/)).toContain("chip");
    expect(theme.className.split(/\s+/)).not.toContain("chip-custom");
    expect(theme.style.getPropertyValue("--chip")).toBe("var(--color-primary)");
    expect(custom.className.split(/\s+/)).toContain("chip-custom");
  });

  it("is neutral with no accent, and carries a test id", () => {
    render(<Badge data-testid="sprint-status">Planned</Badge>);
    const badge = screen.getByTestId("sprint-status");
    expect(badge.className).toContain("bg-bg-input");
    expect(badge.className).not.toContain("chip");
  });
});

describe("Badge colours (BP-1205)", () => {
  it("lets a project's own colour win and draws it through .chip-custom", () => {
    render(<Badge variant="category" value="idea" color="#14b8a6">idea</Badge>);
    const badge = screen.getByText("idea");
    expect(badge.style.getPropertyValue("--chip")).toBe("#14b8a6");
    expect(badge.className).toMatch(/\bchip-custom\b/);
  });

  it("falls back to the default category colour, still as a swatch rather than as text", () => {
    render(<Badge variant="category" value="idea">idea</Badge>);
    const badge = screen.getByText("idea");
    expect(badge.style.getPropertyValue("--chip")).toBe("#8b5cf6");
    expect(badge.className).toMatch(/\bchip-custom\b/);
  });

  it("draws a category with no colour anywhere as a neutral badge", () => {
    render(<Badge variant="category" value="spike">spike</Badge>);
    const badge = screen.getByText("spike");
    expect(badge.style.getPropertyValue("--chip")).toBe("");
    expect(badge.className).toMatch(/bg-bg-input/);
  });

  it("keeps the theme-tuned token for a built-in status, without .chip-custom", () => {
    render(<Badge variant="status" value="done">Done</Badge>);
    const badge = screen.getByText("Done");
    expect(badge.style.getPropertyValue("--chip")).toBe("var(--color-status-done)");
    expect(badge.className).not.toMatch(/chip-custom/);
  });
});
