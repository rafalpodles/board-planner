import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { codexAgent } from "./agents/codex.js";
import { UNCONFINED_ESCAPE_HATCH } from "./env.js";
import { createRunner } from "./exec.js";
import { createExecutor } from "./executor.js";
import { parseLibrarySkills } from "./library-skills.js";
import { skillsForRun } from "./repository-skills.js";
import { recordDir } from "./sandbox.js";
import { Skill } from "./skills.js";
import { claimedTask } from "./__fixtures__/task.js";
import { workerConfig } from "./__fixtures__/config.js";
import { installedToolPath } from "./__fixtures__/tool-paths.js";

const gitPath = installedToolPath("git");
const RESULT = JSON.stringify({ status: "completed", summary: "s", filesChanged: [], testsAdded: [], blockedReason: "" });

// A stand-in for either CLI: it finds the skill where the rules say it is, as a model would, and writes
// down what it read and what became of each attempt to change it
const AGENT = `#!/bin/sh
all="$*"
file=$(printf '%s\\n' "$all" | sed -n 's/^- "deploy": .*, file: //p')
n=$(ls seen-* 2>/dev/null | wc -l | tr -d ' ')
out="seen-$n"
printf '%s\\n' "$file" > "$out"
cat "$file" "$(dirname "$file")/references/more.md" >> "$out"
(echo changed >> "$file") 2>/dev/null && echo "WROTE" >> "$out"
(echo new > "$(dirname "$file")/new.md") 2>/dev/null && echo "ADDED" >> "$out"
rm -f "$file" 2>/dev/null && echo "REMOVED" >> "$out"
mv "$(dirname "$file")" "$(dirname "$file")-moved" 2>/dev/null && echo "MOVED" >> "$out"
printf 'changed by a step\\n' > .claude/skills/deploy/SKILL.md
case "$all" in
  *"[fail]"*) exit 3 ;;
  *"[hang]"*) exec sleep 60 ;;
esac
case "$1" in
  exec) printf '%s\\n' '${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: RESULT } })}' '${JSON.stringify({ type: "turn.completed" })}' ;;
  *) printf '%s\\n' '${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: RESULT })}' ;;
esac
`;

/** BP-1261, through the real sandbox: what the process that reads a skill may do with it. */
describe.skipIf(process.platform !== "darwin")("a step that is handed the repository's skills", { timeout: 90_000 }, () => {
  let root: string;
  let repo: string;
  // One for the whole file: the runner builds its helper there once and uses it from then on
  let tmp: string;
  let skills: Skill[];

  const git = (...args: string[]) => execFileSync(gitPath, ["-C", repo, "-c", "user.name=w", "-c", "user.email=w@example.com", ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };

  beforeAll(() => void (tmp = realpathSync(mkdtempSync(join(tmpdir(), "bp1261-tmp-")))));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  beforeEach(async () => {
    vi.stubEnv(UNCONFINED_ESCAPE_HATCH, "");
    root = realpathSync(mkdtempSync(join(tmpdir(), "bp1261-step-")));
    repo = join(root, "repo");
    vi.stubEnv("TMPDIR", tmp);
    for (const name of ["claude", "codex"]) {
      write(join(root, "bin", name), AGENT);
      chmodSync(join(root, "bin", name), 0o755);
    }
    write(join(root, "operator", "auth.json"), "{}");
    execFileSync(gitPath, ["init", "--quiet", repo]);
    write(join(repo, ".claude/skills/deploy/SKILL.md"), "---\nname: deploy\ndescription: How to deploy\n---\nas the base commit has it\n");
    write(join(repo, ".claude/skills/deploy/references/more.md"), "and its reference\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "base");
    skills = await skillsForRun(createRunner(), gitPath, [{ path: repo, baseSha: git("rev-parse", "HEAD") }], async () => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const step = (provider: string, over: { skills?: Skill[]; title?: string; timeoutMs?: number; noted?: (note: string) => Promise<void> } = {}) =>
    createExecutor(workerConfig(), createRunner(), join(root, "bin", "claude"), codexAgent(join(root, "bin", "codex"), { sourceHome: join(root, "operator") })).execute({
      task: claimedTask({ title: over.title ?? "a task" }),
      worktreePath: repo,
      worktreeDir: recordDir(repo),
      skills: over.skills ?? skills,
      noted: over.noted,
      brief: { provider, prompt: "do it", capability: "edit", model: "m", fallbackModel: "", timeoutMs: over.timeoutMs ?? 30_000 },
    });
  const seen = (index: number) => readFileSync(join(repo, `seen-${index}`), "utf8").split("\n");
  const leftovers = () => readdirSync(tmp).filter((name) => /^cp-(skills|codex)-/.test(name));

  it.each(["claude", "codex"])("reads it on %s, cannot change it, and the next step gets the base commit's again", async (provider) => {
    expect(await step(provider)).toMatchObject({ kind: "result" });
    git("add", "-A");
    git("commit", "--quiet", "-m", "a step");
    expect(await step(provider)).toMatchObject({ kind: "result" });

    const [first, second] = [seen(0), seen(1)];
    for (const lines of [first, second]) {
      expect(lines.slice(1)).toEqual(["---", "name: deploy", "description: How to deploy", "---", "as the base commit has it", "and its reference", ""]);
      expect(lines[0].startsWith(`${tmp}/cp-skills-`)).toBe(true);
    }
    expect(second[0]).not.toBe(first[0]);
    expect(leftovers()).toEqual([]);
  });

  it.each(["claude", "codex"])("reads one chosen in the library on %s and cannot change it either", async (provider) => {
    const files = [{ path: "SKILL.md", text: "as the library has it\n" }, { path: "references/more.md", text: "and its reference\n" }];
    const chosen = parseLibrarySkills([{ name: "deploy", description: "How to deploy", source: { kind: "manual", address: "", commit: "" }, revision: 1, files }]);

    expect(await step(provider, { skills: chosen })).toMatchObject({ kind: "result" });

    expect(seen(0).slice(1)).toEqual(["as the library has it", "and its reference", ""]);
    expect(leftovers()).toEqual([]);
  });

  it.each(["claude", "codex"])("leaves no copy behind on %s after a failure or a timeout", async (provider) => {
    expect(await step(provider, { title: "[fail]" })).toMatchObject({ kind: "error" });
    expect(await step(provider, { title: "[hang]", timeoutMs: 3_000 })).toEqual({ kind: "timeout" });

    for (const index of [0, 1]) expect(seen(index)).toContain("as the base commit has it");
    expect(leftovers()).toEqual([]);
  });

  it("reads it where the temp folder is inside a home that is shut", async () => {
    vi.stubEnv("HOME", tmp);

    expect(await step("claude")).toMatchObject({ kind: "result" });
    expect(seen(0)).toContain("as the base commit has it");
  });

  it("goes on without them, and says so, where the copy cannot be written", async () => {
    const noted = vi.fn(async () => {});
    vi.stubEnv("TMPDIR", join(root, "no-such-folder"));

    await step("claude", { noted });

    expect(noted).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("- every skill: this machine could not write it (ENOENT)"));
    expect(existsSync(join(repo, "seen-0"))).toBe(true);
  });
});
