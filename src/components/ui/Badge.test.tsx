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
