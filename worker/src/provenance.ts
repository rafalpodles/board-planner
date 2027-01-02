import { Runner } from "./exec.js";
import { gitArgs, localGitEnv, requireGitPath } from "./git-safety.js";

const GIT_TIMEOUT_MS = 60_000;

// commitAll is the only thing in this worker that commits, so a run knows every sha it created.
// Anything else between the start and HEAD was put there by the thing being judged. The start is the
// base for a run from base; one that continues also has to still hold the commit it continued from,
// which no count of its own commits would show (BP-1293).
export async function unexpectedHistory(
  runner: Runner,
  gitPath: string,
  worktreePath: string,
  startSha: string,
  expected: string[],
  continued = false
): Promise<string> {
  const git = (args: string[]) =>
    runner.run(requireGitPath(gitPath), gitArgs(args), {
      cwd: worktreePath,
      timeoutMs: GIT_TIMEOUT_MS,
      env: localGitEnv(),
    });

  const range = await git(["rev-list", `${startSha}..HEAD`]);
  if (range.code !== 0) {
    return `git rev-list ${startSha}..HEAD failed: ${range.stderr || range.stdout}`;
  }
  if (continued && (await git(["merge-base", "--is-ancestor", startSha, "HEAD"])).code !== 0) {
    return `the branch no longer holds ${startSha}, the commit this run continued from`;
  }

  const found = range.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  const mine = new Set(expected);
  const foreign = found.filter((sha) => !mine.has(sha));
  if (foreign.length > 0) {
    return `the branch carries ${foreign.length} commit(s) this run did not make (${foreign.join(", ")})`;
  }
  if (found.length !== expected.length) {
    return `the branch carries ${found.length} commit(s), but this run made ${expected.length}`;
  }

  const head = await git(["rev-parse", "HEAD"]);
  const newest = expected[expected.length - 1] ?? startSha;
  if (head.stdout.trim() !== newest) {
    return `HEAD is ${head.stdout.trim() || "unreadable"}, not this run's last commit ${newest}`;
  }
  return "";
}
