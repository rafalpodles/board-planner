// @vitest-environment happy-dom
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { FieldsStep } from "./FieldsStep";
import { initialState } from "./wizard-model";

afterEach(cleanup);

function Step() {
  const [state, setState] = useState(initialState);
  return <FieldsStep state={state} onChange={(patch) => setState((s) => ({ ...s, ...patch }))} />;
}

const modes = () => within(screen.getByRole("group", { name: "Categories to start with" }));
const removes = () => screen.queryAllByRole("button", { name: /^Remove / });

describe("FieldsStep", () => {
  it("marks the chosen mode, and only it", () => {
    render(<Step />);
    expect(modes().getByRole("button", { name: "Keep Defaults" }).getAttribute("aria-current")).toBe("true");

    fireEvent.click(modes().getByRole("button", { name: "Edit" }));
    expect(modes().getByRole("button", { name: "Edit" }).getAttribute("aria-current")).toBe("true");
    expect(modes().getByRole("button", { name: "Keep Defaults" }).hasAttribute("aria-current")).toBe(false);
  });

  it("offers a remove button per category while they are edited, and moves the focus to the field after one", () => {
    render(<Step />);
    expect(removes()).toHaveLength(0);

    fireEvent.click(modes().getByRole("button", { name: "Edit" }));
    const before = removes().length;
    expect(before).toBeGreaterThan(1);

    const first = removes()[0].getAttribute("aria-label")!;
    fireEvent.click(removes()[0]);
    expect(removes()).toHaveLength(before - 1);
    expect(screen.queryByRole("button", { name: first })).toBeNull();
    expect(document.activeElement?.id).toBe("wizard-add-categories");
  });
});
