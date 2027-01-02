// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";

const { api, who } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() },
  who: { isAdmin: true },
}));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ isAdmin: who.isAdmin }) }));
vi.mock("@/hooks/use-projects", () => ({ useProjects: () => ({ projects: [] }) }));
vi.mock("next/navigation", () => ({ useParams: () => ({ agentId: "a1" }) }));

const { default: AgentEditorPage } = await import("./[agentId]/page");
const { useChosenSkills } = await import("./useComposition");

const skill = (_id: string, name: string) => ({
  _id,
  name,
  description: `About ${name}`,
  source: { kind: "manual", address: "", commit: "" },
  revision: 1,
  editedBy: null,
  editedAt: "2027-01-02T10:00:00.000Z",
  files: [{ path: "SKILL.md", bytes: 3 }],
  bytes: 3,
});
const IMPLEMENT = { _id: "b1", key: "implement", kind: "step", name: "Implement", description: "Writes it", builtIn: true, params: {} };
const COMPOSITION = { analysis: [], implementation: [{ key: "implement" }], verification: [], delivery: [] };

let agent: Record<string, unknown>;
let library: () => Promise<unknown>;
let workers: () => Promise<unknown>;

beforeEach(() => {
  vi.resetAllMocks();
  who.isAdmin = true;
  agent = { _id: "a1", name: "Ship it", description: "", scope: "global", composition: COMPOSITION, skills: ["s1"] };
  workers = async () => ({ outdatedWorkers: null });
  library = async () => [skill("s1", "notes"), skill("s2", "review")];
  api.get.mockImplementation((url: string) =>
    url === "/api/skills" ? library() : url.startsWith("/api/skills/workers") ? workers() : Promise.resolve(url.includes("/api/agent-blocks") ? [IMPLEMENT] : [agent])
  );
  api.put.mockImplementation(async (_url: string, body: object) => (agent = { ...agent, ...body }));
});
afterEach(cleanup);

const bucket = () => within(screen.getByTestId("bucket-skills"));
const button = (name: string) => screen.getByRole("button", { name });
const has = () => bucket().queryAllByRole("listitem").map((item) => item.textContent);
const open = async () => {
  render(<AgentEditorPage />);
  await screen.findByTestId("bucket-skills");
  await act(async () => {});
};
const guarded = () => {
  const leaving = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(leaving);
  return leaving.defaultPrevented;
};

describe("an agent's skills in the editor", () => {
  it("say that workers are too old to use them, once the agent has any", async () => {
    workers = async () => ({ outdatedWorkers: "all" });
    await open();
    expect(bucket().getByRole("status").textContent).toBe("Your workers need a newer version to use skills.");
    fireEvent.click(button("Remove notes"));
    expect(bucket().queryByRole("status")).toBeNull();
    fireEvent.click(button("Add review"));
    expect(bucket().getByRole("status")).toBeTruthy();

    cleanup();
    workers = async () => ({ outdatedWorkers: "some" });
    await open();
    expect(bucket().getByRole("status").textContent).toBe("Some workers need a newer version to use skills.");
  });

  it("ask about the owner's machines only, for a personal agent", async () => {
    const asked = () => api.get.mock.calls.map(([url]) => url).filter((url) => url.startsWith("/api/skills/workers"));
    await open();
    expect(asked()).toEqual(["/api/skills/workers"]);
    cleanup();
    api.get.mockClear();
    agent = { ...agent, scope: "user" };
    await open();
    expect(asked()).toEqual(["/api/skills/workers?own=1"]);
  });

  it("say nothing of workers that can use them, or where that could not be read", async () => {
    await open();
    expect(bucket().queryByRole("status")).toBeNull();
    cleanup();
    workers = async () => { throw new Error("down"); };
    await open();
    expect(bucket().queryByRole("status")).toBeNull();
  });

  it("are added from the library and taken off, each once, and saved with the steps", async () => {
    await open();
    expect(has()).toEqual(["notesAbout notes"]);
    expect(button("Added notes").getAttribute("aria-disabled")).toBe("true");

    fireEvent.click(button("Added notes"));
    fireEvent.click(button("Add review"));
    expect(has()).toEqual(["notesAbout notes", "reviewAbout review"]);
    fireEvent.click(button("Remove notes"));
    expect(has()).toEqual(["reviewAbout review"]);
    expect(button("Add notes")).toBeTruthy();

    await act(async () => fireEvent.click(button("Save")));
    expect(api.put.mock.calls).toEqual([["/api/agents/a1", { composition: COMPOSITION, skills: ["s2"], followUp: false }]]);
  });

  it("keep the focus on the button that added one", async () => {
    await open();
    button("Add review").focus();
    fireEvent.click(button("Add review"));
    expect(document.activeElement).toBe(button("Added review"));
    expect((button("Added review") as HTMLButtonElement).disabled).toBe(false);
  });

  it("are guarded while a change of them is not saved", async () => {
    await open();
    expect(guarded()).toBe(false);
    fireEvent.click(button("Add review"));
    expect(guarded()).toBe(true);
    fireEvent.click(button("Remove review"));
    expect(guarded()).toBe(false);
    fireEvent.click(button("Add review"));
    await act(async () => fireEvent.click(button("Save")));
    expect(guarded()).toBe(false);
  });

  it("are shown to somebody who may not edit the agent, without the controls", async () => {
    who.isAdmin = false;
    await open();
    expect(has()).toEqual(["notesAbout notes"]);
    expect(screen.queryByRole("button", { name: /notes|review/ })).toBeNull();
  });

  it("say when one is gone from the library, and let it be taken off", async () => {
    agent.skills = ["gone"];
    await open();
    expect(has()).toEqual(["Deleted skillNo longer in the library."]);
    fireEvent.click(button("Remove Deleted skill"));
    expect(bucket().getByText("Drag a skill here.")).toBeTruthy();
  });

  it("say which one cannot be used and why, before anything is saved", async () => {
    library = async () => [{ ...skill("s1", "notes"), unusable: "SKILL.md sets up hooks on line 2" }, skill("s2", "review")];
    await open();
    const marked = "notesCannot be used: SKILL.md sets up hooks on line 2";
    expect(has()).toEqual([marked]);
    expect(screen.getAllByText("Cannot be used: SKILL.md sets up hooks on line 2")).toHaveLength(2);
  });

  it("are not offered when they cannot be used, and one the agent has can still be taken off", async () => {
    const unusable = "SKILL.md sets up hooks on line 2";
    library = async () => [{ ...skill("s1", "notes"), unusable }, { ...skill("s2", "review"), unusable }];
    await open();
    expect(screen.queryByRole("button", { name: "Add review" })).toBeNull();
    expect(screen.getAllByText(`Cannot be used: ${unusable}`).some((each) => each.closest('[aria-roledescription="draggable"]'))).toBe(false);
    expect(button("Added notes")).toBeTruthy();
    fireEvent.click(button("Remove notes"));
    expect(screen.queryByRole("button", { name: "Add notes" })).toBeNull();
  });

  it("say that the library is empty, and offer none", async () => {
    agent.skills = [];
    library = async () => [];
    await open();
    expect(bucket().getByText("No skills in the library yet.")).toBeTruthy();
    expect(screen.getAllByRole("heading", { name: "Skills" })).toHaveLength(1);
  });

  it("say nothing of an empty library before it is read", async () => {
    agent.skills = [];
    library = () => new Promise(() => {});
    await open();
    expect(bucket().getByText("Loading the skills")).toBeTruthy();
    expect(bucket().queryByText(/No skills|Drag/)).toBeNull();
  });

  it("say why they were not saved, and stay as they were chosen", async () => {
    api.put.mockRejectedValue(new Error("An agent's skills may take at most 4 MB. These take 5 MB."));
    await open();
    fireEvent.click(button("Add review"));
    await act(async () => fireEvent.click(button("Save")));
    expect(screen.getByText(/^Not saved. An agent's skills may take at most 4 MB/)).toBeTruthy();
    expect(has()).toHaveLength(2);
    expect(guarded()).toBe(true);
  });

  it("say that they could not be read, rather than that there are none, and read them again", async () => {
    const working = library;
    library = async () => Promise.reject(new Error("network"));
    await open();
    expect(bucket().getByText("Failed to load the skills.")).toBeTruthy();
    expect(bucket().queryByText(/Deleted|No skills|Drag/)).toBeNull();
    library = working;
    await act(async () => fireEvent.click(bucket().getByRole("button", { name: "Retry" })));
    expect(has()).toEqual(["notesAbout notes"]);
  });
});

describe("useChosenSkills", () => {
  const hook = (source?: string[]) => renderHook((props: { source?: string[] }) => useChosenSkills(props.source), { initialProps: { source } });

  it("takes the agent's once it is read, and a newer agent's while nothing was changed here", () => {
    const { result, rerender } = hook();
    rerender({ source: ["s1"] });
    expect(result.current.chosen).toEqual(["s1"]);
    rerender({ source: ["s2"] });
    expect(result.current.chosen).toEqual(["s2"]);
  });

  it("keeps what was changed here when a newer agent arrives", () => {
    const { result, rerender } = hook(["s1"]);
    act(() => result.current.add("s3"));
    rerender({ source: ["s2"] });
    expect(result.current.chosen).toEqual(["s1", "s3"]);
  });
});
