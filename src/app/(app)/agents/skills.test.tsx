// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import type { ApiSkill, ApiSkillSummary } from "@/types";

const { api, who } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() },
  who: { isAdmin: true },
}));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ isAdmin: who.isAdmin }) }));
vi.mock("@/hooks/use-projects", () => ({ useProjects: () => ({ projects: [] }) }));
vi.mock("./store", () => ({ useStore: () => ({ loading: false, allAgents: [], allSteps: [], allGates: [] }) }));

const { default: AgentsPage } = await import("./page");
const { useSkills } = await import("./skills-store");

const URL = "/api/skills";
const HOSTILE = '<img src=x onerror="alert(1)">';
const summary: ApiSkillSummary = {
  _id: "s1",
  name: "release-notes",
  description: HOSTILE,
  source: { kind: "manual", address: "", commit: "" },
  revision: 4,
  editedBy: { username: "anna", fullName: "Anna" },
  editedAt: "2027-01-02T10:00:00.000Z",
  files: [{ path: "SKILL.md", bytes: 1024 }, { path: "a.md", bytes: 1024 }],
  bytes: 2048,
};
const detail: ApiSkill = { ...summary, files: [{ path: "a.md", text: "A", bytes: 1 }, { path: "SKILL.md", text: HOSTILE, bytes: 5 }] };

let stored: ApiSkillSummary[];
beforeEach(() => {
  vi.clearAllMocks();
  who.isAdmin = true;
  stored = [summary];
  api.get.mockImplementation(async (url: string) => (url === URL ? stored : detail));
  api.post.mockResolvedValue(detail);
  api.put.mockResolvedValue(detail);
  api.del.mockResolvedValue({ ok: true });
});
afterEach(cleanup);

const button = (name: string) => screen.getByRole("button", { name });
const inDialog = (name: string) => within(screen.getByRole("dialog")).getByRole("button", { name });
const openTab = async () => {
  render(<AgentsPage />);
  fireEvent.click(screen.getByRole("tab", { name: "Skills" }));
  await screen.findByText("release-notes");
};
const openSkill = async () => {
  await openTab();
  fireEvent.click(button("release-notes"));
  await screen.findByLabelText("Instructions (SKILL.md)");
};
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const valueOf = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;

describe("the skills tab", () => {
  it("is read when it is first opened, and once", async () => {
    render(<AgentsPage />);
    expect(api.get).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "Skills" }));
    await screen.findByText("release-notes");
    fireEvent.click(screen.getByRole("tab", { name: "Steps" }));
    fireEvent.click(screen.getByRole("tab", { name: "Skills" }));
    expect(api.get.mock.calls).toEqual([[URL]]);
  });

  it("says which skill cannot be used and why, until it is repaired", async () => {
    stored = [{ ...summary, unusable: "SKILL.md sets up hooks on line 2" }];
    await openTab();
    expect(screen.getByText("Cannot be used: SKILL.md sets up hooks on line 2")).toBeTruthy();
    fireEvent.click(button("release-notes"));
    await screen.findByLabelText("Instructions (SKILL.md)");
    stored = [summary];
    type("Description", "Repaired.");
    await act(async () => void fireEvent.click(inDialog("Save")));
    expect(screen.queryByText(/Cannot be used/)).toBeNull();
  });

  it("lists each skill with its size, what the library uses of its limits, and who does not read it yet", async () => {
    await openTab();
    expect(screen.getByText("2 files · 2 KB")).toBeTruthy();
    expect(screen.getByTestId("skills-usage").textContent).toBe("1 of 30 skills, 2 KB of 10 MB");
    expect(screen.getByText("Instructions for agents.")).toBeTruthy();
  });

  it("shows a skill's words as text", async () => {
    await openTab();
    expect(screen.getByText(HOSTILE)).toBeTruthy();
    expect(document.querySelector("img")).toBeNull();
  });

  it("says when the list could not be read, and reads it again", async () => {
    api.get.mockRejectedValueOnce(new Error("no"));
    render(<AgentsPage />);
    fireEvent.click(screen.getByRole("tab", { name: "Skills" }));
    await screen.findByTestId("skills-error");
    expect(screen.queryByText("No skills yet.")).toBeNull();
    fireEvent.click(button("Retry"));
    expect(await screen.findByText("release-notes")).toBeTruthy();
  });

  it("keeps the list it has when a later read fails, and says so", async () => {
    await openTab();
    api.get.mockRejectedValueOnce(new Error("no"));
    fireEvent.click(button("Delete release-notes"));
    fireEvent.click(inDialog("Delete"));
    const stale = await screen.findByTestId("skills-stale");
    expect(screen.getByText("2 files · 2 KB")).toBeTruthy();
    fireEvent.click(within(stale).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByTestId("skills-stale")).toBeNull());
  });

  it("is not put back by an older answer that arrives late", async () => {
    const answers: ((rows: ApiSkillSummary[]) => void)[] = [];
    api.get.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const { result } = renderHook(() => useSkills(true));
    act(() => void result.current.reload());
    await act(async () => answers[1]([]));
    await act(async () => answers[0]([summary]));
    expect(result.current.skills).toEqual([]);
  });
});

describe("somebody who is not an admin", () => {
  beforeEach(() => {
    who.isAdmin = false;
  });

  it("sees the skills, who writes them, and no way to add or delete one", async () => {
    await openTab();
    expect(screen.getByText("An admin authors skills")).toBeTruthy();
    for (const name of ["New Skill", "Delete release-notes"]) expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it("reads a skill whole and changes nothing in it", async () => {
    await openSkill();
    expect(screen.getByText("Only an admin can change this skill.")).toBeTruthy();
    expect(valueOf("Instructions (SKILL.md)")).toBe(HOSTILE);
    expect(valueOf("File Name")).toBe("a.md");
    const fields = screen.getByRole("dialog").querySelectorAll<HTMLInputElement>("input, textarea");
    expect([...fields].map((field) => field.readOnly)).toEqual([true, true, true, true, true]);
    for (const name of ["Save", "+ Add File", "Remove a.md"]) expect(screen.queryByRole("button", { name })).toBeNull();
    fireEvent.click(inDialog("Done"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("a new skill", () => {
  const openNew = async () => {
    await openTab();
    fireEvent.click(button("New Skill"));
  };

  it("takes the name and description out of a pasted SKILL.md, and is saved whole", async () => {
    await openNew();
    const text = "---\nname: review\ndescription: Reviews a change\n---\nLook.";
    type("Instructions (SKILL.md)", text);
    expect([valueOf("Name"), valueOf("Description")]).toEqual(["review", "Reviews a change"]);

    fireEvent.click(button("+ Add File"));
    type("File Name", "references/a.md");
    type("Text", "A");
    fireEvent.click(inDialog("Create"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.post).toHaveBeenCalledWith(URL, {
      name: "review",
      description: "Reviews a change",
      files: [{ path: "SKILL.md", text }, { path: "references/a.md", text: "A" }],
    });
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it("keeps a name already typed", async () => {
    await openNew();
    type("Name", "mine");
    type("Description", "my words");
    type("Instructions (SKILL.md)", "---\nname: theirs\ndescription: their words\n---\n");
    expect([valueOf("Name"), valueOf("Description")]).toEqual(["mine", "my words"]);
  });

  it("names the number of files it may hold once it holds that many", async () => {
    await openNew();
    for (let i = 1; i < 80; i++) fireEvent.click(button("+ Add File"));
    expect(screen.queryByRole("button", { name: "+ Add File" })).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("At most 80 files, SKILL.md included.");
  });

  it("says what is wrong without asking the server, and keeps what was typed", async () => {
    await openNew();
    type("Name", "Bad Name");
    fireEvent.click(inDialog("Create"));
    expect((await screen.findByRole("alert")).textContent).toMatch(/lower-case letters/);
    expect(api.post).not.toHaveBeenCalled();
    expect(valueOf("Name")).toBe("Bad Name");
  });

  it("cuts nothing that is pasted into a field with a limit", async () => {
    await openNew();
    fireEvent.click(button("+ Add File"));
    for (const field of ["Name", "Description", "File Name"]) {
      expect(screen.getByLabelText(field).getAttribute("maxlength"), field).toBeNull();
    }
  });

  it("says a description is too long and keeps what was pasted", async () => {
    await openNew();
    const long = "d".repeat(1025);
    type("Name", "review");
    type("Description", long);
    fireEvent.click(inDialog("Create"));
    expect((await screen.findByRole("alert")).textContent).toBe("The description may have at most 1024 characters");
    expect(valueOf("Description")).toBe(long);
    expect(api.post).not.toHaveBeenCalled();
  });

  it.each([
    ["called off", async () => void fireEvent.keyDown(document, { key: "Escape" })],
    ["created", async () => {
      type("Name", "review");
      type("Description", "d");
      type("Instructions (SKILL.md)", "Look.");
      fireEvent.click(inDialog("Create"));
    }],
  ])("gives the focus back to New Skill once it is %s", async (_how, finish) => {
    await openTab();
    const action = button("New Skill");
    action.focus();
    fireEvent.click(action);
    await finish();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(action);
  });

  it("moves the focus into a file it adds, and to + Add File when one is removed, at the last one too", async () => {
    await openNew();
    for (let i = 1; i < 80; i++) fireEvent.click(button("+ Add File"));
    const names = screen.getAllByLabelText("File Name");
    expect(document.activeElement).toBe(names[78]);
    fireEvent.click(button("Remove file 3"));
    expect(document.activeElement).toBe(button("+ Add File"));
  });

  it("starts empty the next time", async () => {
    await openNew();
    type("Name", "left-behind");
    fireEvent.click(inDialog("Cancel"));
    fireEvent.click(button("New Skill"));
    expect(valueOf("Name")).toBe("");
  });
});

describe("an opened skill", () => {
  it("says who edited it last and when", async () => {
    await openSkill();
    expect(screen.getByText("Edited by anna on 2 Jan 2027")).toBeTruthy();
  });

  it("does not jump to a file it holds", async () => {
    await openSkill();
    expect(screen.getByLabelText("File Name")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
  });

  it("covers the page while it is read, so nothing else can be opened over it", async () => {
    let answer!: (skill: ApiSkill) => void;
    await openTab();
    api.get.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    fireEvent.click(button("release-notes"));
    expect(within(screen.getByRole("dialog", { name: "release-notes" })).queryByRole("textbox")).toBeNull();
    await act(async () => answer(detail));
    expect(valueOf("Name")).toBe("release-notes");
  });

  it("says why it could not be read, and reads it again", async () => {
    await openTab();
    api.get.mockRejectedValueOnce(new Error("Skill not found"));
    fireEvent.click(button("release-notes"));
    expect((await screen.findByTestId("skill-error")).textContent).toContain("Skill not found");
    expect(api.get.mock.calls.map(([url]) => url)).toEqual([URL, `${URL}/s1`, URL]);
    fireEvent.click(inDialog("Retry"));
    expect(await screen.findByLabelText("Instructions (SKILL.md)")).toBeTruthy();
  });

  it("is saved on the version that was read, and a refusal stands beside the text", async () => {
    await openSkill();
    expect(valueOf("Instructions (SKILL.md)")).toBe(HOSTILE);
    fireEvent.click(button("Remove a.md"));
    type("Instructions (SKILL.md)", "New");
    api.put.mockRejectedValueOnce(new Error("Somebody else changed this skill"));
    stored = [{ ...summary, revision: 5, description: "theirs" }];
    fireEvent.click(inDialog("Save"));
    expect((await screen.findByRole("alert")).textContent).toBe("Somebody else changed this skill");
    expect(api.put).toHaveBeenCalledWith(`${URL}/s1`, { name: "release-notes", description: HOSTILE, files: [{ path: "SKILL.md", text: "New" }], revision: 4 });
    expect(valueOf("Instructions (SKILL.md)")).toBe("New");
    expect(screen.getByText("theirs")).toBeTruthy();
  });
});

describe("a skill of many files", () => {
  const many = (count: number): ApiSkill => ({
    ...detail,
    files: [...detail.files.slice(1), ...Array.from({ length: count - 1 }, (_, at) => ({ path: `f${at}.md`, text: `text ${at}`, bytes: 6 }))],
  });
  const openMany = async (count: number) => {
    api.get.mockImplementation(async (url: string) => (url === URL ? stored : many(count)));
    await openSkill();
  };

  it("opens with the names of its files alone, each opening on its own, and is saved whole", async () => {
    await openMany(11);
    expect(screen.queryByLabelText("File Name")).toBeNull();
    expect(screen.getAllByRole("button", { name: /^f\d+\.md$/ }).map((row) => row.getAttribute("aria-expanded"))).toEqual(Array(10).fill("false"));
    fireEvent.click(button("f3.md"));
    type("Text", "changed");
    fireEvent.click(button("f3.md"));
    expect(screen.queryByLabelText("Text")).toBeNull();
    fireEvent.click(button("+ Add File"));
    expect(document.activeElement).toBe(screen.getByLabelText("File Name"));
    type("File Name", "new.md");
    fireEvent.click(inDialog("Save"));
    await waitFor(() => expect(api.put).toHaveBeenCalled());
    const sent = (api.put.mock.calls[0][1] as ApiSkill).files;
    expect(sent.map(({ path }) => path)).toEqual([...many(11).files.map(({ path }) => path), "new.md"]);
    expect([sent[3].text, sent[4].text]).toEqual(["text 2", "changed"]);
  });

  it.each([10, 11])("marks the scripts among its files, by name or first line, with %i files", async (count) => {
    const files = many(count).files.with(2, { path: "run.py", text: "x", bytes: 1 }).with(4, { path: "tool", text: "#!/bin/sh", bytes: 9 });
    api.get.mockImplementation(async (url: string) => (url === URL ? stored : { ...many(count), files }));
    await openSkill();
    const marked = screen.getAllByRole("group").filter((group) => within(group).queryByText("Script"));
    expect(marked.map((group) => group.querySelector("legend")?.textContent)).toEqual(["run.py", "tool"]);
  });

  it("opens with every file while there are ten", async () => {
    await openMany(10);
    expect(screen.getAllByLabelText("File Name")).toHaveLength(9);
    expect(screen.queryByRole("button", { name: "f3.md" })).toBeNull();
  });
});

describe("a save on its way", () => {
  it("holds the dialog until it is answered, and puts the focus back on Save when it is refused", async () => {
    let refuse!: (error: Error) => void;
    await openSkill();
    api.put.mockImplementationOnce(() => new Promise((_resolve, reject) => (refuse = reject)));
    inDialog("Save").focus();
    fireEvent.click(inDialog("Save"));
    expect(inDialog("Saving…")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(inDialog("Close dialog"));
    expect(screen.getByRole("dialog")).toBeTruthy();

    // A browser takes the focus off a button that is disabled; happy-dom leaves it there
    screen.getByLabelText("Name").focus();
    screen.getByLabelText("Name").blur();
    expect(document.activeElement).toBe(document.body);
    await act(async () => refuse(new Error("no")));
    expect(document.activeElement).toBe(inDialog("Save"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("holds the new one too", async () => {
    await openTab();
    fireEvent.click(button("New Skill"));
    api.post.mockImplementationOnce(() => new Promise(() => {}));
    type("Name", "review");
    type("Description", "d");
    type("Instructions (SKILL.md)", "Look.");
    fireEvent.click(inDialog("Create"));
    await screen.findByRole("button", { name: "Creating…" });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("leaves the focus where somebody has put it meanwhile", async () => {
    let refuse!: (error: Error) => void;
    await openSkill();
    api.put.mockImplementationOnce(() => new Promise((_resolve, reject) => (refuse = reject)));
    fireEvent.click(inDialog("Save"));
    screen.getByLabelText("Description").focus();
    await act(async () => refuse(new Error("no")));
    expect(document.activeElement).toBe(screen.getByLabelText("Description"));
  });
});

describe("deleting a skill", () => {
  it("waits for the answer to the question, then leaves the focus on New Skill", async () => {
    await openTab();
    const cross = button("Delete release-notes");
    cross.focus();
    fireEvent.click(cross);
    expect(screen.getByRole("dialog", { name: "Delete release-notes?" })).toBeTruthy();
    expect(api.del).not.toHaveBeenCalled();
    stored = [];
    fireEvent.click(inDialog("Delete"));
    expect(await screen.findByText("No skills yet.")).toBeTruthy();
    expect(api.del).toHaveBeenCalledWith(`${URL}/s1`, { revision: 4 });
    await waitFor(() => expect(document.activeElement).toBe(button("New Skill")));
  });

  it("keeps the question open with the reason when it is refused", async () => {
    await openTab();
    api.del.mockRejectedValueOnce(new Error("Interactive session required"));
    fireEvent.click(button("Delete release-notes"));
    fireEvent.click(inDialog("Delete"));
    expect((await screen.findByRole("alert")).textContent).toBe("Interactive session required");
    expect(screen.getByText("2 files · 2 KB")).toBeTruthy();
  });
});
