import { Runner } from "./exec.js";
import { gitArgs, localGitEnv, requireGitPath } from "./git-safety.js";

const GIT_TIMEOUT_MS = 60_000;

// commitAll is the only thing in this worker that commits, so a run knows every sha it created.
// Anything else between the start and HEAD was put there by the thing being judged. The start is the
// base for a run from base; one that continues also has to still hold the commit it continued from,
// which no count of its own commits would show (BP-1293).
export async function unexpectedHistory(...asked: Parameters<typeof historyOf>): Promise<string> {
  const history = await historyOf(...asked);
  return history.kind === "ours" ? "" : history.why;
}

/** `unreadable`: git did not say, so the branch may be as the run left it or not. */
export type History = { kind: "ours" } | { kind: "changed"; why: string } | { kind: "unreadable"; why: string };

export async function historyOf(
  runner: Runner,
  gitPath: string,
  worktreePath: string,
  startSha: string,
  expected: string[],
  continued = false
): Promise<History> {
  const git = (args: string[]) =>
    runner.run(requireGitPath(gitPath), gitArgs(args), {
      cwd: worktreePath,
      timeoutMs: GIT_TIMEOUT_MS,
      env: localGitEnv(),
    });

  const range = await git(["rev-list", `${startSha}..HEAD`]);
  if (range.code !== 0) {
    return { kind: "unreadable", why: `git rev-list ${startSha}..HEAD failed: ${range.stderr || range.stdout}` };
  }
  if (continued) {
    const held = await git(["merge-base", "--is-ancestor", startSha, "HEAD"]);
    if (held.code === 1) return { kind: "changed", why: `the branch no longer holds ${startSha}, the commit this run continued from` };
    if (held.code !== 0) return { kind: "unreadable", why: `git merge-base --is-ancestor ${startSha} HEAD failed: ${held.stderr || held.stdout}` };
  }

  const found = range.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  const mine = new Set(expected);
  const foreign = found.filter((sha) => !mine.has(sha));
  if (foreign.length > 0) {
    return { kind: "changed", why: `the branch carries ${foreign.length} commit(s) this run has no record of making (${foreign.join(", ")})` };
  }
  if (found.length !== expected.length) {
    return { kind: "changed", why: `the branch carries ${found.length} commit(s), but this run made ${expected.length}` };
  }

  const head = await git(["rev-parse", "HEAD"]);
  const newest = expected[expected.length - 1] ?? startSha;
  if (head.code !== 0 || !head.stdout.trim()) return { kind: "unreadable", why: `HEAD is unreadable: ${head.stderr || "git printed nothing"}` };
  if (head.stdout.trim() !== newest) {
    return { kind: "changed", why: `HEAD is ${head.stdout.trim()}, not this run's last commit ${newest}` };
  }
  return { kind: "ours" };
}
