import { beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PlannerClient } from "./planner-client";
import { registerPlannerTools } from "./tools";

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: { text: string }[] }>;
const tools = new Map<string, Handler>();
registerPlannerTools({ registerTool: (name: string, _config: unknown, handler: Handler) => tools.set(name, handler) } as unknown as McpServer);

const extra = { authInfo: { token: "cp_x", extra: { baseUrl: "https://board.example.com" } } };
const run = async (name: string, args: Record<string, unknown> = {}) => JSON.parse((await tools.get(name)!(args, extra)).content[0].text);
const spy = (method: keyof PlannerClient) => vi.spyOn(PlannerClient.prototype, method as never) as unknown as ReturnType<typeof vi.fn>;

const SOURCE = { kind: "github", address: "https://github.com/acme/skills", ref: "main", path: "review", commit: "c".repeat(40) };
const skill = (_id: string, name: string) => ({ _id, name, description: `About ${name}`, source: SOURCE, revision: 7, editedBy: { username: "anna" }, files: [{ path: "SKILL.md", bytes: 3 }, { path: "more.md", bytes: 4 }], bytes: 7 });
const LINE = { name: "review", description: "About review", source: SOURCE, version: 7, files: 2 };

beforeEach(() => {
  vi.restoreAllMocks();
  spy("listSkills").mockResolvedValue([skill("s1", "notes"), skill("s2", "review")]);
  spy("getSkill").mockImplementation(async (id: string) => ({
    ...skill(id, "review"),
    files: [{ path: "SKILL.md", text: "Look at it.", bytes: 3 }, { path: "more.md", text: "More.", bytes: 4 }],
  }));
});

describe("list_skills and get_skill", () => {
  it("list the library with source, version and how many files each has, and no text", async () => {
    expect((await run("list_skills"))[1]).toEqual(LINE);
  });

  it("mark one that get_skill refuses, with the reason", async () => {
    const unusable = "SKILL.md sets up hooks on line 2";
    spy("listSkills").mockResolvedValue([{ ...skill("s2", "review"), unusable }]);
    expect(await run("list_skills")).toEqual([{ ...LINE, unusable }]);
  });

  it("read the instructions by the skill's name, in any case, or another of its files", async () => {
    expect(await run("get_skill", { name: " Review " })).toEqual({ ...LINE, files: ["SKILL.md", "more.md"], file: "SKILL.md", text: "Look at it." });
    expect(PlannerClient.prototype.getSkill).toHaveBeenCalledWith("s2");
    expect(await run("get_skill", { name: "review", file: "more.md" })).toMatchObject({ file: "more.md", text: "More." });
  });

  it("read the instructions without their header, and nothing of a skill that breaks a rule", async () => {
    const stored = (text: string) => spy("getSkill").mockResolvedValue({ ...skill("s2", "review"), files: [{ path: "SKILL.md", text, bytes: 1 }, { path: "more.md", text: "More.", bytes: 4 }] });
    stored("---\nname: review\nallowed-tools: Bash(*)\n---\n\nLook.");
    expect((await run("get_skill", { name: "review" })).text).toBe("Look.");
    stored("Today: !`date`");
    for (const file of ["SKILL.md", "more.md"]) await expect(run("get_skill", { name: "review", file })).rejects.toThrow("review cannot be used. SKILL.md runs a command as it loads, on line 1.");
  });

  it("say what there is when the name or the file is wrong", async () => {
    await expect(run("get_skill", { name: "nope" })).rejects.toThrow(/No skill "nope".*list_skills/);
    await expect(run("get_skill", { name: "review", file: "x.md" })).rejects.toThrow(/"x\.md".*SKILL\.md, more\.md/);
  });
});

describe("take_task", () => {
  beforeEach(() => {
    spy("resolveTaskKey").mockResolvedValue({ projectId: "p1", taskId: "t1" });
    spy("takeTask").mockResolvedValue({ taskNumber: 7, title: "T", status: "doing" });
  });

  it("names the library's skills and how to read one", async () => {
    const answer = await run("take_task", { taskKey: "BP-7" });
    expect(answer.skills).toEqual(["notes", "review"]);
    expect(answer.next).toContain("get_skill");
  });

  it("does not name one that get_skill refuses", async () => {
    spy("listSkills").mockResolvedValue([skill("s1", "notes"), { ...skill("s2", "review"), unusable: "SKILL.md sets up hooks on line 2" }]);
    expect((await run("take_task", { taskKey: "BP-7" })).skills).toEqual(["notes"]);
  });

  it.each([
    ["the library is empty", () => spy("listSkills").mockResolvedValue([])],
    ["the library cannot be read, since the task is held by then", () => spy("listSkills").mockRejectedValue(new Error("down"))],
  ])("says nothing of skills when %s", async (_why, arrange) => {
    arrange();
    const answer = await run("take_task", { taskKey: "BP-7" });
    expect(answer.taken).toBe(true);
    expect(answer).not.toHaveProperty("skills");
    expect(answer.next).not.toContain("get_skill");
  });
});

describe("create_agent and update_agent", () => {
  const AGENT = { _id: "a1", name: "Ship it", scope: "user", projectId: null, composition: {}, skills: ["s2", "gone"] };
  beforeEach(() => {
    spy("listAgentBlocks").mockResolvedValue([]);
    spy("listAgents").mockResolvedValue([AGENT]);
  });

  it("send the ids of the skills that were named, and answer with names", async () => {
    const create = spy("createAgent").mockResolvedValue({ ...AGENT, skills: ["s2"] });
    const update = spy("updateAgent").mockResolvedValue(AGENT);
    expect((await run("create_agent", { name: "Ship it", composition: {}, skills: ["review"] })).skills).toEqual(["review"]);
    expect(create.mock.calls[0][0]).toMatchObject({ skills: ["s2"] });
    expect((await run("update_agent", { agent: "ship it", skills: ["notes", "review"] })).skills).toContain("review");
    expect(update).toHaveBeenLastCalledWith("a1", { skills: ["s1", "s2"] });
    await run("update_agent", { agent: "ship it", skills: [] });
    expect(update).toHaveBeenLastCalledWith("a1", { skills: [] });
  });

  it("do not report a saved agent as failed because its skills' names could not be read", async () => {
    spy("updateAgent").mockResolvedValue(AGENT);
    spy("listSkills").mockRejectedValue(new Error("down"));
    const answer = await run("update_agent", { agent: "ship it", name: "Ship it" });
    expect(answer.name).toBe("Ship it");
    expect(answer).not.toHaveProperty("skills");
    expect(answer.skillsNotRead).toContain("the library could not be read");
  });

  it("leave the skills alone when they are not named, and write nothing for a name that is not there", async () => {
    const update = spy("updateAgent").mockResolvedValue({ ...AGENT, skills: [] });
    await run("update_agent", { agent: "ship it", name: "Other" });
    expect(update).toHaveBeenLastCalledWith("a1", { name: "Other" });
    update.mockClear();
    await expect(run("update_agent", { agent: "ship it", skills: ["nope"] })).rejects.toThrow('No skill "nope"');
    expect(update).not.toHaveBeenCalled();
  });
});

describe("list_agents", () => {
  beforeEach(() => {
    spy("getProjectByKey").mockResolvedValue({ _id: "p1", key: "BP" });
    spy("listAgents").mockResolvedValue([{ name: "Ship it", scope: "global", composition: { delivery: [{ key: "push" }] }, skills: ["s2", "gone"] }]);
  });

  it("names the skills of each, which update_agent replaces as a whole", async () => {
    expect(await run("list_agents", { project: "BP" })).toEqual([
      { name: "Ship it", scope: "global", description: "", steps: 1, composition: { delivery: [{ key: "push" }] }, skills: ["review", "a deleted skill"] },
    ]);
  });

  it("does not say an agent has none when the library could not be read", async () => {
    spy("listSkills").mockRejectedValue(new Error("down"));
    const [agent] = await run("list_agents", { project: "BP" });
    expect(agent).not.toHaveProperty("skills");
    expect(agent.skillsNotRead).toContain("the library could not be read");
  });
});

describe("list_runs", () => {
  it("says what a run was given, and when its worker was too old for it", async () => {
    spy("getProjectByKey").mockResolvedValue({ _id: "p1", key: "BP", permissions: ["worker.manage"] });
    const ran = { taskKey: "BP-1", outcome: "delivered" };
    spy("listRuns").mockResolvedValue([{ ...ran, skills: [{ name: "review", source: SOURCE, revision: 7 }] }, { ...ran, skillsUnsupported: true, rulesUnsupported: true, rulesLeftOut: 2 }, { ...ran, skillsLeftOut: ["beta"] }, ran]);
    const [given, old, without, silent] = await run("list_runs", { project: "BP" });
    expect(given.skills).toEqual([{ name: "review", source: SOURCE, version: 7 }]);
    expect(old).toMatchObject({ skillsUnsupported: true, rulesUnsupported: true, rulesLeftOut: 2 });
    expect(without.skillsLeftOut).toEqual(["beta"]);
    expect(silent).not.toHaveProperty("skillsUnsupported");
    for (const field of ["skillsLeftOut", "rulesUnsupported", "rulesLeftOut"]) expect(silent).not.toHaveProperty(field);
  });
});
