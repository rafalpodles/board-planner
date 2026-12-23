// @vitest-environment happy-dom
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Loading, Spinner } from "./Spinner";

afterEach(cleanup);

describe("Loading", () => {
  it("is a status region a screen reader can name", () => {
    render(<Loading label="Loading tasks" />);
    const status = screen.getByRole("status", { name: "Loading tasks" });
    expect(status.textContent).toBe("Loading tasks");
  });

  it("says Loading… when nobody named what loads", () => {
    render(<Loading />);
    expect(screen.getByRole("status", { name: "Loading…" })).toBeTruthy();
  });

  it("draws the default ring centred, padded and in the accent colour", () => {
    render(<Loading label="Loading tasks" />);
    const status = screen.getByRole("status", { name: "Loading tasks" });
    expect(status.className).toContain("flex");
    expect(status.className).toContain("justify-center");
    expect(status.className).toContain("py-12");
    const ring = screen.getByTestId("spinner");
    expect(ring.className).toContain("h-8");
    expect(ring.className).toContain("text-primary");
  });

  it("passes its size to the ring", () => {
    render(<Loading label="Searching" size="lg" className="py-8" />);
    expect(screen.getByTestId("spinner").className).toContain("h-6");
    expect(screen.getByRole("status", { name: "Searching" }).className).toContain("py-8");
  });

  it("stops turning for a reader who asked for less motion", () => {
    render(<Loading />);
    expect(screen.getByTestId("spinner").className).toContain("motion-reduce:animate-none");
  });

  it("hides the spinning ring from assistive technology", () => {
    render(<Loading label="Loading tasks" />);
    expect(screen.getByTestId("spinner").getAttribute("aria-hidden")).toBe("true");
  });
});

describe("Spinner", () => {
  it("takes its colour from the text so it can sit in a button or a status line", () => {
    render(<Spinner size="sm" />);
    const ring = screen.getByTestId("spinner");
    expect(ring.className).toContain("border-current");
    expect(ring.className).toContain("h-3.5");
  });
});

describe("no file draws its own spinner", () => {
  const SRC = join(__dirname, "..", "..");
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.tsx$/.test(entry) && !/\.test\.tsx$/.test(entry) ? [path] : [];
    });

  it("finds animate-spin only in Spinner.tsx", () => {
    const offenders = sources(SRC)
      .filter((path) => readFileSync(path, "utf8").includes("animate-spin"))
      .map((path) => relative(SRC, path));
    expect(offenders).toEqual(["components/ui/Spinner.tsx"]);
  });
});
