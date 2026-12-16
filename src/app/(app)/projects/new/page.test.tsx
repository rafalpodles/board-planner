// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within, act } from "@testing-library/react";
import type { AuthState } from "@/hooks/use-auth";
import type { ApiUser } from "@/types";

const { api, nav, auth, projectsState, query } = vi.hoisted(() => ({
  query: { value: "by=hand" },
  api: { get: vi.fn(), post: vi.fn() },
  projectsState: { projects: [] as { key: string }[], reload: vi.fn() },
  nav: { replace: vi.fn(), back: vi.fn(), push: vi.fn() },
  // Annotated, so a field added to AuthState fails here instead of reaching the component as
  // undefined with the suite green
  auth: {
    user: null as ApiUser | null,
    isAdmin: true as boolean,
    isLoading: false as boolean,
    outage: false as boolean,
    suspended: false as boolean,
    login: vi.fn(),
    logout: vi.fn(),
    refreshUser: vi.fn(),
    onUnauthorized: vi.fn(),
    noteApiStatus: vi.fn(),
    requestLimit: null,
    noteRequestLimit: vi.fn(),
    noteSuspended: vi.fn(),
  } satisfies AuthState,
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => auth }));
vi.mock("next/navigation", () => ({ useRouter: () => nav, useSearchParams: () => new URLSearchParams(query.value) }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/use-projects", () => ({ useProjects: () => projectsState }));

const { default: NewProjectPage } = await import("./page");

const SETUP_OK = { pmAvailable: true, pmNeedsPlan: false, pmKeyUnreadable: false, pmLocked: false };

beforeEach(() => {
  vi.clearAllMocks();
  auth.isAdmin = true;
  auth.isLoading = false;
  query.value = "by=hand";
  projectsState.projects = [];
  // Unanswered unless a test says otherwise: an answer landing after the test is a state update
  // outside act, and most tests are not about it
  api.get.mockReturnValue(new Promise(() => {}));
});

const PEOPLE = [{ _id: "64b0000000000000000000a1", username: "anna", fullName: "Anna K" }];

function answer(setup: unknown, people: unknown = []) {
  api.get.mockImplementation(async (url: string) => (url === "/api/projects/setup" ? setup : people));
}

afterEach(cleanup);

const nameField = () => screen.getByLabelText("Project Name") as HTMLInputElement;
const keyField = () => screen.getByLabelText("Project Key") as HTMLInputElement;
const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const stepHeading = () => screen.getByRole("heading", { level: 2 }).textContent;

function type(field: HTMLElement, value: string) {
  fireEvent.change(field, { target: { value } });
}
function toWorkflow(name = "Orbit") {
  type(nameField(), name);
  fireEvent.click(button(/^Next: Workflow/));
}
function toFields(name?: string) {
  toWorkflow(name);
  fireEvent.click(button("Skip"));
}
function toAccess(name?: string) {
  toFields(name);
  fireEvent.click(button("Skip"));
}
function toReview(name?: string) {
  toAccess(name);
  fireEvent.click(button("Skip"));
}
function lastPost() {
  return api.post.mock.calls.at(-1) as [string, Record<string, unknown>];
}

describe("the coding-agent setup in front of the wizard (BP-1155)", () => {
  const SETUP = { since: "2026-12-16T00:00:00.000Z", variant: "new", prompt: "Set up Board Planner", projectKey: null, steps: [], run: null };

  it("comes first while it is offered, with the wizard one link away", async () => {
    query.value = "";
    api.get.mockImplementation(async (url: string) => (url.startsWith("/api/onboarding/agent-setup") ? { ...SETUP, offered: true } : SETUP_OK));

    render(<NewProjectPage />);

    expect(await screen.findByTestId("agent-setup")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "New project" })).toBeNull();
    expect(screen.getByTestId("setup-by-hand").getAttribute("href")).toBe("/projects/new?by=hand");
  });

  it("gives way to the wizard once this person's machine has finished a run", async () => {
    query.value = "";
    api.get.mockImplementation(async (url: string) => (url.startsWith("/api/onboarding/agent-setup") ? { ...SETUP, offered: false } : SETUP_OK));

    render(<NewProjectPage />);

    expect(await screen.findByRole("heading", { name: "New project" })).toBeTruthy();
    expect(screen.queryByTestId("agent-setup")).toBeNull();
  });
});

// BP-534: this page used to read no auth state at all, so a member reached the full form by URL
// and was only refused after posting.
describe("the admin gate", () => {
  it("renders the wizard for an admin", () => {
    render(<NewProjectPage />);

    expect(screen.getByRole("heading", { name: "New project" })).toBeTruthy();
    expect(nav.replace).not.toHaveBeenCalled();
  });

  it("sends a non-admin to /projects and renders nothing", () => {
    auth.isAdmin = false;

    render(<NewProjectPage />);

    expect(nav.replace).toHaveBeenCalledWith("/projects");
    expect(screen.queryByRole("heading", { name: "New project" })).toBeNull();
  });

  it("decides nothing while the first answer is outstanding", () => {
    auth.isAdmin = false;
    auth.isLoading = true;

    render(<NewProjectPage />);

    expect(nav.replace).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "New project" })).toBeNull();
  });
});

describe("the key", () => {
  it("is suggested from the name as it is typed", () => {
    render(<NewProjectPage />);

    type(nameField(), "Orbit");
    expect(keyField().value).toBe("ORB");

    type(nameField(), "Orbit Launch");
    expect(keyField().value).toBe("OL");
  });

  it("is never overwritten once the person has typed their own", () => {
    render(<NewProjectPage />);

    type(nameField(), "Orbit");
    type(keyField(), "sat");
    type(nameField(), "Orbit Launch");

    expect(keyField().value).toBe("SAT");
  });

  it("follows the name again after the typed key is cleared", () => {
    render(<NewProjectPage />);

    type(keyField(), "SAT");
    type(keyField(), "");
    type(nameField(), "Orbit");

    expect(keyField().value).toBe("ORB");
  });

  it("says it is permanent, with the task keys it will produce", () => {
    render(<NewProjectPage />);

    type(nameField(), "Orbit");

    expect(keyField().getAttribute("aria-describedby")).toBe("project-key-hint");
    expect(document.getElementById("project-key-hint")?.textContent).toBe(
      "Task keys are built from it (ORB-1, ORB-2…) and it cannot change later."
    );
  });
});

describe("a key another board holds", () => {
  it("is not suggested", () => {
    projectsState.projects = [{ key: "ORB" }];
    render(<NewProjectPage />);

    type(nameField(), "Orbital");

    expect(keyField().value).toBe("ORB2");
  });

  it("is stepped past when the board list arrives after the name was typed", () => {
    const { rerender } = render(<NewProjectPage />);
    type(nameField(), "Orbital");
    expect(keyField().value).toBe("ORB");

    projectsState.projects = [{ key: "ORB" }];
    rerender(<NewProjectPage />);

    expect(keyField().value).toBe("ORB2");
  });

  it("leaves a typed key alone when the board list arrives", () => {
    const { rerender } = render(<NewProjectPage />);
    type(keyField(), "ORB");

    projectsState.projects = [{ key: "ORB" }];
    rerender(<NewProjectPage />);

    expect(keyField().value).toBe("ORB");
  });

  it("is refused on the first step when it is typed anyway, and the wizard does not move on", () => {
    projectsState.projects = [{ key: "ORB" }];
    render(<NewProjectPage />);

    type(nameField(), "Orbital");
    type(keyField(), "orb");

    expect(screen.getByText("ORB is already used by another board.")).toBeTruthy();
    expect(button(/^Next: Workflow/).disabled).toBe(true);
    fireEvent.submit(keyField().closest("form")!);
    expect(stepHeading()).toBe("Basics");
  });

  it("is refused on Review in the server's words when somebody took it in the meantime", async () => {
    api.post.mockRejectedValue(new Error("That key is already used by another board"));
    render(<NewProjectPage />);
    toReview("Orbital");

    fireEvent.click(button("Create Project"));

    expect((await screen.findByRole("alert")).textContent).toContain(
      "That key is already used by another board"
    );
    expect(nav.push).not.toHaveBeenCalled();
    expect(stepHeading()).toBe("Review");
  });
});

describe("moving between steps", () => {
  it("holds the person on Basics until there is a name and a key", () => {
    render(<NewProjectPage />);

    expect(button(/^Next: Workflow/).disabled).toBe(true);
    const later = screen.getByRole("button", { name: /^Workflow/ }) as HTMLButtonElement;
    expect(later.disabled).toBe(true);

    type(nameField(), "Orbit");

    expect(button(/^Next: Workflow/).disabled).toBe(false);
    expect(later.disabled).toBe(false);
  });

  it("offers Skip on the optional steps and not on Basics or Review", () => {
    render(<NewProjectPage />);
    expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();

    toWorkflow();
    expect(stepHeading()).toBe("Workflow");
    expect(screen.getByRole("button", { name: "Skip" })).toBeTruthy();

    fireEvent.click(button("Skip"));
    fireEvent.click(button("Skip"));
    fireEvent.click(button("Skip"));
    expect(stepHeading()).toBe("Review");
    expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
  });

  it("keeps what was entered when going back and forward", () => {
    render(<NewProjectPage />);
    toWorkflow("Orbit Launch");

    fireEvent.click(button("Back"));

    expect(nameField().value).toBe("Orbit Launch");
    expect(keyField().value).toBe("OL");
  });

  it("goes to the step an Edit link names", () => {
    render(<NewProjectPage />);
    toReview();

    fireEvent.click(screen.getByRole("button", { name: "Edit Workflow" }));

    expect(stepHeading()).toBe("Workflow");
  });

  it("puts focus on the new step's heading", () => {
    render(<NewProjectPage />);

    toWorkflow();

    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
  });

  it("Enter in a field moves to the next step, not out of the wizard", () => {
    render(<NewProjectPage />);
    type(nameField(), "Orbit");

    fireEvent.submit(nameField().closest("form")!);

    expect(stepHeading()).toBe("Workflow");
    expect(api.post).not.toHaveBeenCalled();
  });
});

describe("the workflow", () => {
  it("starts on Default and shows the role every column carries", () => {
    render(<NewProjectPage />);
    toWorkflow();

    expect((screen.getByRole("radio", { name: /^Default/ }) as HTMLInputElement).checked).toBe(true);
    const roles = screen.getByText("What automation reads").closest("div")!;
    expect(within(roles).getByText("Ready to pick up").closest("div")!.textContent).toContain("To Do");
    expect(within(roles).getByText("Awaiting review").closest("div")!.textContent).toContain("Needs Human Review");
  });

  it("keeps a backlog column in Simple", () => {
    render(<NewProjectPage />);
    toWorkflow();

    fireEvent.click(screen.getByRole("radio", { name: /^Simple/ }));

    const roles = screen.getByText("What automation reads").closest("div")!;
    expect(within(roles).getByText("Ideas & backlog").closest("div")!.textContent).toContain("Backlog");
    expect(within(roles).getByText("Awaiting review").closest("div")!.textContent).toContain("No column");
  });

  it("holds a custom board that loses its Done column, in the server's words", () => {
    render(<NewProjectPage />);
    toWorkflow();
    fireEvent.click(screen.getByRole("radio", { name: /^Custom/ }));

    fireEvent.click(screen.getByRole("button", { name: "Remove Done" }));

    expect(screen.getByRole("alert").textContent).toMatch(/needs a column meaning Done/);
    expect(button(/^Next: Task fields/).disabled).toBe(true);
  });

  it("adds a column to a custom board, in the role it is given", () => {
    api.post.mockResolvedValue({ key: "ORB" });
    render(<NewProjectPage />);
    toWorkflow();
    fireEvent.click(screen.getByRole("radio", { name: /^Custom/ }));

    type(screen.getByLabelText("New column name"), "QA");
    fireEvent.click(button("Add column"));
    fireEvent.change(screen.getByLabelText("Role for QA"), { target: { value: "review" } });

    expect(screen.getAllByLabelText("Column name").map((i) => (i as HTMLInputElement).value)).toEqual([
      "Backlog",
      "To Do",
      "In Progress",
      "Done",
      "QA",
    ]);
    expect((screen.getByLabelText("Role for QA") as HTMLSelectElement).value).toBe("review");
  });
});

describe("the task fields", () => {
  it("opens with the default categories kept", () => {
    render(<NewProjectPage />);
    toFields();

    const group = screen.getByRole("group", { name: "Categories to start with" });
    expect(within(group).getByRole("button", { name: "Keep defaults" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("user-story")).toBeTruthy();
  });

  it("adds components inline and refuses the same name in another case", async () => {
    api.post.mockResolvedValue({ key: "ORB" });
    render(<NewProjectPage />);
    toFields();

    const group = screen.getByRole("group", { name: "Components to start with" });
    fireEvent.click(within(group).getByRole("button", { name: "Add a few" }));
    type(screen.getByLabelText("New component"), "api");
    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);
    type(screen.getByLabelText("New component"), "API");
    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);

    expect(screen.queryAllByText(/^api$/i)).toHaveLength(1);
    fireEvent.click(button("Skip"));
    fireEvent.click(button("Skip"));
    fireEvent.click(button("Create Project"));
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(lastPost()[1].components).toEqual(["api"]);
  });

  it("puts focus back in the field after adding, and after removing", () => {
    render(<NewProjectPage />);
    toFields();
    const group = screen.getByRole("group", { name: "Components to start with" });
    fireEvent.click(within(group).getByRole("button", { name: "Add a few" }));
    const field = screen.getByLabelText("New component");

    type(field, "api");
    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);
    expect(document.activeElement).toBe(field);

    // Pressed the way a person presses it: the button has the focus, and it is about to go away
    const remove = screen.getByRole("button", { name: "Remove api" });
    remove.focus();
    fireEvent.click(remove);
    expect(document.activeElement).toBe(field);
  });
});

describe("automation and access", () => {
  it("offers the PM switch when an agent could run", async () => {
    answer(SETUP_OK);
    render(<NewProjectPage />);
    toAccess();

    expect(await screen.findByRole("switch", { name: /PM agent/ })).toBeTruthy();
  });

  it("explains instead of offering it when the instance has no key", async () => {
    answer({ ...SETUP_OK, pmAvailable: false });
    render(<NewProjectPage />);
    toAccess();

    await waitFor(() => expect(screen.getByText(/needs a model key. Add one in Settings → AI key,/)).toBeTruthy());
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("searches only from two letters, and adds a person as a member", async () => {
    answer(SETUP_OK, PEOPLE);
    render(<NewProjectPage />);
    toAccess();
    const search = await screen.findByRole("combobox");

    vi.useFakeTimers();
    type(search, "a");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    vi.useRealTimers();
    expect(api.get.mock.calls.some(([url]) => String(url).includes("setup/people"))).toBe(false);

    type(search, "an");
    fireEvent.click(await screen.findByRole("option", { name: /Anna K/ }));

    expect((screen.getByLabelText("Access for anna") as HTMLSelectElement).value).toBe("member");
    expect(api.get).toHaveBeenCalledWith("/api/projects/setup/people?q=an");
  });

  it("does not offer a person who is already on the list", async () => {
    answer(SETUP_OK, PEOPLE);
    render(<NewProjectPage />);
    toAccess();
    const search = await screen.findByRole("combobox");
    type(search, "an");
    fireEvent.click(await screen.findByRole("option", { name: /Anna K/ }));

    type(search, "an");

    expect((await screen.findAllByText("Already on the list")).length).toBeGreaterThan(0);
  });
});

describe("creating the project", () => {
  it("sends only the basics when the person clicked straight through, as the old form did", async () => {
    api.post.mockResolvedValue({ key: "ORB" });
    render(<NewProjectPage />);
    toReview();

    fireEvent.click(button("Create Project"));

    await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/projects/ORB"));
    const [url, body] = lastPost();
    expect(url).toBe("/api/projects");
    expect(Object.keys(body).sort()).toEqual(["description", "key", "name"]);
    expect(body).toMatchObject({ name: "Orbit", key: "ORB" });
  });

  it("sends the preset, the fields and the people that were chosen", async () => {
    answer(SETUP_OK, PEOPLE);
    api.post.mockResolvedValue({ key: "ORB" });
    render(<NewProjectPage />);
    toWorkflow();
    fireEvent.click(screen.getByRole("radio", { name: /^Simple/ }));
    fireEvent.click(button("Skip"));
    fireEvent.click(
      within(screen.getByRole("group", { name: "Categories to start with" })).getByRole("button", {
        name: "Start empty",
      })
    );
    fireEvent.click(button("Skip"));
    type(screen.getByLabelText("Repository URL"), "https://github.com/acme/orbit");
    fireEvent.click(await screen.findByRole("switch", { name: /PM agent/ }));
    type(screen.getByRole("combobox"), "an");
    fireEvent.click(await screen.findByRole("option", { name: /Anna K/ }));
    fireEvent.change(screen.getByLabelText("Access for anna"), { target: { value: "owner" } });
    fireEvent.click(button("Skip"));

    fireEvent.click(button("Create Project"));

    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const [, body] = lastPost();
    expect(body.columns).toEqual([
      { label: "Backlog", role: "backlog", color: "#6b7280", triggersPmReview: false },
      { label: "To Do", role: "approved", color: "#3b82f6", triggersPmReview: false },
      { label: "In Progress", role: "active", color: "#f59e0b", triggersPmReview: false },
      { label: "Done", role: "done", color: "#22c55e", triggersPmReview: false },
    ]);
    expect(body.categories).toEqual([]);
    expect(body.repositoryUrl).toBe("https://github.com/acme/orbit");
    expect(body.pm).toEqual({ enabled: true });
    expect(body.access).toEqual([{ userId: "64b0000000000000000000a1", relation: "owner" }]);
  });

  // BP-1035: the sidebar reads its list once, so a board made here was missing from it until a reload
  it("re-reads the project list before it opens the board", async () => {
    const order: string[] = [];
    api.post.mockResolvedValue({ key: "ORB" });
    projectsState.reload.mockImplementation(async () => {
      order.push("reload");
    });
    nav.push.mockImplementation(() => order.push("push"));
    render(<NewProjectPage />);
    toReview();

    fireEvent.click(button("Create Project"));

    await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/projects/ORB"));
    expect(order).toEqual(["reload", "push"]);
  });

  it("leaves the list alone and says nothing was saved when the create is refused", async () => {
    api.post.mockRejectedValue(new Error("Key taken"));
    render(<NewProjectPage />);
    toReview();

    fireEvent.click(button("Create Project"));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Key taken");
    expect(alert.textContent).toContain("Nothing was saved");
    expect(projectsState.reload).not.toHaveBeenCalled();
    expect(nav.push).not.toHaveBeenCalled();
  });

  it("cannot be created from Review while the custom board is broken", () => {
    render(<NewProjectPage />);
    toWorkflow();
    fireEvent.click(screen.getByRole("radio", { name: /^Custom/ }));
    fireEvent.click(screen.getByRole("button", { name: "Remove Done" }));
    fireEvent.click(screen.getByRole("button", { name: /^Review/ }));

    expect(button("Create Project").disabled).toBe(true);
    fireEvent.submit(button("Create Project").closest("form")!);
    expect(api.post).not.toHaveBeenCalled();
  });
});

describe("saying why it cannot go on", () => {
  it("names what is wrong with a key that is not taken", () => {
    render(<NewProjectPage />);
    type(nameField(), "Orbit");

    type(keyField(), "2fa");

    const reason = document.getElementById("project-key-problem");
    expect(reason?.textContent).toMatch(/starts with a letter/);
    expect(keyField().getAttribute("aria-describedby")).toContain("project-key-problem");
    expect(keyField().getAttribute("aria-invalid")).toBe("true");
    expect(button(/^Next: Workflow/).disabled).toBe(true);
  });

  it("says nothing before anything was typed", () => {
    render(<NewProjectPage />);

    expect(document.getElementById("project-key-problem")).toBeNull();
    expect(keyField().getAttribute("aria-invalid")).toBeNull();
  });

  it("does not let Skip apply a custom board that cannot be made", () => {
    render(<NewProjectPage />);
    toWorkflow();
    fireEvent.click(screen.getByRole("radio", { name: /^Custom/ }));

    fireEvent.click(screen.getByRole("button", { name: "Remove Done" }));

    expect(button("Skip").disabled).toBe(true);
  });
});

describe("Enter", () => {
  it("is Next in the name and the key, and nothing in a column row", () => {
    render(<NewProjectPage />);

    expect(fireEvent.keyDown(nameField(), { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(keyField(), { key: "Enter" })).toBe(true);

    type(nameField(), "Orbit");
    fireEvent.click(button(/^Next: Workflow/));
    fireEvent.click(screen.getByRole("radio", { name: /^Custom/ }));
    expect(fireEvent.keyDown(screen.getAllByLabelText("Column name")[0], { key: "Enter" })).toBe(false);
  });
});

describe("the custom columns", () => {
  function custom() {
    render(<NewProjectPage />);
    toWorkflow();
    fireEvent.click(screen.getByRole("radio", { name: /^Custom/ }));
  }
  const names = () => screen.getAllByLabelText("Column name").map((i) => (i as HTMLInputElement).value);

  it("moves a column and keeps focus on the same button of the same column", () => {
    custom();

    fireEvent.click(screen.getByRole("button", { name: "Move To Do down" }));

    expect(names()).toEqual(["Backlog", "In Progress", "To Do", "Done"]);
    expect((document.activeElement as HTMLElement).getAttribute("aria-label")).toBe("Move To Do down");
  });

  it("carries focus to the neighbour when a column is removed", () => {
    custom();

    fireEvent.click(screen.getByRole("button", { name: "Remove Done" }));

    expect(names()).toEqual(["Backlog", "To Do", "In Progress"]);
    expect((document.activeElement as HTMLInputElement).value).toBe("In Progress");
  });

  it("stops adding at twelve columns", () => {
    custom();
    for (let i = 0; i < 8; i++) {
      type(screen.getByLabelText("New column name"), `Extra ${i}`);
      fireEvent.click(button("Add column"));
    }
    expect(names()).toHaveLength(12);

    type(screen.getByLabelText("New column name"), "One too many");

    expect(button("Add column").disabled).toBe(true);
    fireEvent.keyDown(screen.getByLabelText("New column name"), { key: "Enter" });
    expect(names()).toHaveLength(12);
  });
});

describe("the people search", () => {
  async function opened(people: unknown = PEOPLE) {
    answer(SETUP_OK, people);
    render(<NewProjectPage />);
    toAccess();
    return screen.findByRole("combobox");
  }

  it("is driven by the arrow keys and Enter, which does not leave the step", async () => {
    const search = await opened();
    type(search, "an");
    await screen.findByRole("option");

    fireEvent.keyDown(search, { key: "ArrowDown" });
    const prevented = !fireEvent.keyDown(search, { key: "Enter" });

    expect(prevented).toBe(true);
    expect(screen.getByLabelText("Access for anna")).toBeTruthy();
    expect(stepHeading()).toBe("Automation & access");
    expect(document.activeElement).toBe(search);
  });

  it("closes on a tap outside it, and on Escape", async () => {
    const search = await opened();
    type(search, "an");
    await screen.findByRole("option");

    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByRole("option")).toBeNull());

    type(search, "ann");
    await screen.findByRole("option");
    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.queryByRole("option")).toBeNull();
  });

  it("announces a new result after an add has been announced", async () => {
    const search = await opened();
    type(search, "an");
    fireEvent.click(await screen.findByRole("option"));
    expect(screen.getAllByRole("status").map((el) => el.textContent).join(" ")).toContain("added as a member");

    // Everything the search can find is on the list now
    type(search, "an");

    await waitFor(() => {
      const statuses = screen.getAllByRole("status").map((el) => el.textContent);
      expect(statuses.some((t) => t?.includes("Already on the list"))).toBe(true);
    });
    expect(screen.getAllByRole("status").map((el) => el.textContent).join(" ")).not.toContain("added as a member");
  });

  it("does not pick the option Escape closed", async () => {
    const search = await opened();
    type(search, "an");
    await screen.findByRole("option");
    fireEvent.keyDown(search, { key: "ArrowDown" });

    fireEvent.keyDown(search, { key: "Escape" });
    fireEvent.keyDown(search, { key: "Enter" });

    expect(screen.queryByLabelText("Access for anna")).toBeNull();
  });

  it("says so when the search fails, outside the list of people", async () => {
    api.get.mockImplementation(async (url: string) => {
      if (url === "/api/projects/setup") return SETUP_OK;
      throw new Error("down");
    });
    render(<NewProjectPage />);
    toAccess();
    const search = await screen.findByRole("combobox");

    type(search, "an");

    expect((await screen.findAllByText(/Could not search/)).length).toBeGreaterThan(0);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("removes a person and puts focus back in the search", async () => {
    const search = await opened();
    type(search, "an");
    fireEvent.click(await screen.findByRole("option"));

    // Pressed the way a person presses it: the button has the focus, and it is about to go away
    const remove = screen.getByRole("button", { name: "Remove anna" });
    remove.focus();
    fireEvent.click(remove);

    expect(screen.queryByLabelText("Access for anna")).toBeNull();
    expect(document.activeElement).toBe(search);
  });

  it("shows the first three and the rest as a count on Review", async () => {
    const four = ["anna", "piotr", "marta", "tomek"].map((username, i) => ({
      _id: `64b0000000000000000000b${i}`,
      username,
      fullName: username.toUpperCase(),
    }));
    const search = await opened(four);
    for (let i = 0; i < 4; i++) {
      type(search, "a");
      type(search, "ab");
      type(search, "");
      type(search, "an");
      // The listbox's options, not the <option>s of the access selects of people already added
      const found = within(await screen.findByRole("listbox")).getAllByRole("option");
      expect(found).toHaveLength(4 - i);
      fireEvent.click(found[0]);
    }

    fireEvent.click(button("Skip"));

    expect(stepHeading()).toBe("Review");
    expect(screen.getByText(/and 2 more/)).toBeTruthy();
  });
});

describe("the PM agent", () => {
  it("says it is looking while the instance has not answered", () => {
    render(<NewProjectPage />);
    toAccess();

    expect(screen.getByText(/Checking whether the PM agent can run/)).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("says so when the instance could not be asked", async () => {
    api.get.mockRejectedValue(new Error("down"));
    render(<NewProjectPage />);
    toAccess();

    expect(await screen.findByText(/Could not check whether the PM agent can run/)).toBeTruthy();
  });

  it.each([
    ["an administrator has locked it", { pmLocked: true }, /switched its AI key off for this organisation\. Add your own key in Settings → AI key\./],
    ["the plan does not include it", { pmNeedsPlan: true }, /needs a plan with managed AI, or your own key in Settings → AI key\./],
    ["its key cannot be read", { pmKeyUnreadable: true }, /cannot be read\. Fix it in Settings → AI key\./],
    [
      "several things are wrong, the lock is what is said",
      { pmLocked: true, pmKeyUnreadable: true, pmNeedsPlan: true },
      /switched its AI key off for this organisation\. Add your own key in Settings → AI key\./,
    ],
    [
      "the key is unreadable and a plan is needed, the key is what is said",
      { pmKeyUnreadable: true, pmNeedsPlan: true },
      /cannot be read/,
    ],
  ])("explains it when %s", async (_why, reason, message) => {
    answer({ ...SETUP_OK, pmAvailable: false, ...reason });
    render(<NewProjectPage />);
    toAccess();

    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
  });
});

describe("the create", () => {
  it("is made once however many times the button is pressed", async () => {
    let finish: (v: unknown) => void = () => {};
    api.post.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    render(<NewProjectPage />);
    toReview();

    fireEvent.click(button("Create Project"));
    fireEvent.click(button("Creating..."));
    fireEvent.click(button("Creating..."));
    await act(async () => finish({ key: "ORB" }));

    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it("brings the refusal into view where the action is", async () => {
    api.post.mockRejectedValue(new Error("Key taken"));
    render(<NewProjectPage />);
    toReview();

    fireEvent.click(button("Create Project"));

    const alert = await screen.findByRole("alert");
    await waitFor(() => expect(document.activeElement).toBe(alert));
  });

  it("goes back from Basics with Cancel", () => {
    render(<NewProjectPage />);

    fireEvent.click(button("Cancel"));

    expect(nav.back).toHaveBeenCalled();
  });
});
