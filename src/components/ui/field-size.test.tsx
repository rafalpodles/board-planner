// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { Input } from "./Input";
import { Select } from "./Select";
import { Textarea } from "./Textarea";

afterEach(cleanup);

describe("the size of a field", () => {
  it.each([
    ["Input", (size?: "sm" | "md") => <Input aria-label="Field" size={size} />],
    ["Select", (size?: "sm" | "md") => <Select aria-label="Field" size={size} options={[]} />],
  ] as const)("%s is 44px by default, and 36px to a pointer when small", (_, field) => {
    const { rerender } = render(field());
    const classes = () => screen.getByLabelText("Field").className.split(/\s+/);
    expect(classes()).toContain("min-h-11");
    expect(classes()).not.toContain("sm:min-h-9");

    rerender(field("sm"));
    expect(classes()).toEqual(expect.arrayContaining(["min-h-11", "sm:min-h-9"]));
    expect(screen.getByLabelText("Field").hasAttribute("size")).toBe(false);
  });

  it.each([
    ["Input", (wrapper?: string) => <Input aria-label="Field" wrapperClassName={wrapper} />],
    ["Select", (wrapper?: string) => <Select aria-label="Field" wrapperClassName={wrapper} options={[]} />],
    ["Textarea", (wrapper?: string) => <Textarea aria-label="Field" wrapperClassName={wrapper} />],
  ] as const)("%s fills its parent unless its wrapper is given a width of its own", (_, field) => {
    const { container, rerender } = render(field());
    expect((container.firstElementChild as HTMLElement).className).toBe("w-full");

    rerender(field("w-20 shrink-0"));
    expect((container.firstElementChild as HTMLElement).className).toBe("w-20 shrink-0");
  });
});
