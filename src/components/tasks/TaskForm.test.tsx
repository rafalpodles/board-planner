// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskForm } from "./TaskForm";

const api = { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() };
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

beforeEach(() => {
  vi.resetAllMocks();
  api.get.mockResolvedValue([]);
  api.post.mockResolvedValue({ _id: "t1", taskNumber: 1 });
});
afterEach(cleanup);

function mount() {
  const onSaved = vi.fn();
  render(<TaskForm projectId="p1" onSaved={onSaved} onCancel={() => {}} />);
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "A task" } });
  return { onSaved, input: screen.getByPlaceholderText("Add criterion") };
}

describe("the fields' names", () => {
  it("ties each date and the interval to the label beside it", () => {
    mount();
    fireEvent.change(screen.getByLabelText("Repeats"), { target: { value: "weekly" } });

    expect((screen.getByLabelText("Due Date") as HTMLInputElement).type).toBe("date");
    expect((screen.getByLabelText("Every") as HTMLInputElement).type).toBe("number");
    expect((screen.getByLabelText("Repeats Until") as HTMLInputElement).type).toBe("date");
  });
});

describe("the checklist box", () => {
  it("removes the criterion its button names, and leaves the others", () => {
    const { input } = mount();
    for (const text of ["first", "second"]) {
      fireEvent.change(input, { target: { value: text } });
      fireEvent.keyDown(input, { key: "Enter" });
    }
    fireEvent.click(screen.getByRole("button", { name: "Remove criterion 1" }));

    expect(screen.queryByDisplayValue("first")).toBeNull();
    expect(screen.getByDisplayValue("second")).toBeTruthy();
  });

  it("ticks the criterion its box names, and leaves the others", () => {
    const { input } = mount();
    for (const text of ["first", "second"]) {
      fireEvent.change(input, { target: { value: text } });
      fireEvent.keyDown(input, { key: "Enter" });
    }
    const box = (name: string) => screen.getByRole<HTMLInputElement>("checkbox", { name });
    fireEvent.click(box("second"));

    expect(box("second").checked).toBe(true);
    expect(box("first").checked).toBe(false);
  });

  it("adds what was typed on Enter, and clears itself", () => {
    const { input } = mount();
    fireEvent.change(input, { target: { value: "tag pushed" } });
    const enter = fireEvent.keyDown(input, { key: "Enter" });

    expect(enter).toBe(false);
    expect((input as HTMLInputElement).value).toBe("");
    expect(screen.getByDisplayValue("tag pushed")).toBeTruthy();
  });

  it("keeps Enter to itself when it is empty, so the task is not submitted half-written", () => {
    const { input } = mount();
    const enter = fireEvent.keyDown(input, { key: "Enter" });

    expect(enter, "Enter on an empty checklist box was left to submit the form").toBe(false);
  });

  it("leaves an Enter that confirms an IME candidate to the IME, and adds nothing", () => {
    const { input } = mount();
    fireEvent.change(input, { target: { value: "かくにん" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });

    expect((input as HTMLInputElement).value).toBe("かくにん");
    expect(screen.getAllByDisplayValue("かくにん")).toEqual([input]);
  });

  it("leaves Safari's composition-ending Enter to the IME too", () => {
    const { input } = mount();
    fireEvent.change(input, { target: { value: "かくにん" } });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });

    expect((input as HTMLInputElement).value).toBe("かくにん");
    expect(screen.getAllByDisplayValue("かくにん")).toEqual([input]);
  });
});

// BP-942: AI Act art. 50 — what AI Assist writes into the form is said to be an AI's before it is saved
describe("AI Assist", () => {
  it("is marked as an AI and says its fields are to be checked", async () => {
    api.get.mockImplementation((url: string) =>
      Promise.resolve(url.endsWith("/ai/generate-task") ? { enabled: true } : [])
    );
    render(<TaskForm projectId="p1" onSaved={() => {}} onCancel={() => {}} />);

    const label = await screen.findByText("AI Assist");
    expect(label.querySelector("[data-testid='ai-badge']")?.textContent).toBe("AI");
    expect(screen.getByText("An AI model fills every field below. Check and edit them before saving.")).toBeTruthy();
  });
});

describe("the due date", () => {
  it("is named by its label, so a screen reader says what the date is for", () => {
    mount();
    expect(screen.getByLabelText("Due Date").getAttribute("type")).toBe("date");
  });
});

describe("the assignee", () => {
  it("offers nobody whose role on the board cannot be given work (BP-1180)", async () => {
    api.get.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith("/assignable-users")
          ? [
              { _id: "u1", username: "ada", fullName: "Ada", assignable: true },
              { _id: "u2", username: "vic", fullName: "Vic", assignable: false },
            ]
          : []
      )
    );
    render(<TaskForm projectId="p1" onSaved={() => {}} onCancel={() => {}} />);

    await screen.findByRole("option", { name: "Ada (ada)" });
    expect(screen.queryByRole("option", { name: "Vic (vic)" })).toBeNull();
  });
});

describe("a form for somebody who may not place or assign the task (BP-1184)", () => {
  async function create(props: { mayPlace?: boolean; mayAssign?: boolean }) {
    render(<TaskForm projectId="p1" onSaved={() => {}} onCancel={() => {}} {...props} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Login is broken" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
    await vi.waitFor(() => expect(api.post).toHaveBeenCalled());
    return api.post.mock.calls[0][1] as Record<string, unknown>;
  }

  it("offers no column and sends none, so the board's backlog takes the task", async () => {
    const body = await create({ mayPlace: false });

    expect(screen.queryByLabelText("Status")).toBeNull();
    expect(body).not.toHaveProperty("status");
  });

  it("offers no assignee and sends none", async () => {
    const body = await create({ mayAssign: false });

    expect(screen.queryByLabelText("Assignee")).toBeNull();
    expect(body).not.toHaveProperty("assignee");
  });

  it("offers and sends both by default", async () => {
    const body = await create({});

    expect(screen.getByLabelText("Status")).toBeTruthy();
    expect(screen.getByLabelText("Assignee")).toBeTruthy();
    expect(body).toHaveProperty("status");
    expect(body).toHaveProperty("assignee", null);
  });
});
