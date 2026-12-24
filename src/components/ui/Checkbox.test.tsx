// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Checkbox } from "./Checkbox";

afterEach(cleanup);

describe("Checkbox", () => {
  it("is a native checkbox named by its label and described by its hint, which is said once", () => {
    render(<Checkbox label="Hide Done" hint="Finished tasks stay out of the list." checked={false} onChange={() => {}} />);

    const box = screen.getByRole("checkbox", {
      name: "Hide Done",
      description: "Finished tasks stay out of the list.",
    }) as HTMLInputElement;
    expect(box.type).toBe("checkbox");
    expect(screen.queryByRole("checkbox", { name: /Finished tasks/ })).toBeNull();
  });

  it("toggles from a click on its label and hands the native event on", () => {
    const seen: boolean[] = [];
    const onChange = vi.fn((event: React.ChangeEvent<HTMLInputElement>) => seen.push(event.target.checked));
    render(<Checkbox label="Use my own settings" checked={false} onChange={onChange} />);

    fireEvent.click(screen.getByText("Use my own settings"));

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([true]);
  });

  it("stands alone in a grid cell, named by aria-label, with another hint as its description", () => {
    render(
      <>
        <p id="mail-off">No mail server.</p>
        <Checkbox aria-label="Somebody mentions you: E-mail" aria-describedby="mail-off" checked disabled onChange={() => {}} />
      </>,
    );

    const box = screen.getByRole("checkbox", {
      name: "Somebody mentions you: E-mail",
      description: "No mail server.",
    }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(box.disabled).toBe(true);
  });

  it("draws the box from tokens and keeps the input over it, grown to 44px below sm", () => {
    render(<Checkbox aria-label="Digest" checked onChange={() => {}} />);

    const input = screen.getByRole("checkbox", { name: "Digest" });
    expect(input.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["peer", "opacity-0", "absolute", "-inset-3.5", "sm:inset-0"]),
    );
    const drawn = input.nextElementSibling as HTMLElement;
    expect(drawn.getAttribute("aria-hidden")).toBe("true");
    expect(drawn.className.split(/\s+/)).toEqual(
      expect.arrayContaining([
        "rounded-tag",
        "border-text-muted",
        "bg-bg-input",
        "peer-checked:bg-primary-solid",
        "peer-focus-visible:outline-primary",
      ]),
    );
    const tick = drawn.nextElementSibling as Element;
    expect(tick.getAttribute("class")).toContain("peer-checked:opacity-100");
  });
});
