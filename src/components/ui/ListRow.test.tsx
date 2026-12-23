// @vitest-environment happy-dom
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { ListRow } from "./ListRow";

afterEach(cleanup);

describe("ListRow", () => {
  it("draws key, status, title and meta in that order, as one link", () => {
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

  it("gives a read row neither", () => {
    render(<ListRow href="/n" title="Old comment" />);

    const link = screen.getByRole("link", { name: "Old comment" });
    expect(link.querySelectorAll("span.rounded-full")).toHaveLength(0);
    expect(screen.getByText("Old comment").className).not.toContain("text-body-strong");
  });

  it("puts a detail line under the title", () => {
    render(<ListRow href="/n" title="Assigned" detail="Free to move" />);

    const title = screen.getByText("Assigned");
    expect(title.nextElementSibling?.textContent).toBe("Free to move");
  });
});
