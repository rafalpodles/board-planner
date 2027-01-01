import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CODEX, promptFromCodex } from "../__fixtures__/codex-stand-in.js";
import { codexAgent } from "./codex.js";

const skill = (name: string) => `---\nname: ${name}\ndescription: LISTED-${name}\n---\nLOADED-${name}\n`;
const NAMES = ["from-agents", "from-codex", "nested"];

/** BP-1261. A step is handed the base commit's skills by the worker, and Codex adds none from the worktree. */
describe.skipIf(process.platform !== "darwin" || !CODEX)("the prompt the installed codex builds for a step", { timeout: 90_000 }, () => {
  let root: string;
  let work: string;

  beforeEach(() => {
    // Not tmpdir(), which a session of a coding CLI may point at a folder of its own
    const base = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim();
    root = realpathSync(mkdtempSync(join(base, "bp1261-codex-")));
    work = join(root, "work");
    const write = (path: string, text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    write(join(root, "operator", "auth.json"), '{"OPENAI_API_KEY":"not-a-key"}');
    write(join(work, ".agents/skills/from-agents/SKILL.md"), skill("from-agents"));
    write(join(work, ".codex/skills/from-codex/SKILL.md"), skill("from-codex"));
    write(join(work, ".agents/skills/group/nested/SKILL.md"), skill("nested"));
    write(join(work, ".agents/skills/unnamed/SKILL.md"), skill("unnamed"));
    write(join(work, "AGENTS.md"), "THE-CHECKOUT-SAYS\n");
    execFileSync("git", ["init", "--quiet", work]);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function seen(argsOf = (args: string[]) => args): Promise<string[]> {
    const agent = codexAgent(CODEX!, { sourceHome: join(root, "operator"), tmp: root });
    const run = await agent.prepare({ type: "object" });
    if ("refusal" in run) throw new Error(run.refusal);
    const args = agent.editArgs({
      prompt: `Use ${NAMES.map((name) => `$${name}`).join(" and ")}, x$from-agents.`,
      systemPrompt: "the rules, with $from-codex",
      capability: "edit",
      model: "gpt-x",
      fallbackModel: "",
      resultSchema: {},
      run,
    });
    const text = await promptFromCodex(argsOf(args), { cwd: work, home: join(root, "operator"), tmp: root, codexHome: run.dir! });
    await run.cleanup();
    return ["THE-CHECKOUT-SAYS", "<skills_instructions>", "LISTED-unnamed", ...NAMES.map((name) => `LOADED-${name}`)].filter((mark) => text.includes(mark));
  }
  const without = (setting: string) => (args: string[]) => args.map((arg) => (arg.startsWith(setting) ? "skills.no_version_knows_this=false" : arg));

  it("lists no skill and loads none its text happens to name, and keeps AGENTS.md", async () => {
    expect(await seen()).toEqual(["THE-CHECKOUT-SAYS"]);
  });

  it("would load those the text names, as the worktree has them", async () => {
    expect(await seen(without("skills.config="))).toEqual(["THE-CHECKOUT-SAYS", ...NAMES.map((name) => `LOADED-${name}`)]);
  });

  it("would list one it does not name", async () => {
    expect(await seen(without("skills.include_instructions="))).toEqual(["THE-CHECKOUT-SAYS", "<skills_instructions>", "LISTED-unnamed"]);
  });
});
