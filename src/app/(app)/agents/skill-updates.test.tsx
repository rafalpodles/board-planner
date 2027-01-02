// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { parseSkillDraft } from "@/lib/skill-rules";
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
const check = (skillId: string, over: Partial<SkillCheck> = {}): SkillCheck => ({ skillId, revision: 3, commit: null, problem: null, reason: over.problem ? "failed" : null, ...over });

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
    leftOut: [],
    leftOutMore: 0,
    agents: 0,
  };
  detail = { ...rows[1], files: [{ path: "SKILL.md", text: "now", bytes: 3 }], previous: text({ "SKILL.md": "then" }, { description: "Before" }) };
  api.get.mockImplementation(async (url: string) => (url === "/api/skills" ? rows : url.endsWith("/update") ? update : detail));
  api.post.mockImplementation(async (url: string) => (url.endsWith("/updates") ? { checks } : { revision: 4 }));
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

  it("reads the list again with each check, so a skill somebody changed meanwhile is held against its own version", async () => {
    await openTab();
    expect(screen.queryByText("Not checked.")).toBeNull();
    rows = [skill("notes"), skill("review", { revision: 9 })];
    checks = [check("notes"), check("review", { revision: 9, commit: NEW })];
    fireEvent.click(button("Check for Updates"));
    expect(await screen.findByText("1 update")).toBeTruthy();
  });

  it("does not call a skill up to date that has no answer for its version", async () => {
    checks = [check("notes"), check("review", { revision: 2 })];
    await run();
    expect(screen.getByRole("status").textContent).toBe("1 not checked");
  });

  it("shows no fault in a skill that follows nothing, and does not count it", async () => {
    checks = [check("notes", { problem: "Added at one commit, so it has no updates.", reason: "fixed" }), check("review")];
    await run();
    expect(screen.getByRole("status").textContent).toBe("All up to date.");
    expect(screen.getByText("Added at one commit, so it has no updates.").className).not.toContain("danger");
  });

  it("says what was not reached, and keeps an update found before", async () => {
    await run();
    const waiting = { problem: "Not checked, try in 40 min.", reason: "waiting" } as const;
    checks = [check("notes", waiting), check("review", waiting)];
    fireEvent.click(button("Check for Updates"));
    expect(await screen.findByText("1 update, 1 not checked")).toBeTruthy();
    expect(screen.getAllByText("Not checked, try in 40 min.")).toHaveLength(1);
    expect(button("Update Available for review")).toBeTruthy();
  });

  it("says why a newer version cannot be taken, and offers none", async () => {
    checks = [check("notes", { problem: "Cannot be updated. tool is not a text file.", reason: "refused" }), check("review", { problem: "Repository deleted or private." })];
    await run();
    expect(screen.getByRole("status").textContent).toBe("1 cannot be updated, 1 not checked");
    expect(screen.getByText("Cannot be updated. tool is not a text file.").className).toContain("danger");
    expect(screen.queryByRole("button", { name: /^Update Available/ })).toBeNull();
  });

  it("lets go of an update whose folder is gone by the next check", async () => {
    await run();
    checks = [check("notes"), check("review", { problem: "Its folder was moved or deleted." })];
    fireEvent.click(button("Check for Updates"));
    expect(await screen.findByText("Its folder was moved or deleted.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Update Available/ })).toBeNull();
  });

  it("keeps the updates it found when a later check is refused whole", async () => {
    await run();
    api.post.mockRejectedValueOnce(new Error("Too many look-ups. Try again in 5 minutes."));
    fireEvent.click(button("Check for Updates"));
    await screen.findByText("Too many look-ups. Try again in 5 minutes.");
    expect(button("Update Available for review")).toBeTruthy();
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

  it.each([
    ["Description", { description: "Other" }, ["-About review", "+Other"]],
    ["Name", { name: "other" }, ["-review", "+other"]],
  ])("show a %s that changes where SKILL.md only loses a line", async (label, over, shown) => {
    const line = label.toLowerCase();
    const first = `${line}: ${line === "name" ? "review" : "About review"}\n`;
    const second = `${line}: ${Object.values(over)[0]}\n`;
    update = {
      ...update,
      before: text({ "SKILL.md": `---\n${first}${second}---\n` }),
      after: text({ "SKILL.md": `---\n${second}---\n` }, over),
    };
    await openUpdate();
    expect(lines(label)).toEqual(shown);
  });

  it("name the files that are left out, when those changed", async () => {
    await openUpdate();
    expect(dialog().queryByText(/Left out/)).toBeNull();
    cleanup();
    update = { ...update, leftOut: [{ path: "logo.png", reason: "Type not supported" }], leftOutMore: 2 };
    await openUpdate();
    expect(dialog().getByText("Left out: type not supported").parentElement?.textContent).toBe("logo.png Left out: type not supported");
    expect(dialog().getByText("2 more files left out")).toBeTruthy();
  });

  it("say how many agents they reach, when there are any", async () => {
    await openUpdate();
    expect(dialog().queryByText(/^Used by/)).toBeNull();
    for (const [agents, said] of [[1, "Used by 1 agent."], [3, "Used by 3 agents."]] as const) {
      cleanup();
      update = { ...update, agents };
      await openUpdate();
      expect(dialog().getByText(said)).toBeTruthy();
    }
  });

  it("name the lines when only their ends changed", async () => {
    update = { ...update, before: text({ "SKILL.md": "a\nb\n" }), after: text({ "SKILL.md": "a\r\nb\r\n" }) };
    await openUpdate();
    expect(dialog().getByText("Line ends changed on lines 1-2")).toBeTruthy();
    expect(dialog().queryByRole("group")).toBeNull();
    expect(button("Update", dialog())).toBeTruthy();
  });

  it("show every line an interpreter would see, as it is stored", async () => {
    const stored = ["#!/bin/sh", "\techo \u{1F469}\u200D\u{1F4BB} \u2764\uFE0F", "\f# <b>note</b> z\u0301\u00A0", "", "  run  it", "x"].join("\r\n");
    expect(parseSkillDraft({ name: "review", description: "d", files: [{ path: "SKILL.md", text: "x" }, { path: "run.sh", text: stored }] }).ok).toBe(true);
    update = { ...update, before: text({}), after: text({ "run.sh": stored }) };
    await openUpdate();
    expect(lines("run.sh").map((line) => line?.slice(1))).toEqual(stored.split(/\r\n|[\n\r\x85\u2028\u2029]/).map((line) => line || " "));
  });

  it("draw 500 lines of a file, and the rest when asked", async () => {
    update = { ...update, before: text({ "SKILL.md": "" }), after: text({ "SKILL.md": Array.from({ length: 1204 }, (_, at) => `${at}\n`).join("") }) };
    await openUpdate();
    expect(lines("SKILL.md")).toHaveLength(500);
    fireEvent.click(button("Show All 1,204 Lines in SKILL.md", dialog()));
    expect(lines("SKILL.md")).toHaveLength(1204);
    expect(document.activeElement).toBe(dialog().getByRole("group", { name: "Changes in SKILL.md" }));
    expect(dialog().queryByRole("button", { name: /^Show All/ })).toBeNull();
  });

  it("say which files are scripts, by their name or their first line, and name them before the others", async () => {
    update = { ...update, before: text({ "old.sh": "x", before: "#!/bin/sh\n" }), after: text({ "part.xsd": "<a/>", "run.py": "print(1)", "SKILL.md": "x", tool: "#!/bin/sh\n" }) };
    await openUpdate();
    expect(dialog().getAllByText("Script").map((tag) => tag.parentElement?.firstChild?.textContent)).toEqual(["run.py", "tool", "old.sh", "before"]);
    expect(dialog().getAllByRole("listitem").map((row) => row.firstChild?.firstChild?.textContent)).toEqual(["SKILL.md", "run.py", "tool", "old.sh", "before", "part.xsd"]);
    expect(lines("run.py")).toEqual(["+print(1)"]);
  });

  it("name one commit when only the files that are kept changed", async () => {
    update = { ...update, commit: OLD };
    await run();
    fireEvent.click(button("Update Available for review"));
    expect(await dialog().findByText("aaaaaaa on main")).toBeTruthy();
  });

  it("name every file when there are many, and draw one when it is opened", async () => {
    const all = Object.fromEntries(Array.from({ length: 11 }, (_, at) => [`f${at}.md`, `new ${at}`]));
    update = { ...update, before: text({ "SKILL.md": "a" }), after: text({ "SKILL.md": "a", ...all }) };
    await openUpdate();
    expect(dialog().getAllByText("New")).toHaveLength(11);
    expect(dialog().queryByRole("group")).toBeNull();
    fireEvent.click(button("f7.md", dialog()));
    expect(lines("f7.md")).toEqual(["+new 7"]);
    expect(dialog().getAllByRole("group")).toHaveLength(1);
    fireEvent.click(button("f7.md", dialog()));
    expect(dialog().queryByRole("group")).toBeNull();
  });

  it("are all drawn while there are ten", async () => {
    update = { ...update, before: text({}), after: text(Object.fromEntries(Array.from({ length: 10 }, (_, at) => [`f${at}.md`, "x"]))) };
    await openUpdate();
    expect(dialog().getAllByRole("group")).toHaveLength(10);
    expect(dialog().queryByRole("button", { name: "f7.md" })).toBeNull();
  });

  it("stay open with the reason when they are refused", async () => {
    await openUpdate();
    api.post.mockRejectedValueOnce(new Error("No room: at most 10 MB"));
    fireEvent.click(button("Update", dialog()));
    expect((await dialog().findByRole("alert")).textContent).toBe("No room: at most 10 MB");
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

it("calls nothing up to date that was brought back after its update", async () => {
  await openUpdate();
  rows = [skill("notes"), skill("review", { revision: 4 })];
  fireEvent.click(button("Update", dialog()));
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("All up to date."));
  fireEvent.click(button("review"));
  fireEvent.click(await dialog().findByRole("button", { name: "Restore Previous Version" }));
  rows = [skill("notes"), skill("review", { revision: 5 })];
  fireEvent.click(button("Restore", dialog()));
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("1 not checked"));
  expect(screen.getAllByText("Not checked.")).toHaveLength(1);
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
    expect(document.activeElement).toBe(button("Restore Previous Version", dialog()));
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
