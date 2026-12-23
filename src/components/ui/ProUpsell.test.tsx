// @vitest-environment happy-dom
import { afterEach, describe, it, expect } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ProBadge, ProUpsell } from "./ProUpsell";

afterEach(cleanup);

describe("ProBadge", () => {
  it("shows Pro and tells a screen reader it is a Pro feature", () => {
    render(<ProBadge />);
    const badge = screen.getByText("Pro", { exact: false });
    expect(badge.textContent).toBe("Pro feature");
    expect(badge.querySelector(".sr-only")?.textContent).toBe(" feature");
    expect(badge.getAttribute("data-tone")).toBe("pro");
  });

  it("sits beside the title of an upsell", () => {
    render(<ProUpsell title="AI triage">Sorts new tasks.</ProUpsell>);
    expect(screen.getByTestId("pro-upsell").textContent).toContain("AI triagePro feature");
  });
});
