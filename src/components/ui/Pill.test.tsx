// @vitest-environment happy-dom
import { afterEach, describe, it, expect } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { Pill, type PillTone } from "./Pill";

afterEach(cleanup);

const pill = (text: string) => screen.getByText(text);

describe("Pill", () => {
  it("is a fully rounded 11px semibold label with a hairline border, neutral by default", () => {
    render(<Pill>Admin</Pill>);
    const label = pill("Admin");
    expect(label.getAttribute("data-tone")).toBe("neutral");
    for (const token of ["rounded-full", "text-caption", "font-semibold", "border", "border-border", "bg-bg-input", "text-text-muted"]) {
      expect(label.className.split(/\s+/)).toContain(token);
    }
  });

  it.each<[PillTone, string[]]>([
    ["on", ["text-success", "bg-success/10", "border-success/45"]],
    ["pro", ["text-primary-on-tint", "bg-primary/15", "border-primary/30"]],
    ["warning", ["text-warning", "bg-warning/10"]],
    ["danger", ["text-danger", "bg-danger/10"]],
    ["alert", ["bg-danger-solid", "text-on-solid"]],
  ])("paints the %s tone from the theme's tokens", (tone, tokens) => {
    render(<Pill tone={tone}>x</Pill>);
    const classes = pill("x").className.split(/\s+/);
    for (const token of tokens) expect(classes).toContain(token);
    expect(classes).toContain("rounded-full");
  });

  it("draws a counter borderless at 10px", () => {
    render(<Pill tone="count">12</Pill>);
    const classes = pill("12").className.split(/\s+/);
    expect(classes).toContain("text-micro");
    expect(classes).not.toContain("border");
    expect(classes).not.toContain("text-caption");
  });

  it("passes its own attributes through, and keeps its words for a screen reader", () => {
    render(
      <Pill tone="pro" title="A paid feature" data-testid="plan">
        Pro<span className="sr-only"> feature</span>
      </Pill>
    );
    const label = screen.getByTestId("plan");
    expect(label.getAttribute("title")).toBe("A paid feature");
    expect(label.textContent).toBe("Pro feature");
  });
});
