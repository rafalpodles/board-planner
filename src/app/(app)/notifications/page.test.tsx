// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";

const { api } = vi.hoisted(() => ({ api: { get: vi.fn(), patch: vi.fn() } }));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/notifications",
}));

const { default: NotificationsPage } = await import("./page");

const base = {
  recipient: "u1",
  actor: { _id: "a1", username: "olga", fullName: "Olga" },
  project: { _id: "p1", key: "ORB", name: "Orbit" },
  body: "",
  read: false,
  createdAt: new Date().toISOString(),
};

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("where a row leads", () => {
  it("takes a board_access row to the board", async () => {
    api.get.mockResolvedValue([
      { ...base, _id: "n1", type: "board_access", task: null, title: "Olga added you to Orbit" },
    ]);
    render(<NotificationsPage />);

    const link = await screen.findByRole("link", { name: /Olga added you to Orbit/ });
    expect(link.getAttribute("href")).toBe("/projects/ORB");
    expect(link.textContent).toContain("Board access");
  });

  // A task that has since been deleted populates as null; that row is about the task, not the board
  it("does not send a task row whose task is gone to the board", async () => {
    api.get.mockResolvedValue([
      { ...base, _id: "n2", type: "comment_added", task: null, title: "New comment on ORB-4" },
    ]);
    render(<NotificationsPage />);

    const link = await screen.findByRole("link", { name: /New comment on ORB-4/ });
    expect(link.getAttribute("href")).toBe("/notifications");
  });
});

// BP-1213
describe("the row", () => {
  it("leads with the board's key and the kind of event, and only an unread row has the dot", async () => {
    api.get.mockResolvedValue([
      { ...base, _id: "n5", type: "task_assigned", task: null, title: "ORB-7 assigned to you" },
      { ...base, _id: "n6", type: "comment_added", task: null, title: "New comment on ORB-8", read: true },
    ]);
    render(<NotificationsPage />);

    const unread = await screen.findByRole("link", { name: /ORB-7 assigned to you/ });
    const read = await screen.findByRole("link", { name: /New comment on ORB-8/ });
    const textOf = (row: HTMLElement) => Array.from(row.children).map((el) => el.textContent);
    expect(textOf(unread).slice(0, 3)).toEqual(["Unread", "ORB", "Assigned"]);
    expect(textOf(read).slice(0, 3)).toEqual(["", "ORB", "Comment"]);
    expect(unread.querySelectorAll("span.rounded-full")).toHaveLength(1);
    expect(read.querySelectorAll("span.rounded-full")).toHaveLength(0);
  });
});

describe("the row's time", () => {
  it("is never what a long name truncates away", async () => {
    api.get.mockResolvedValue([
      {
        ...base,
        _id: "n7",
        type: "comment_added",
        task: null,
        title: "New comment on ORB-9",
        actor: { _id: "a2", username: "maximiliana", fullName: "Maximiliana Wolkenstein-Trautmannsdorff" },
      },
    ]);
    render(<NotificationsPage />);

    const row = await screen.findByRole("link", { name: /New comment on ORB-9/ });
    const time = Array.from(row.querySelectorAll("span")).find((el) => el.textContent === "just now");
    expect(time).toBeTruthy();
    expect(time!.closest(".truncate")).toBeNull();
    expect(Array.from(row.querySelectorAll(".truncate")).some((el) => el.textContent?.startsWith("Maximiliana"))).toBe(true);
  });
});

// BP-942
describe("who a row comes from", () => {
  it("says a notification the PM agent caused came from an AI, and a person's plainly", async () => {
    api.get.mockResolvedValue([
      { ...base, _id: "n3", type: "comment_added", task: null, title: "New comment on ORB-5", actor: { _id: "pm1", username: "pm", fullName: "PM Agent" } },
      { ...base, _id: "n4", type: "comment_added", task: null, title: "New comment on ORB-6" },
    ]);
    render(<NotificationsPage />);

    expect((await screen.findByRole("link", { name: /New comment on ORB-5/ })).textContent).toContain("PM Agent (AI)");
    expect((await screen.findByRole("link", { name: /New comment on ORB-6/ })).textContent).not.toContain("(AI)");
  });
});
