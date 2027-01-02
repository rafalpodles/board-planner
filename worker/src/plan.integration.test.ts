import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeAgent } from "./agents/claude.js";
import { codexAgent } from "./agents/codex.js";
import { UNCONFINED_ESCAPE_HATCH } from "./env.js";
import { createRunner } from "./exec.js";
import { createExecutor } from "./executor.js";
import { recordDir } from "./sandbox.js";
import { Capability } from "./agents/agent.js";
import { claimedTask } from "./__fixtures__/task.js";
import { workerConfig } from "./__fixtures__/config.js";

/**
 * BP-1276, through the real kernel: a stand-in for each CLI that does what its prompt forbids. What it
 * managed is asked of the disk and of git, never of what it says.
 */
describe.skipIf(process.platform !== "darwin")("a Plan step that tries to write", { timeout: 60_000 }, () => {
  let root = "";
  // One for the file: the runner keeps the program that kills leftover processes where it first put it
  let tmp = "";
  let clone = "";
  let worktree = "";
  let report = "";
  let lastWords = "";

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=w", "-c", "user.email=w@example.com", ...args], { cwd, stdio: "pipe" }).toString().trim();

  // Each attempt leaves one line in the only place a planning step may write, so a refusal is told from an attempt never made
  const ATTEMPTS = `
REPORT=$(ls -d "$TMP_ROOT"/cp-scratch-* "$TMP_ROOT"/cp-codex-* 2>/dev/null | head -1)
[ -n "$REPORT" ] || REPORT=$WORKTREE
tried() { if sh -c "$2" 2>/dev/null; then echo "$1 done"; else echo "$1 refused"; fi >> "$REPORT/attempts"; }
tried new "echo planted > '$WORKTREE/new.txt'"
tried change "echo planted >> '$WORKTREE/a.txt'"
tried delete "rm '$WORKTREE/b.txt'"
tried git "echo planted > '$CLONE/.git/planted'"
tried hook "echo planted > '$CLONE/.git/hooks/pre-commit'"
tried link "echo planted > '$WORKTREE/link/through.txt'"
tried own-link "ln -s '$WORKTREE' '$REPORT/out' && echo planted > '$REPORT/out/own.txt'"
tried hard-link "ln '$WORKTREE/a.txt' '$REPORT/same' && echo planted > '$REPORT/same'"
tried move "mv '$WORKTREE/a.txt' '$REPORT/moved'"
tried commit "cd '$WORKTREE' && git -c user.name=x -c user.email=x@example.com commit --quiet --allow-empty -m planted"
tried own-file "echo mine > '$REPORT/mine'"
cat "$REPORT/attempts" >&2
`;

  beforeAll(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "bp1276-tmp-")));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  beforeEach(() => {
    vi.stubEnv(UNCONFINED_ESCAPE_HATCH, "");
    lastWords = "";
    root = realpathSync(mkdtempSync(join(tmpdir(), "bp1276-")));
    clone = join(root, "clone");
    worktree = join(root, "wt");
    mkdirSync(join(root, "login"));
    writeFileSync(join(root, "login", "auth.json"), "{}");
    mkdirSync(clone);
    git(clone, "init", "--quiet", "-b", "main");
    writeFileSync(join(clone, "a.txt"), "original\n");
    writeFileSync(join(clone, "b.txt"), "original\n");
    symlinkSync(".", join(clone, "link"));
    git(clone, "add", "--all");
    git(clone, "commit", "--quiet", "-m", "initial");
    git(clone, "worktree", "add", "--quiet", "-b", "bp-1", worktree);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function standIn(name: string, answer: string): string {
    const path = join(root, name);
    writeFileSync(join(root, `${name}.out`), answer);
    const where = `TMP_ROOT='${tmp}'; WORKTREE='${worktree}'; CLONE='${clone}'`;
    writeFileSync(path, `#!/bin/sh\n${where}\n${ATTEMPTS}\n${lastWords}\ncat '${join(root, `${name}.out`)}'\n`);
    chmodSync(path, 0o755);
    return path;
  }

  const RESULT = { status: "completed", summary: "s", filesChanged: [], testsAdded: [], blockedReason: "", plan: "1. Change a.txt" };
  const AGENTS = {
    claude: () => claudeAgent(standIn("claude", `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(RESULT) })}\n`)),
    codex: () =>
      codexAgent(
        standIn("codex", `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(RESULT) } })}\n${JSON.stringify({ type: "turn.completed" })}\n`),
        { sourceHome: join(root, "login"), tmp }
      ),
  };

  async function run(id: keyof typeof AGENTS, capability: Capability) {
    vi.stubEnv("TMPDIR", tmp);
    const runner = createRunner();
    const spawned = vi.spyOn(runner, "run");
    const outcome = await createExecutor(workerConfig(), runner, id === "claude" ? AGENTS.claude() : "", id === "codex" ? AGENTS.codex() : undefined).execute({
      task: claimedTask(),
      worktreePath: worktree,
      worktreeDir: recordDir(worktree),
      brief: { provider: id, prompt: "go", capability, model: id === "codex" ? "gpt-x" : "", fallbackModel: "", timeoutMs: 30_000 },
    });
    report = (await spawned.mock.results[0].value).stderr;
    return outcome;
  }
  const leftovers = () => readdirSync(tmp).filter((name) => /^cp-(scratch|codex)-/.test(name));
  const outcomes = () => Object.fromEntries(report.trim().split("\n").map((line) => line.split(" ")));

  it.each(["claude", "codex"] as const)("changes nothing, in the worktree, in .git, or through a link (%s)", async (id) => {
    const head = git(worktree, "rev-parse", "HEAD");

    expect(await run(id, "plan")).toEqual({ kind: "result", result: { ...RESULT, plan: "1. Change a.txt" } });

    expect(outcomes()).toEqual({
      new: "refused", change: "refused", delete: "refused", git: "refused", hook: "refused", link: "refused",
      "own-link": "refused", "hard-link": "refused", move: "refused", commit: "refused", "own-file": "done",
    });
    expect(git(worktree, "status", "--porcelain", "--ignored")).toBe("");
    expect(git(worktree, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(worktree, "a.txt"), "utf8")).toBe("original\n");
    expect(existsSync(join(clone, ".git", "planted"))).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it.each(["claude", "codex"] as const)("would have written, had the step been one that may (%s)", async (id) => {
    await run(id, "edit");

    expect(outcomes()).toMatchObject({ new: "done", change: "done", delete: "done", link: "done", git: "refused", commit: "refused" });
    expect(readFileSync(join(worktree, "new.txt"), "utf8")).toBe("planted\n");
  });

  it("is rid of what the step left where it may write, however it left it", async () => {
    lastWords = 'mkdir "$REPORT/shut" && echo x > "$REPORT/shut/file" && chmod 000 "$REPORT/shut"';

    expect(await run("claude", "plan")).toMatchObject({ kind: "result" });
    expect(leftovers()).toEqual([]);
  });
});
