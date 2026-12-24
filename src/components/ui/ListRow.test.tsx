// @vitest-environment happy-dom
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { ListRow } from "./ListRow";

afterEach(cleanup);

describe("ListRow", () => {
  it("puts key, status, title and meta in that DOM order, as one link", () => {
    render(
      <ListRow
        href="/projects/ORB/tasks/4"
        itemKey="ORB-4"
        status={<span>In review</span>}
        title="Ship the frame"
        meta={<span>High</span>}
      />
    );

    const link = screen.getByRole("link", { name: /Ship the frame/ });
    expect(link.getAttribute("href")).toBe("/projects/ORB/tasks/4");
    const parts = Array.from(link.children).map((el) => el.textContent);
    expect(parts).toEqual(["ORB-4", "In review", "Ship the frame", "High"]);
  });

  it("marks an unread row with a dot a screen reader names and a strong title", () => {
    render(<ListRow href="/n" title="New comment" unread />);

    const link = screen.getByRole("link", { name: /Unread/ });
    expect(link.querySelectorAll("span.rounded-full")).toHaveLength(1);
    expect(screen.getByText("New comment").className).toContain("text-body-strong");
  });

  it("gives a row in a list with no unread notion neither, nor the dot's room", () => {
    render(<ListRow href="/n" title="Old comment" />);

    const link = screen.getByRole("link", { name: "Old comment" });
    expect(link.querySelectorAll("span.rounded-full")).toHaveLength(0);
    expect(link.querySelectorAll("[aria-hidden]")).toHaveLength(0);
    expect(screen.getByText("Old comment").className).not.toContain("text-body-strong");
  });

  it("keeps the dot's room on a read row of a list that has unread ones, so the keys line up", () => {
    render(<ListRow href="/n" itemKey="ORB" title="Read one" unread={false} />);

    const first = screen.getByRole("link", { name: /Read one/ }).firstElementChild!;
    expect(first.getAttribute("aria-hidden")).toBe("true");
    expect(first.className).toContain("w-2");
    expect(first.className).not.toContain("rounded-full");
  });

  it("puts a detail line under the title", () => {
    render(<ListRow href="/n" title="Assigned" detail="Free to move" />);

    const title = screen.getByText("Assigned");
    expect(title.nextElementSibling?.textContent).toBe("Free to move");
  });
});

// BP-1218: a list of people opens each one in a dialog, not on a page of its own
describe("ListRow without an address", () => {
  it("is a button that calls onClick, with its leading slot first", () => {
    let opened = 0;
    render(
      <ListRow
        leading={<span>EM</span>}
        title="E2E Member"
        detail="@member"
        meta={<span>Member</span>}
        testId="user-row"
        onClick={() => (opened += 1)}
      />
    );

    const row = screen.getByRole("button", { name: /E2E Member/ });
    expect(screen.queryByRole("link")).toBeNull();
    expect(row.getAttribute("type")).toBe("button");
    expect(row.getAttribute("data-testid")).toBe("user-row");
    expect(Array.from(row.children).map((el) => el.textContent)).toEqual(["EM", "E2E Member@member", "Member"]);
    row.click();
    expect(opened).toBe(1);
  });
});
