// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ApiSkill, ApiSkillSummary, SkillCheck, SkillUpdate } from "@/types";

const { api, who } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() },
  who: { isAdmin: true },
}));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ isAdmin: who.isAdmin }) }));
vi.mock("@/hooks/use-projects", () => ({ useProjects: () => ({ projects: [] }) }));
vi.mock("./store", () => ({ useStore: () => ({ loading: false, allAgents: [], allSteps: [], allGates: [] }) }));

const { default: AgentsPage } = await import("./page");

const HOSTILE = '<img src=x onerror="alert(1)">';
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const skill = (name: string, over: Partial<ApiSkillSummary> = {}): ApiSkillSummary => ({
  _id: name,
  name,
  description: `About ${name}`,
  source: { kind: "github", address: "https://github.com/acme/skills", ref: "main", path: name, commit: OLD },
  revision: 3,
  editedBy: null,
  editedAt: "2027-01-02T10:00:00.000Z",
  files: [{ path: "SKILL.md", bytes: 3 }],
  bytes: 3,
  ...over,
});
const MANUAL = { kind: "manual", address: "", commit: "" } as const;
const text = (files: Record<string, string>, over = {}) => ({
  name: "review",
  description: "About review",
  files: Object.entries(files).map(([path, body]) => ({ path, text: body })),
  ...over,
});
const check = (skillId: string, over: Partial<SkillCheck> = {}): SkillCheck => ({ skillId, revision: 3, commit: null, problem: null, ...over });

let rows: ApiSkillSummary[];
let checks: SkillCheck[];
let update: SkillUpdate;
let detail: ApiSkill;
beforeEach(() => {
  vi.clearAllMocks();
  who.isAdmin = true;
  rows = [skill("notes"), skill("review")];
  checks = [check("notes"), check("review", { commit: NEW })];
  update = {
    revision: 3,
    commit: NEW,
    files: [{ path: "SKILL.md", sha: NEW }, { path: "new.md", sha: OLD }],
    before: text({ "SKILL.md": "one\ntwo", "old.md": "gone" }),
    after: text({ "SKILL.md": `one\n${HOSTILE}`, "new.md": "fresh" }),
    problem: null,
  };
  detail = { ...rows[1], files: [{ path: "SKILL.md", text: "now", bytes: 3 }], previous: text({ "SKILL.md": "then" }, { description: "Before" }) };
  api.get.mockImplementation(async (url: string) => (url === "/api/skills" ? rows : url.endsWith("/update") ? update : detail));
  api.post.mockImplementation(async (url: string) => (url.endsWith("/updates") ? { checks } : {}));
});
afterEach(cleanup);

const dialog = () => within(screen.getByRole("dialog"));
const button = (name: string | RegExp, inside: Pick<typeof screen, "getByRole"> = screen) => inside.getByRole("button", { name }) as HTMLButtonElement;
const openTab = async () => {
  render(<AgentsPage />);
  fireEvent.click(screen.getByRole("tab", { name: "Skills" }));
  await screen.findByText("About review");
};
const run = async () => {
  await openTab();
  fireEvent.click(button("Check for Updates"));
  await waitFor(() => expect(button("Check for Updates")).toBeTruthy());
};
const openUpdate = async () => {
  await run();
  fireEvent.click(button("Update Available for review"));
  await dialog().findByText(/ to bbbbbbb on main$/);
};
const lines = (label: string) =>
  [...dialog().getByRole("group", { name: `Changes in ${label}` }).children].map((line) => line.textContent?.replace(/^([+-])(Added|Removed): /, "$1"));

describe("checking for updates", () => {
  it("asks nothing until the button is pressed, and then marks the skills that have one", async () => {
    await openTab();
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(button("Check for Updates"));
    expect((await screen.findByText("1 update")).getAttribute("role")).toBe("status");
    expect(api.post.mock.calls).toEqual([["/api/skills/updates", {}, { relayed: true }]]);
    expect(screen.getAllByRole("button", { name: /^Update Available/ })).toHaveLength(1);
  });

  it.each([
    ["a member", () => { who.isAdmin = false; }],
    ["a library with no skill from GitHub", () => { rows = [skill("review", { source: MANUAL })]; }],
  ])("is not offered to %s", async (_who, arrange) => {
    arrange();
    await openTab();
    expect(screen.queryByRole("button", { name: "Check for Updates" })).toBeNull();
  });

  it("says when there is nothing new, and why a skill was not checked", async () => {
    checks = [check("notes"), check("review")];
    await run();
    expect(screen.getByRole("status").textContent).toBe("All up to date.");
    cleanup();
    checks = [check("notes", { problem: "Repository deleted or private." }), check("review", { commit: NEW })];
    await run();
    expect(screen.getByRole("status").textContent).toBe("1 update, 1 not checked");
    expect(screen.getByText("Repository deleted or private.")).toBeTruthy();
  });

  it("says why nothing was checked, and runs once however often it is pressed", async () => {
    let refuse: (error: Error) => void = () => {};
    api.post.mockImplementation(() => new Promise((_, reject) => (refuse = reject)));
    await openTab();
    button("Check for Updates").focus();
    fireEvent.click(button("Check for Updates"));
    fireEvent.click(button("Checking…"));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect([document.activeElement, button("Checking…").disabled]).toEqual([button("Checking…"), false]);
    await act(async () => refuse(new Error("Too many look-ups. Try again in 5 minutes.")));
    expect(screen.getByRole("alert").textContent).toBe("Too many look-ups. Try again in 5 minutes.");
  });

  it("drops what it said of a skill once that skill has another version", async () => {
    await run();
    rows = [skill("notes"), skill("review", { revision: 4, source: MANUAL })];
    fireEvent.click(button("review"));
    await dialog().findByLabelText("Instructions (SKILL.md)");
    fireEvent.change(dialog().getByLabelText("Instructions (SKILL.md)"), { target: { value: "mine" } });
    fireEvent.click(button("Save", dialog()));
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Update Available/ })).toBeNull());
  });
});

describe("the changes of an update", () => {
  it("are shown file by file, as text, before anything is taken", async () => {
    await openUpdate();
    expect(dialog().getByText("aaaaaaa to bbbbbbb on main")).toBe(document.activeElement);
    expect(lines("SKILL.md")).toEqual([" one", "-two", `+${HOSTILE}`]);
    expect(lines("new.md")).toEqual(["+fresh"]);
    expect(lines("old.md")).toEqual(["-gone"]);
    expect(["Changed", "New", "Removed"].map((state) => dialog().getAllByText(state).length)).toEqual([1, 1, 1]);
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it("are taken by the commit, the hashes and the version that were shown", async () => {
    await run();
    button("Update Available for review").focus();
    fireEvent.click(button("Update Available for review"));
    await dialog().findByText(/ to bbbbbbb on main$/);
    expect(dialog().queryByRole("button", { name: "Done" })).toBeNull();
    rows = [skill("notes"), skill("review", { revision: 4 })];
    fireEvent.click(button("Update", dialog()));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.post.mock.calls[1]).toEqual(["/api/skills/review/update", { revision: 3, commit: NEW, files: update.files }, { relayed: true }]);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("All up to date."));
    expect(document.activeElement).toBe(button("Check for Updates"));
  });

  it("stay open with the reason when they are refused", async () => {
    await openUpdate();
    api.post.mockRejectedValueOnce(new Error("No room: at most 1 MB"));
    fireEvent.click(button("Update", dialog()));
    expect((await dialog().findByRole("alert")).textContent).toBe("No room: at most 1 MB");
  });

  it("cannot be taken when they break a rule, which is named", async () => {
    update = { ...update, after: null, problem: "SKILL.md has hidden characters" };
    await run();
    fireEvent.click(button("Update Available for review"));
    expect((await dialog().findByRole("alert")).textContent).toBe("Cannot be updated. SKILL.md has hidden characters.");
    expect(dialog().queryByRole("button", { name: "Update" })).toBeNull();
    fireEvent.click(button("Done", dialog()));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("may be none by now", async () => {
    update = { ...update, after: update.before };
    await openUpdate();
    expect(dialog().getByText("Nothing has changed.")).toBeTruthy();
    expect(dialog().queryByRole("button", { name: "Update" })).toBeNull();
  });

  it("can be asked for again when GitHub did not answer", async () => {
    await run();
    api.get.mockRejectedValueOnce(new Error("GitHub could not be read. Try again."));
    fireEvent.click(button("Update Available for review"));
    expect((await dialog().findByTestId("update-error")).textContent).toContain("GitHub could not be read. Try again.");
    fireEvent.click(button("Retry", dialog()));
    expect(await dialog().findByText("aaaaaaa to bbbbbbb on main")).toBeTruthy();
  });
});

describe("a skill from GitHub that is open", () => {
  const open = async () => {
    await openTab();
    fireEvent.click(button("review"));
    await dialog().findByLabelText("Instructions (SKILL.md)");
  };

  it("says before saving that an edit ends its updates, and a skill written here does not", async () => {
    await open();
    expect(dialog().getByText("Saving a change ends its updates from GitHub.")).toBeTruthy();
    cleanup();
    detail = { ...detail, source: MANUAL };
    await open();
    expect(dialog().queryByText("Saving a change ends its updates from GitHub.")).toBeNull();
  });

  it("shows what the previous version would change, keeps what was typed on Cancel, and brings it back", async () => {
    await open();
    fireEvent.change(dialog().getByLabelText("Name"), { target: { value: "typed" } });
    fireEvent.click(button("Restore Previous Version", dialog()));
    expect(lines("SKILL.md")).toEqual(["-now", "+then"]);
    expect(lines("Description")).toEqual(["-About review", "+Before"]);
    expect(dialog().queryByRole("button", { name: "Save" })).toBeNull();
    fireEvent.click(button("Cancel", dialog()));
    expect((dialog().getByLabelText("Name") as HTMLInputElement).value).toBe("typed");
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(button("Restore Previous Version", dialog()));
    fireEvent.click(button("Restore", dialog()));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.post.mock.calls).toEqual([["/api/skills/review/restore", { revision: 3 }]]);
  });

  it.each([
    ["a skill that never had another", () => { detail = { ...detail, previous: null }; }],
    ["a member", () => { who.isAdmin = false; }],
  ])("offers no previous version to %s", async (_who, arrange) => {
    arrange();
    await open();
    expect(dialog().queryByRole("button", { name: "Restore Previous Version" })).toBeNull();
  });
});
