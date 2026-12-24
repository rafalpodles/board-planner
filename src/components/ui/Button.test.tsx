// @vitest-environment happy-dom
import { createRef } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { Button, buttonClasses } from "./Button";

afterEach(cleanup);

const split = (value: string) => value.split(/\s+/);

describe("Button", () => {
  it("is a 44px primary button unless told otherwise, and hands on its ref", () => {
    const ref = createRef<HTMLButtonElement>();
    render(<Button ref={ref}>Save</Button>);
    expect(ref.current).toBe(screen.getByRole("button", { name: "Save" }));
    expect(split(ref.current!.className)).toEqual(expect.arrayContaining(["bg-primary-solid", "text-on-solid", "min-h-11"]));
  });

  it.each(["link", "linkMuted", "linkDanger"] as const)(
    "%s has no box: no padding, border, background or height of its own",
    (variant) => {
      for (const size of ["sm", "md"] as const) {
        const own = split(buttonClasses(variant, size));
        expect(own.filter((c) => /^(?:sm:)?(?:p[xy]?-|min-h-|border|bg-)/.test(c))).toEqual([]);
        expect(own).toEqual(expect.arrayContaining(["hover:underline", "relative", "after:h-11", "sm:after:hidden"]));
      }
    }
  );

  it("gives a link the text size its size names", () => {
    expect(split(buttonClasses("link", "sm"))).toContain("text-meta");
    expect(split(buttonClasses("link", "md"))).toContain("text-body");
  });

  it("widens the hit area of links only", () => {
    for (const variant of ["primary", "secondary", "danger", "dangerSecondary", "ghost", "selected"] as const) {
      expect(buttonClasses(variant, "sm")).not.toContain("after:");
    }
  });
});
