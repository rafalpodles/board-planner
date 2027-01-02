// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { FoundSkill, FoundSkills } from "@/types";

const { api, who } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() },
  who: { isAdmin: true },
}));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ isAdmin: who.isAdmin }) }));
vi.mock("@/hooks/use-projects", () => ({ useProjects: () => ({ projects: [] }) }));
vi.mock("./store", () => ({ useStore: () => ({ loading: false, allAgents: [], allSteps: [], allGates: [] }) }));

const { default: AgentsPage } = await import("./page");

const ADDRESS = "https://github.com/acme/skills";
const HOSTILE = '<img src=x onerror="alert(1)">';
const C = "c".repeat(40);
const KB = 1024;
const skill = (name: string, over: Partial<FoundSkill> = {}): FoundSkill => ({
  path: `skills/${name}`,
  name,
  description: `About ${name}`,
  files: [{ path: "SKILL.md", bytes: 2 * KB, sha: "a".repeat(40), isScript: false }],
  filesMore: 0,
  bytes: 2 * KB,
  leftOut: [],
  leftOutMore: 0,
  problem: null,
  ...over,
});
const found = (skills: FoundSkill[], library = { skills: 0, bytes: 0 }): FoundSkills => ({
  address: ADDRESS,
  ref: "main",
  folder: "",
  commit: C,
  skills,
  library,
});

let look: FoundSkills;
let results: unknown;
beforeEach(() => {
  vi.clearAllMocks();
  who.isAdmin = true;
  look = found([skill("review"), skill("notes"), skill("taken", { problem: "Already in the library" })]);
  results = [];
  api.get.mockImplementation(async (url: string) => (url.startsWith("/api/skills/github/file") ? { text: HOSTILE } : []));
  api.post.mockImplementation(async (url: string) => (url.endsWith("/add") ? { results } : look));
});
afterEach(cleanup);

const dialog = () => within(screen.getByRole("dialog"));
const button = (name: string | RegExp) => dialog().getByRole("button", { name }) as HTMLButtonElement;
const box = (name: string) => dialog().getByRole("checkbox", { name }) as HTMLInputElement;
const openDialog = async () => {
  render(<AgentsPage />);
  fireEvent.click(screen.getByRole("tab", { name: "Skills" }));
  await screen.findByText("No skills yet.");
  fireEvent.click(screen.getByRole("button", { name: "Add from GitHub" }));
};
const find = async () => {
  await openDialog();
  fireEvent.change(dialog().getByLabelText("Address"), { target: { value: ADDRESS } });
  fireEvent.click(button("Find Skills"));
  await dialog().findByRole("list", { name: "Skills Found" });
};
const sent = () => api.post.mock.calls.filter(([url]) => url.endsWith("/add")).map(([, body]) => body);

describe("adding skills from GitHub", () => {
  it("is offered to an admin alone", async () => {
    who.isAdmin = false;
    render(<AgentsPage />);
    fireEvent.click(screen.getByRole("tab", { name: "Skills" }));
    await screen.findByText("No skills yet.");
    expect(screen.queryByRole("button", { name: "Add from GitHub" })).toBeNull();
  });

  it("is offered on the skills tab alone", () => {
    render(<AgentsPage />);
    expect(screen.queryByRole("button", { name: "Add from GitHub" })).toBeNull();
  });

  it("shows what was found with all that can be added ticked, and adds nothing by itself", async () => {
    await find();
    expect(dialog().getByText("3 skills on main")).toBe(document.activeElement);
    expect([box("review").checked, box("notes").checked, box("taken").checked, box("taken").disabled]).toEqual([true, true, false, true]);
    expect(dialog().getByText("Already in the library")).toBeTruthy();
    expect(button("Add 2 Skills").disabled).toBe(false);
    expect(sent()).toEqual([]);
  });

  it("adds the ticked ones in one request, at the commit that was shown, and closes", async () => {
    await find();
    fireEvent.click(box("notes"));
    results = [{ path: "skills/review", added: true }];
    fireEvent.click(button("Add 1 Skill"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent()).toEqual([{ address: ADDRESS, ref: "main", folder: "", commit: C, paths: ["skills/review"] }]);
    expect(api.get.mock.calls.filter(([url]) => url === "/api/skills")).toHaveLength(2);
  });

  it("keeps what was refused, with its reason, beside what was added", async () => {
    await find();
    results = [{ path: "skills/review", added: true }, { path: "skills/notes", added: false, error: "Already in the library" }];
    fireEvent.click(button("Add 2 Skills"));
    expect((await dialog().findByRole("alert")).textContent).toBe("notes not added.");
    expect(dialog().getByText("Added")).toBeTruthy();
    const words = document.getElementById(box("notes").getAttribute("aria-describedby")?.split(" ").at(-1) ?? "");
    expect(words?.textContent).toBe("Already in the library");
    expect([box("review").disabled, box("notes").checked]).toEqual([true, true]);
    fireEvent.click(button("Done"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("lets a refused one be unticked and ticked again", async () => {
    await find();
    results = [{ path: "skills/review", added: true }, { path: "skills/notes", added: false, error: "Could not be read" }];
    fireEvent.click(button("Add 2 Skills"));
    await dialog().findByRole("alert");
    fireEvent.click(box("notes"));
    expect([box("notes").checked, box("notes").disabled]).toEqual([false, false]);
    expect(dialog().getByText("Could not be read")).toBeTruthy();
    fireEvent.click(box("notes"));
    expect(button("Add 1 Skill").disabled).toBe(false);
  });

  it("counts the refused ones when there are several, and forgets them with the address", async () => {
    await find();
    results = [{ path: "skills/review", added: false, error: "Could not be read" }];
    fireEvent.click(button("Add 2 Skills"));
    expect((await dialog().findByRole("alert")).textContent).toBe("2 skills not added.");
    fireEvent.change(dialog().getByLabelText("Address"), { target: { value: `${ADDRESS}/` } });
    expect(dialog().queryByRole("alert")).toBeNull();
    fireEvent.click(button("Find Skills"));
    await dialog().findByRole("list", { name: "Skills Found" });
    expect(dialog().queryByText("Could not be read")).toBeNull();
  });

  it("tells two skills of one name apart, and lets one of them be added", async () => {
    look = found([skill("review", { path: "a/review" }), skill("review", { path: "b/review" }), skill("notes")]);
    await find();
    expect(dialog().getByText("Same name as a/review")).toBeTruthy();
    for (const path of ["a/review", "b/review"]) expect(dialog().getByText(path)).toBeTruthy();
    expect(dialog().queryByText("skills/notes")).toBeNull();
    const boxes = () => dialog().getAllByRole("checkbox", { name: "review" }) as HTMLInputElement[];
    expect(boxes().map(({ checked, disabled }) => [checked, disabled])).toEqual([[true, false], [false, true]]);
    fireEvent.click(boxes()[0]);
    fireEvent.click(boxes()[1]);
    expect(boxes().map(({ checked, disabled }) => [checked, disabled])).toEqual([[false, true], [true, false]]);
    expect(dialog().getByText("Same name as b/review")).toBeTruthy();
  });

  it("calls the repository itself the root folder", async () => {
    look = found([skill("review", { path: "" }), skill("review", { path: "b/review" })]);
    await find();
    expect(dialog().getByText("Root folder")).toBeTruthy();
    expect(dialog().getByText("Same name as the root folder")).toBeTruthy();
  });

  it("finds the skills on Enter", async () => {
    await openDialog();
    const address = dialog().getByLabelText("Address");
    fireEvent.keyDown(address, { key: "Enter" });
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.change(address, { target: { value: ADDRESS } });
    fireEvent.keyDown(address, { key: "Enter" });
    await dialog().findByRole("list", { name: "Skills Found" });
    fireEvent.keyDown(address, { key: "Enter" });
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it.each(["Cancel", "Close dialog"])("can be left with %s while it looks, and a late answer changes nothing", async (way) => {
    let answer: (value: unknown) => void = () => {};
    api.post.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await openDialog();
    fireEvent.change(dialog().getByLabelText("Address"), { target: { value: ADDRESS } });
    fireEvent.click(button("Find Skills"));
    await dialog().findByRole("button", { name: "Looking…" });
    fireEvent.click(button(way));
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => answer(look));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("cannot be left while it adds", async () => {
    await find();
    api.post.mockImplementation(() => new Promise(() => {}));
    fireEvent.click(button("Add 2 Skills"));
    await dialog().findByRole("button", { name: "Adding…" });
    expect(button("Cancel").disabled).toBe(true);
    fireEvent.click(button("Close dialog"));
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("unticks and ticks all at once, never one that cannot be added", async () => {
    await find();
    fireEvent.click(button("Clear All"));
    expect(button("Add Skills").disabled).toBe(true);
    fireEvent.click(button("Select All"));
    expect([box("review").checked, box("taken").checked]).toEqual([true, false]);
  });

  it("ticks only as many as the library has room for, and frees the room with a tick taken off", async () => {
    look = found([skill("review"), skill("notes")], { skills: 29, bytes: 0 });
    await find();
    expect([box("review").checked, box("notes").checked, box("notes").disabled]).toEqual([true, false, true]);
    expect(dialog().getByText("No room: at most 30 skills")).toBeTruthy();
    fireEvent.click(box("review"));
    expect(box("notes").disabled).toBe(false);
  });

  it("counts the library's size too", async () => {
    look = found([skill("review")], { skills: 1, bytes: 10 * 1024 * KB - 1 });
    await find();
    expect(dialog().getByText("No room: at most 10 MB")).toBeTruthy();
    expect(button("Add Skills").disabled).toBe(true);
  });

  it("reads a file as text, only when it is opened", async () => {
    look = found([
      skill("review", { description: HOSTILE, leftOut: [{ path: "logo.png", reason: "Type not supported" }], leftOutMore: 3, filesMore: 4 }),
    ]);
    await find();
    fireEvent.click(button(/^Files of review:/));
    expect(dialog().getByText("logo.png").textContent).toContain("Left out: type not supported");
    expect(dialog().getByText("3 more files left out")).toBeTruthy();
    expect(dialog().getByText("4 more files")).toBeTruthy();
    expect(button(/^Files of review:/).textContent).toBe("Files of review: 5 files, 2 KB, 4 left out");
    expect(api.get.mock.calls.some(([url]) => url.includes("/file?"))).toBe(false);
    fireEvent.click(button("SKILL.md"));
    await waitFor(() => expect(document.querySelector("pre")?.textContent).toBe(HOSTILE));
    expect(document.querySelector("img")).toBeNull();
    const query = new URLSearchParams(api.get.mock.calls.at(-1)?.[0].split("?")[1]);
    expect(Object.fromEntries(query)).toEqual({ address: ADDRESS, commit: C, path: "skills/review/SKILL.md", sha: "a".repeat(40) });
  });

  it("counts the scripts before the files are opened, and marks each", async () => {
    const file = (path: string, isScript: boolean) => ({ path, bytes: KB, sha: "b".repeat(40), isScript });
    look = found([skill("review", { files: [file("SKILL.md", false), file("run.py", true), file("tool", true), file("part.xsd", false)] })]);
    await find();
    fireEvent.click(button(/^Files of review: 4 files, 2 KB, 2 scripts$/));
    expect(dialog().getAllByText("Script").map((tag) => tag.parentElement?.querySelector("button")?.textContent)).toEqual(["run.py", "tool"]);
    fireEvent.click(button("run.py"));
    await waitFor(() => expect(document.querySelector("pre")?.textContent).toBe(HOSTILE));
  });

  it("says when a file could not be read, and reads it again", async () => {
    await find();
    fireEvent.click(button(/^Files of review:/));
    api.get.mockRejectedValueOnce(new Error("GitHub could not be read. Try again."));
    fireEvent.click(button("SKILL.md"));
    const failed = await dialog().findByTestId("found-file-error");
    expect(failed.textContent).toContain("GitHub could not be read.");
    const retry = within(failed).getByRole("button", { name: "Retry" });
    retry.focus();
    api.get.mockRejectedValueOnce(new Error("Still not."));
    fireEvent.click(retry);
    expect(dialog().getByTestId("found-file-error").contains(retry)).toBe(true);
    expect(document.activeElement?.contains(retry)).toBe(true);
    expect(document.activeElement).not.toBe(retry);
    await dialog().findByText("Still not.");
    await waitFor(() => expect(document.activeElement).toBe(retry));
    fireEvent.click(retry);
    await waitFor(() => expect(document.activeElement?.textContent).toBe(HOSTILE));
    expect(document.activeElement?.tagName).toBe("PRE");
  });

  it("says that there are none, and that the address was refused, and keeps the address", async () => {
    look = found([]);
    await openDialog();
    fireEvent.change(dialog().getByLabelText("Address"), { target: { value: ADDRESS } });
    fireEvent.click(button("Find Skills"));
    expect((await dialog().findByRole("alert")).textContent).toBe("No SKILL.md found there.");
    api.post.mockRejectedValueOnce(new Error("There is no such folder there."));
    fireEvent.click(button("Find Skills"));
    await waitFor(() => expect(dialog().getByRole("alert").textContent).toBe("There is no such folder there."));
    expect((dialog().getByLabelText("Address") as HTMLInputElement).value).toBe(ADDRESS);
  });

  it("drops what was found when the address is changed", async () => {
    await find();
    fireEvent.change(dialog().getByLabelText("Address"), { target: { value: `${ADDRESS}2` } });
    expect(dialog().queryByRole("list", { name: "Skills Found" })).toBeNull();
    expect(button("Find Skills").disabled).toBe(false);
  });
});

describe("a skill that came from GitHub", () => {
  it("links to its folder at its commit", async () => {
    const stored = {
      _id: "s1",
      name: "review",
      description: "d",
      source: { kind: "github", address: ADDRESS, ref: "main", path: "my skills/review", commit: C },
      revision: 1,
      editedBy: { username: "anna", fullName: "Anna" },
      editedAt: "2027-01-02T10:00:00.000Z",
      files: [{ path: "SKILL.md", text: "x", bytes: 1 }],
      bytes: 1,
    };
    api.get.mockImplementation(async (url: string) => (url === "/api/skills" ? [stored] : stored));
    render(<AgentsPage />);
    fireEvent.click(screen.getByRole("tab", { name: "Skills" }));
    fireEvent.click(await screen.findByRole("button", { name: "review" }));
    const link = await dialog().findByRole("link", { name: "From GitHub, ccccccc" });
    expect(link.getAttribute("href")).toBe(`${ADDRESS}/tree/${C}/my%20skills/review`);
  });
});
