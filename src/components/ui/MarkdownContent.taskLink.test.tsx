// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MarkdownContent } from "./MarkdownContent";
import { useDeclareTaskPage } from "@/hooks/use-open-task";
import { useLeaveGuard } from "@/hooks/use-leave-guard";

const push = vi.fn();
let pathname = "/projects/TP";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  usePathname: () => pathname,
}));

const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});

function TaskPage({ children }: { children: string }) {
  useDeclareTaskPage();
  return <MarkdownContent>{children}</MarkdownContent>;
}

beforeEach(() => {
  pathname = "/projects/TP";
  push.mockClear();
  assign.mockClear();
});

afterEach(() => cleanup());

describe("a task link in markdown", () => {
  it("opens the task through the router from the board, so the modal route draws it", () => {
    render(<MarkdownContent>{"[see](/projects/TP/tasks/5)"}</MarkdownContent>);

    const proceeded = fireEvent.click(screen.getByRole("link", { name: "see" }));

    expect(proceeded).toBe(false);
    expect(push).toHaveBeenCalledWith("/projects/TP/tasks/5");
    expect(assign).not.toHaveBeenCalled();
  });

  it("keeps its address, so a new tab and copying the link still work", () => {
    render(<MarkdownContent>{"[see](/projects/TP/tasks/5)"}</MarkdownContent>);

    expect(screen.getByRole("link", { name: "see" }).getAttribute("href")).toBe("/projects/TP/tasks/5");
  });

  it.each([
    ["Meta", { metaKey: true }],
    ["Ctrl", { ctrlKey: true }],
    ["Shift", { shiftKey: true }],
    ["Alt", { altKey: true }],
    ["the middle button", { button: 1 }],
  ])("is left to the browser with %s held", (_name, init) => {
    render(<MarkdownContent>{"[see](/projects/TP/tasks/5)"}</MarkdownContent>);

    const proceeded = fireEvent.click(screen.getByRole("link", { name: "see" }), init);

    expect(proceeded).toBe(true);
    expect(push).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  it("is a document load from the full task page, so the page is not drawn twice", () => {
    render(<TaskPage>{"[see](/projects/TP/tasks/5)"}</TaskPage>);

    fireEvent.click(screen.getByRole("link", { name: "see" }));

    expect(assign).toHaveBeenCalledWith("/projects/TP/tasks/5");
    expect(push).not.toHaveBeenCalled();
  });

  it("is a document load to another board, so the modal cannot draw the wrong task", () => {
    render(<MarkdownContent>{"[see](/projects/OTHER/tasks/5)"}</MarkdownContent>);

    fireEvent.click(screen.getByRole("link", { name: "see" }));

    expect(assign).toHaveBeenCalledWith("/projects/OTHER/tasks/5");
    expect(push).not.toHaveBeenCalled();
  });

  it("is a reference written as a key, the same as a link written out", () => {
    render(
      <MarkdownContent scope={{ key: "TP", formerKeys: [] }}>{"Duplicate of TP-5."}</MarkdownContent>
    );

    fireEvent.click(screen.getByRole("link", { name: "TP-5" }));

    expect(push).toHaveBeenCalledWith("/projects/TP/tasks/5");
  });
});

describe("a task link with an address of its own shape", () => {
  it("keeps the hash and the query it was written with", () => {
    render(<MarkdownContent>{"[see](/projects/TP/tasks/5?tab=history#comment-3)"}</MarkdownContent>);

    fireEvent.click(screen.getByRole("link", { name: "see" }));

    expect(push).toHaveBeenCalledWith("/projects/TP/tasks/5?tab=history#comment-3");
  });

  it("is left alone when something above already handled the click", () => {
    render(
      <div onClickCapture={(event) => event.preventDefault()}>
        <MarkdownContent>{"[see](/projects/TP/tasks/5)"}</MarkdownContent>
      </div>
    );

    fireEvent.click(screen.getByRole("link", { name: "see" }));

    expect(push).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });
});

function Unsaved() {
  useLeaveGuard(true, "Leave without saving?");
  return null;
}

describe("a task link with unsaved work on screen", () => {
  let clock = Date.parse("2026-09-21T10:00:00Z");
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    clock += 60_000;
    vi.setSystemTime(clock);
  });
  afterEach(() => vi.useRealTimers());

  it("stays on the page when the reader says no, and the click goes nowhere", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(
      <>
        <Unsaved />
        <MarkdownContent>{"[see](/projects/TP/tasks/5)"}</MarkdownContent>
      </>
    );

    const proceeded = fireEvent.click(screen.getByRole("link", { name: "see" }));

    expect(confirm).toHaveBeenCalled();
    expect(proceeded).toBe(false);
    expect(push).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it("goes when the reader says yes", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(
      <>
        <Unsaved />
        <MarkdownContent>{"[see](/projects/TP/tasks/5)"}</MarkdownContent>
      </>
    );

    fireEvent.click(screen.getByRole("link", { name: "see" }));

    expect(push).toHaveBeenCalledWith("/projects/TP/tasks/5");
    confirm.mockRestore();
  });
});

describe("a link that is not a task", () => {
  it("is an ordinary anchor on this site, left to the browser", () => {
    render(<MarkdownContent>{"[settings](/projects/TP/settings)"}</MarkdownContent>);

    const proceeded = fireEvent.click(screen.getByRole("link", { name: "settings" }));

    expect(proceeded).toBe(true);
    expect(push).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  it("opens elsewhere in a new tab with no opener", () => {
    render(<MarkdownContent>{"[docs](https://example.com/projects/TP/tasks/5)"}</MarkdownContent>);

    const link = screen.getByRole("link", { name: "docs" });

    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });
});
