// @vitest-environment happy-dom
import { afterEach, describe, it, expect } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { Tag } from "./Tag";

afterEach(cleanup);

describe("Tag", () => {
  it("is neutral metadata: badge radius, caption size, muted on the input surface", () => {
    render(<Tag>Relates (2)</Tag>);
    const tag = screen.getByText("Relates (2)");
    const classes = tag.className.split(/\s+/);
    for (const token of ["rounded-badge", "text-caption", "bg-bg-input", "text-text-muted"]) {
      expect(classes).toContain(token);
    }
    expect(classes).not.toContain("rounded-full");
    expect(tag.querySelector("[aria-hidden]")).toBeNull();
  });

  it("leads with a 6px dot in the colour it is given, hidden from a screen reader", () => {
    render(<Tag dot="var(--color-warning)">Blocked (1)</Tag>);
    const dot = screen.getByText("Blocked (1)").querySelector("[aria-hidden]") as HTMLElement;
    expect(dot.className).toContain("h-1.5");
    expect(dot.className).toContain("w-1.5");
    expect(dot.className).toContain("rounded-full");
    expect(dot.style.backgroundColor).toBe("var(--color-warning)");
    expect(screen.getByText("Blocked (1)").textContent).toBe("Blocked (1)");
  });

  it("takes a class and attributes from its caller", () => {
    render(<Tag className="max-w-full" title="Component: Billing">Billing</Tag>);
    const tag = screen.getByTitle("Component: Billing");
    expect(tag.className).toContain("max-w-full");
  });
});
