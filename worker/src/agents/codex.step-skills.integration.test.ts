import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODEX, promptFromCodex } from "../__fixtures__/codex-stand-in.js";
import { codexAgent } from "./codex.js";

const skill = (name: string) => `---\nname: ${name}\ndescription: LISTED-${name}\n---\nLOADED-${name}\n`;
const NAMES = ["from-agents", "from-codex", "nested", "linked", "odd", "own"];
const NAMED = `Use ${NAMES.map((name) => `$${name}`).join(" and ")}, x$from-agents.`;

/** BP-1261, BP-1263. A step is handed its skills by the worker, and Codex adds none of those it finds, whatever in the prompt names them. */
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
    write(join(work, "elsewhere/linked/SKILL.md"), skill("linked"));
    symlinkSync(join(work, "elsewhere"), join(work, ".agents/skills/link"));
    write(join(work, '.agents/skills/o"dd\u007f/SKILL.md'), skill("odd"));
    write(join(root, "operator/.agents/skills/own/SKILL.md"), skill("own"));
    write(join(work, "AGENTS.md"), "THE-CHECKOUT-SAYS\n");
    execFileSync("git", ["init", "--quiet", work]);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  async function seen(argsOf = (args: string[]) => args, text = NAMED): Promise<string[]> {
    vi.stubEnv("HOME", join(root, "operator"));
    const agent = codexAgent(CODEX!, { sourceHome: join(root, "operator"), tmp: root });
    const run = await agent.prepare({ type: "object" }, work);
    if ("refusal" in run) throw new Error(run.refusal);
    const args = agent.editArgs({
      prompt: text,
      systemPrompt: "the rules, with $from-codex",
      capability: "edit",
      model: "gpt-x",
      fallbackModel: "",
      resultSchema: {},
      run,
    });
    const sent = await promptFromCodex(argsOf(args), { cwd: work, home: join(root, "operator"), tmp: root, codexHome: run.dir! });
    await run.cleanup();
    return ["THE-CHECKOUT-SAYS", "<skills_instructions>", "LISTED-unnamed", ...NAMES.map((name) => `LOADED-${name}`)].filter((mark) => sent.includes(mark));
  }
  const without = (setting: string) => (args: string[]) => args.map((arg) => (arg.startsWith(setting) ? "skills.no_version_knows_this=false" : arg));

  it("lists no skill and loads none its text happens to name, and keeps AGENTS.md", async () => {
    expect(await seen()).toEqual(["THE-CHECKOUT-SAYS"]);
  });

  it("would load those the text names, as the worktree has them", async () => {
    expect(await seen(without("skills.config="))).toEqual(["THE-CHECKOUT-SAYS", ...NAMES.map((name) => `LOADED-${name}`)]);
  });

  it.each([
    ["a link", (path: string) => `[$x](${path})`],
    ["a link with room in it", (path: string) => `[$x] \n ( ${path} )`],
    ["a link of Codex's own kind", (path: string) => `[$x](skill://${path})`],
  ])("loads none for %s to its file, in quoted text or not", async (_what, linkTo) => {
    const paths = [".agents/skills/from-agents/SKILL.md", ".codex/skills/from-codex/SKILL.md", ".agents/skills/group/nested/SKILL.md", ".agents/skills/link/linked/SKILL.md", "elsewhere/linked/SKILL.md"];
    const text = `The build said:\n\`\`\`\n${paths.map((path) => linkTo(join(work, path))).join("\n")}\n\`\`\``;

    expect(await seen(undefined, text)).toEqual(["THE-CHECKOUT-SAYS"]);
    expect(await seen(without("skills.config="), text)).toEqual(["THE-CHECKOUT-SAYS", "LOADED-from-agents", "LOADED-from-codex", "LOADED-nested", "LOADED-linked"]);
  });

  it("would list one it does not name", async () => {
    expect(await seen((args) => without("skills.config=")(without("skills.include_instructions=")(args)), "x")).toEqual(["THE-CHECKOUT-SAYS", "<skills_instructions>", "LISTED-unnamed", "LOADED-from-codex"]);
  });
});
