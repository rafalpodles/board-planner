// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MyTasksPage from "./page";

const { api, toast } = vi.hoisted(() => ({ toast: vi.fn(), api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() } }));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { _id: "u1" } }) }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const columns = [{ id: "checking", label: "Checking", color: "#333333", role: "review", order: 0, triggersPmReview: false }];
const project = { _id: "p1", key: "ONE", name: "One", columns };
const task = { _id: "t2", taskNumber: 2, title: "Mine", status: "checking", priority: "medium", category: "", project };
const waiting = {
  rows: [{ _id: "t1", project: "p1", taskNumber: 1, title: "To review", status: "checking", waitsFor: "review", since: null, may: { edit: true, move: true, approve: true }, linkedPRs: [], approvals: [] }],
  omitted: 0,
  boards: { p1: project },
};

function answers(byPath: Record<string, unknown>) {
  api.get.mockImplementation((path: string) => (byPath[path] instanceof Error ? Promise.reject(byPath[path]) : Promise.resolve(byPath[path])));
}
const open = () => act(async () => void render(<MyTasksPage />));

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

describe("My Tasks", () => {
  it("puts what waits for the reader above their tasks", async () => {
    answers({ "/api/tasks/mine": [task], "/api/tasks/review": waiting });
    await open();
    const tasks = screen.getAllByRole("link").map((link) => link.getAttribute("href")).filter((href) => href?.includes("/tasks/"));
    expect(tasks).toEqual(["/projects/ONE/tasks/1", "/projects/ONE/tasks/2"]);
  });

  it("shows it to somebody with no task of their own", async () => {
    answers({ "/api/tasks/mine": [], "/api/tasks/review": waiting });
    await open();
    expect(screen.getByTestId("review-row")).toBeTruthy();
    expect(screen.getByText(/No tasks assigned to you/)).toBeTruthy();
  });

  it("does not hold the tasks back until it is known what waits", async () => {
    let arrive = (_: unknown) => {};
    const waits = new Promise((resolve) => (arrive = resolve));
    api.get.mockImplementation((path: string) => (path === "/api/tasks/mine" ? Promise.resolve([task]) : waits));
    await open();
    expect(screen.getByRole("link", { name: /Mine/ })).toBeTruthy();
    expect(screen.queryByTestId("review-row")).toBeNull();
    await act(async () => arrive(waiting));
    expect(screen.getByTestId("review-row")).toBeTruthy();
  });

  it("keeps the tasks when what waits did not load, and loads it again on Retry", async () => {
    answers({ "/api/tasks/mine": [task], "/api/tasks/review": new Error("boom") });
    await open();
    expect(screen.getByRole("link", { name: /Mine/ })).toBeTruthy();
    expect(screen.getByTestId("review-queue-error").textContent).toContain("Failed to load what waits for you.");
    answers({ "/api/tasks/mine": [task], "/api/tasks/review": waiting });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Retry/ })));
    expect(screen.getByTestId("review-row")).toBeTruthy();
    expect(screen.queryByTestId("review-queue-error")).toBeNull();
  });
});
