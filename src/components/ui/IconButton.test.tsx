// @vitest-environment happy-dom
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { X } from "lucide-react";
import { IconButton } from "./IconButton";

afterEach(cleanup);

const classes = () => screen.getByRole("button").className.split(/\s+/);

describe("IconButton", () => {
  it("is named by its required aria-label, not by its icon", () => {
    render(
      <IconButton aria-label="Close dialog">
        <X aria-hidden />
      </IconButton>
    );
    expect(screen.getByRole("button", { name: "Close dialog" })).toBeTruthy();

    // @ts-expect-error an icon-only button without a name does not compile
    const nameless = <IconButton />;
    expect(nameless).toBeTruthy();
  });

  it.each([
    ["xs", "sm:size-6"],
    ["sm", "sm:size-9"],
    ["md", "size-11"],
  ] as const)("size %s grows to 44px below sm by default", (size, pointer) => {
    render(<IconButton aria-label="Remove" size={size} />);
    expect(classes()).toEqual(expect.arrayContaining(["size-11", pointer]));
    expect(classes()).not.toContain("relative");
  });

  it("size lg is 56px at every width", () => {
    render(<IconButton aria-label="Open chat" size="lg" />);
    expect(classes()).toContain("size-14");
    expect(classes()).not.toContain("size-11");
  });

  it.each([
    ["xs", "size-6"],
    ["sm", "size-9"],
  ] as const)("size %s keeps its drawn size under an overlay and widens the hit area instead", (size, drawn) => {
    render(<IconButton aria-label="Remove" size={size} touchTarget="overlay" />);
    expect(classes()).toEqual(expect.arrayContaining([drawn, "relative", "after:size-11", "sm:after:hidden"]));
    expect(classes()).not.toContain("size-11");
  });

  it("stays 44px up to md beside a toolbar that turns there, by either way of reaching it", () => {
    const { rerender } = render(<IconButton aria-label="Refresh" compactFrom="md" />);
    expect(classes()).toEqual(expect.arrayContaining(["size-11", "md:size-9"]));
    expect(classes()).not.toContain("sm:size-9");

    rerender(<IconButton aria-label="Refresh" compactFrom="md" touchTarget="overlay" />);
    expect(classes()).toEqual(expect.arrayContaining(["size-9", "after:size-11", "md:after:hidden"]));
    expect(classes()).not.toContain("sm:after:hidden");
  });

  it("is a control-radius square, or round when asked", () => {
    const { rerender } = render(<IconButton aria-label="Send" />);
    expect(classes()).toContain("rounded-control");
    rerender(<IconButton aria-label="Send" round />);
    expect(classes()).toContain("rounded-full");
    expect(classes()).not.toContain("rounded-control");
  });

  it("carries the house focus ring", () => {
    render(<IconButton aria-label="Remove" />);
    // The colour is set at rest too, or transition-colors fades the ring in from the icon's grey
    expect(classes()).toEqual(expect.arrayContaining(["focus-ring", "outline-primary"]));
  });

  it("does not submit the form it stands in unless asked to", () => {
    const submitted = vi.fn((e: React.FormEvent) => e.preventDefault());
    render(
      <form onSubmit={submitted}>
        <IconButton aria-label="Remove" />
        <IconButton aria-label="Send" type="submit" />
      </form>
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(submitted).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(submitted).toHaveBeenCalledTimes(1);
  });

  it("takes no click while disabled", () => {
    const onClick = vi.fn();
    render(<IconButton aria-label="Remove" disabled onClick={onClick} />);
    fireEvent.click(screen.getByRole("button"));
    expect(onClick).not.toHaveBeenCalled();
  });

  it("stays focusable and clickable under aria-disabled, so its caller can say why it refused", () => {
    const onClick = vi.fn();
    render(<IconButton aria-label="Close dialog" aria-disabled onClick={onClick} />);
    const button = screen.getByRole("button") as HTMLButtonElement;
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("hands its ref and other props to the button", () => {
    const ref = createRef<HTMLButtonElement>();
    render(<IconButton ref={ref} aria-label="Remove" data-testid="remove" aria-expanded={false} />);
    expect(ref.current).toBe(screen.getByTestId("remove"));
    expect(ref.current?.getAttribute("aria-expanded")).toBe("false");
  });
});
