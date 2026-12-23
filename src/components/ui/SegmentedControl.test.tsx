// @vitest-environment happy-dom
import { describe, it, expect, afterEach } from "vitest";
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SegmentedControl } from "./SegmentedControl";

afterEach(cleanup);

function Harness() {
  const [mode, setMode] = useState<"board" | "list">("board");
  return (
    <SegmentedControl
      label="Layout"
      value={mode}
      onChange={setMode}
      options={[
        { value: "board", label: "Board" },
        { value: "list", label: "List" },
      ]}
    />
  );
}

const segment = (name: string) => screen.getByRole("button", { name });

describe("SegmentedControl", () => {
  it("is a named group of buttons", () => {
    render(<Harness />);

    const group = screen.getByRole("group", { name: "Layout" });
    expect(group.querySelectorAll("button")).toHaveLength(2);
  });

  it("marks the current segment, and only it, with aria-current", () => {
    render(<Harness />);

    expect(segment("Board").getAttribute("aria-current")).toBe("true");
    expect(segment("List").hasAttribute("aria-current")).toBe(false);

    fireEvent.click(segment("List"));
    expect(segment("List").getAttribute("aria-current")).toBe("true");
    expect(segment("Board").hasAttribute("aria-current")).toBe(false);
  });

  it("leaves every segment in the tab order as a native button, so Enter and Space choose it", () => {
    render(<Harness />);

    for (const name of ["Board", "List"]) {
      const b = segment(name);
      expect(b.tagName).toBe("BUTTON");
      expect(b.getAttribute("type")).toBe("button");
      expect(b.tabIndex).toBe(0);
    }
  });

  it("keeps the current segment's look apart from the track", () => {
    render(<Harness />);

    const group = screen.getByRole("group", { name: "Layout" });
    expect(group.className).toContain("bg-bg-input");
    expect(segment("Board").className).toContain("bg-bg-card");
    expect(segment("List").className).not.toContain("bg-bg-card");
  });
});
