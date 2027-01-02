import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";
import { registerPlannerTools } from "./tools";
import { BATCH_LIMIT } from "./batch";
import { SERVER_INSTRUCTIONS } from "./instructions";
import { COLUMN_ROLES, DEFAULT_PROJECT_COLUMNS, DEPENDENCY_TYPES } from "@/types";

const SKILL_DIR = path.join(process.cwd(), "plugins/board-planner/skills/board-planner");

function registeredTools(): Map<string, string[]> {
  const tools = new Map<string, string[]>();
  const server = {
    registerTool: (name: string, config: { inputSchema?: z.ZodObject<z.ZodRawShape> }) =>
      tools.set(name, Object.keys(config.inputSchema?.shape ?? {})),
  } as unknown as McpServer;
  registerPlannerTools(server);
  return tools;
}

function registeredToolNames(): Set<string> {
  return new Set(registeredTools().keys());
}

function skillFiles(): { file: string; text: string }[] {
  const files = ["SKILL.md", ...readdirSync(path.join(SKILL_DIR, "references")).map((f) => `references/${f}`)];
  return files.map((file) => ({ file, text: readFileSync(path.join(SKILL_DIR, file), "utf8") }));
}

const SNAKE_CASE = /\b[a-z]+(?:_[a-z]+)+\b/g;
const KNOWN_VALUES = new Set<string>([...DEFAULT_PROJECT_COLUMNS.map((c) => c.id), ...DEPENDENCY_TYPES]);

describe("the server's instructions", () => {
  it("name only tools the server registers", () => {
    const tools = registeredToolNames();
    const named = new Set(SERVER_INSTRUCTIONS.match(SNAKE_CASE));
    expect(named.size).toBeGreaterThan(3);
    expect([...named].filter((name) => !tools.has(name))).toEqual([]);
  });

  it("open with what stands alone: taking, a refusal, releasing and dispatching, in the part Codex may keep", () => {
    expect(SERVER_INSTRUCTIONS.slice(0, 512).split("\n").slice(2, 4)).toEqual([
      "- Before working a task yourself: take_task, then add_comment with your approach. That moves it to the active column, assigns it to you and keeps other sessions and machines off. Refused: do what the refusal says. Stopping before review: release_task, unless a person must decide.",
      "- Dispatching: assign it with update_task and leave the card in its column; whoever does the work takes it. Subagents share your hold: give each a different task.",
    ]);
  });

  it("say that the old two writes may hold nothing", () => {
    expect(SERVER_INSTRUCTIONS).toContain("Moving and assigning by hand may hold nothing.");
  });

  it("resume only the agent's own latest hold", () => {
    expect(SERVER_INSTRUCTIONS).toContain("\n- After a reconnect, take_task with resume: true only if the time in the refusal is your latest hold.since. Later means another agent has it: stop.\n");
  });

  it("ask a person on the task, and say what an agent decides alone", () => {
    expect(SERVER_INSTRUCTIONS).toContain("ask_person with your recommendation while you hold the task, and read the reply with get_answer. The task stays yours meanwhile. What the task or the code settles, decide yourself and say so.");
  });

  it("ask for a person only for new group mappings, since removing one is allowed", () => {
    expect(SERVER_INSTRUCTIONS).toContain(" new group mappings,");
  });

  it("take only approved work, and force nothing a machine runs", () => {
    expect(SERVER_INSTRUCTIONS).toContain("\n- Take work from an approved column, never a backlog one.");
    expect(SERVER_INSTRUCTIONS).toContain(" Never force a task a worker machine is running.\n");
  });

  it("fit in the 2,048 characters an older Claude Code keeps of them", () => {
    expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(2048);
  });

  it("list every column role and no other", () => {
    const listed = SERVER_INSTRUCTIONS.match(/role \(([^)]+)\)/)?.[1].split(", ");
    expect(listed).toEqual([...COLUMN_ROLES]);
  });
});

describe("every text an agent here starts a task by", () => {
  const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

  const SKILL = "plugins/board-planner/skills/board-planner/SKILL.md";
  const BP_TASK = ".claude/skills/bp-task/SKILL.md";
  const between = (file: string, from: string, to: string) => read(file).split(from)[1].split(to)[0];

  it("starts with take_task, never with a move and an assignee", () => {
    const first = between(SKILL, "Two writes, before the first line of code:", "- **").trim().split("\n");
    expect(first).toEqual([
      "1. `take_task`. In one step the task moves to the board's `active` column, is assigned to you and is held for this session, so no other session or worker machine can start it. Keep the time in `hold.since`.",
      "2. `add_comment` with the approach in a few sentences.",
    ]);
    const start = between(BP_TASK, "## 0. Pick", "## 1. Build").split("\n").filter((line) => line.startsWith("- `"));
    expect(start).toHaveLength(1);
    expect(start[0]).toMatch(/^- `take_task`, then `add_comment` with the approach\. /);
    expect(between(BP_TASK, "## 0. Pick", "## 1. Build")).not.toContain("change_task_status");
  });

  it.each([
    [SKILL, "When you only hand out work, assign it with `update_task` and leave the card in its column; whoever does the work takes it."],
    [BP_TASK, "A lead assigns with `update_task` and leaves the card in its column; whoever does the work takes it."],
  ])("dispatches by assigning alone (%s)", (file, sentence) => {
    expect(read(file)).toContain(sentence);
  });

  it.each([
    [SKILL, "Call `take_task` with `resume: true` only if the time in the refusal is your latest `hold.since`. If it is later, another agent has the task: stop. Each resume gives a new `hold.since`; keep that one."],
    [BP_TASK, "After a reconnect, `take_task` with `resume: true` only if the time in the refusal is your latest `hold.since`; each resume gives a new one."],
  ])("resumes only its own latest hold (%s)", (file, sentence) => {
    expect(read(file)).toContain(sentence);
  });

  it.each([
    [SKILL, "- **Stopping without finishing:** comment what is done and what is left, then `release_task`."],
    [BP_TASK, "- Stopping before review: comment what is done and what is left, then `release_task`. Not when a question waits for a person: that is `ask_person`"],
  ])("releases what it will not finish, and not a question for a person (%s)", (file, sentence) => {
    expect(read(file)).toContain(sentence);
  });

  it.each([
    [SKILL, "When the request named this task, say who has it, or that it is done, and stop."],
    [BP_TASK, "Refused: when the request named this task, say who has it and stop; otherwise pick another."],
  ])("does not swap a task it was asked for (%s)", (file, sentence) => {
    expect(read(file)).toContain(sentence);
  });

  it.each([
    ["moving by hand", SKILL, "- **Do not move and assign it by hand instead.** On a task assigned to somebody else that moves the card and holds nothing."],
    ["somebody else's task", SKILL, "- **Assigned to somebody else?** `take_task` is not refused: it takes the task from them, and a person working without an agent holds nothing that would stop you. Leave such a task unless you were asked for that very one."],
    ["somebody else's task", BP_TASK, "A task assigned to another person is not refused but taken from them: leave it unless it was named."],
    ["a take-back", SKILL, "- **A refusal says a person took the task back?** Stop, say so to the person you work for, and take it again only if they ask. It may name another session of your connection. If you worked on the task before a reconnect, that was you: stop. If not, and you were asked for this task, send the same call again; if you were picking, take another."],
    ["a take-back", BP_TASK, "When the refusal says a person took the task back, stop and say so; if it names another session and you never worked on the task, send the same call again when the request named it, otherwise pick another."],
    ["long work", SKILL, "So during long work read the task with `get_task` now and then. If `hold.since` is still your latest, call `take_task` again, which renews the hold or says how to. If it is later, another agent has the task: stop. If there is no hold, or somebody else is the assignee, a person moved the task: stop and say so, since `take_task` would take it from them."],
    ["taking again to be safe", SKILL, "Read the task first. If it has no `hold`, or another assignee, that call takes it from the person who moved it."],
    ["moving to active for another", SKILL, "Moving it to an `active` column can take it for your own session and lock out the agent you gave it to."],
    ["subagents", SKILL, "Give every subagent a different task: subagents of one session share its hold, so it does not keep them apart."],
    ["subagents", BP_TASK, "Two subagents of one session never get the same task, since the hold cannot tell them apart."],
    ["the backlog", SKILL, "- Otherwise take from an `approved` column, never a `backlog` one: backlog is unapproved ideas."],
    ["the backlog", BP_TASK, "Otherwise pick from `todo`, never from `planned`:"],
    ["a worker's task", SKILL, "Do not try to force it; say so and leave it."],
    ["a resume", "plugins/board-planner/skills/board-planner/references/tools.md", "`resume: true` is only for your own hold after a reconnect, which is the one whose time is your latest `hold.since`."],
  ])("says what it must about %s (%s)", (_what, file, sentence) => {
    expect(read(file)).toContain(sentence);
  });

  it("does not release a task with an open question, on a server with the tool or without", () => {
    expect(read(SKILL)).toContain("- Leave the task where it is and do not release it: it stays yours, however long the answer takes, and moving it or giving it back closes the question.");
    expect(read(SKILL)).toContain("With no `review` column, leave the task where it is and do not release it.");
  });

  it("is where AGENTS.md sends Codex", () => {
    const agents = read("AGENTS.md");
    for (const file of [".claude/skills/bp-task/SKILL.md", "CLAUDE.md"]) {
      expect(agents).toContain(file);
      expect(read(file).length).toBeGreaterThan(0);
    }
    expect(agents).toContain("`take_task`");
    expect(agents).toContain("`release_task`");
    expect(agents).toContain("skip the parts of bp-task about the board, the worktree and shipping and the first two points below.");
    const points = agents.split("What people get wrong first:")[1].trim().split("\n");
    expect(points[0]).toMatch(/^- Start a task with the board's `take_task` tool/);
    expect(points[1]).toMatch(/^- Work in a worktree of your own/);
  });
});

describe("the board-planner skill", () => {
  it("names only tools the server registers, besides default column ids and link types", () => {
    const tools = registeredToolNames();
    const unknown = skillFiles().flatMap(({ file, text }) =>
      [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)]
        .map((m) => m[1])
        .filter((name) => !tools.has(name) && !KNOWN_VALUES.has(name))
        .map((name) => `${file}: ${name}`),
    );
    expect(unknown).toEqual([]);
  });

  it.each([
    ["list_tasks", ["status", "assignee", "priority", "category", "search", "sprint", "parent", "hasChildren", "fields", "dueBefore", "dueAfter", "updatedSince", "archived", "blocked"]],
    ["create_task", ["status", "acceptanceCriteria", "minimal", "fields"]],
    ["update_task", ["assignee", "agent", "acceptanceCriteria", "fields", "minimal"]],
    ["change_task_status", ["status", "minimal"]],
    ["create_tasks", []],
    ["update_tasks", []],
    ["whoami", []],
    ["take_task", ["resume"]],
    ["release_task", []],
    ["ask_person", ["options", "recommended"]],
    ["get_answer", ["question"]],
  ])("%s takes every argument the skill names", (tool, args) => {
    const tools = registeredTools();
    expect(tools.has(tool)).toBe(true);
    expect(tools.get(tool)).toEqual(expect.arrayContaining(args));
  });

  it("states the batch limit the server enforces", () => {
    const tools = skillFiles().find((f) => f.file === "references/tools.md")!.text;
    expect(tools).toContain(`take up to ${BATCH_LIMIT} items in one call`);
  });

  it("lists every column role and no other", () => {
    const columns = skillFiles().find((f) => f.file === "references/columns.md")!.text;
    const roles = [...columns.matchAll(/^\| `([a-z]+)` \| [A-Z][^|]* \| [A-Z]/gm)].map((m) => m[1]);
    expect(roles).toEqual([...COLUMN_ROLES]);
  });

  it("shows the default columns as a new board gets them", () => {
    const columns = skillFiles().find((f) => f.file === "references/columns.md")!.text;
    const rows = [...columns.matchAll(/^\| `([a-z_]+)` \| ([^|]+) \| ([a-z]+) \|$/gm)].map((m) => ({
      id: m[1],
      label: m[2].trim(),
      role: m[3],
    }));
    expect(rows).toEqual(DEFAULT_PROJECT_COLUMNS.map(({ id, label, role }) => ({ id, label, role })));
  });

  it("is about any board, not this repository's", () => {
    const local = skillFiles().filter(({ text }) => /\bBP-\d|bp-task|board-planner-site|Notion|rafal/.test(text));
    expect(local.map((f) => f.file)).toEqual([]);
  });
});
