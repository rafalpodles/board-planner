import { Runner } from "./exec.js";
import { gitArgs, localGitEnv, requireGitPath } from "./git-safety.js";
import { blobsFromBatch, hiddenFromGit, ignoredFiles, IgnoredFiles } from "./hidden-files.js";
import { removeFromWorktree, removeWithEmptyParents } from "./ignored-removal.js";
import { quoteLine } from "./quote.js";
import { plantedConfig } from "./repos.js";
import { testCasesIn } from "./test-cases.js";
import { Worktree } from "./workspace.js";

const TIMEOUT_MS = 60_000;
const NAMED_AT_MOST = 5;

/** Names a runner looks for. In the folders below only a file with a test in it is one. */
const TEST_FILE =
  /[._-](?:test|spec)\.(?!(?:json|ya?ml|toml|properties|env|md|txt|snap)$)\w+$|(?:^|\/)test_[^/]+\.py$|(?:Test|Tests|Spec|[a-z0-9]IT)\.(?:java|kt|cs|php|swift|groovy|scala|hs)$|\.(?:bats|feature|robot)$/;
const MAY_HOLD_TESTS = /(?:^|\/)(?:__tests__|tests?|specs?|e2e|[Tt]ests?\w*)\/|\.rs$/;

type Git = (args: string[], options?: { stdin?: string; bytes?: boolean; alsoConfig?: string[]; okCodes?: number[] }) => Promise<string>;

function gitIn(runner: Runner, gitPath: string, cwd: string): Git {
  return async (args, { stdin, bytes, alsoConfig, okCodes = [0] } = {}) => {
    const result = await runner.run(requireGitPath(gitPath), gitArgs(args, alsoConfig), {
      cwd,
      timeoutMs: TIMEOUT_MS,
      env: localGitEnv(),
      ...(stdin === undefined ? {} : { stdin }),
      ...(bytes ? { stdoutEncoding: "latin1" as const } : {}),
    });
    if (result.timedOut) throw new Error(`git ${args[0]} timed out after ${TIMEOUT_MS}ms`);
    if (!okCodes.includes(result.code)) throw new Error(`git ${args[0]} failed: ${result.stderr || result.stdout}`);
    return result.stdout;
  };
}

const nulFields = (stdout: string): string[] => stdout.split("\0").filter(Boolean);

/** Takes away every untracked `.gitignore` that no tracked rule ignores, so that what it hid is listed with the rest. */
async function unhide(git: Git, worktreePath: string): Promise<void> {
  for (;;) {
    const rules = nulFields(await git(["ls-files", "-z", "--others"])).filter((path) => /(?:^|\/)\.gitignore$/.test(path));
    if (rules.length === 0) return;
    const folders = rules.map((path) => path.slice(0, -"/.gitignore".length));
    const ignored = new Set(
      nulFields(
        await git(["check-ignore", "-z", "--stdin"], {
          stdin: folders.filter(Boolean).map((folder) => `./${folder}\0`).join(""),
          okCodes: [0, 1],
        }),
      ),
    );
    const hiding = rules.filter((_, index) => !ignored.has(`./${folders[index]}`));
    if (hiding.length === 0 || removeFromWorktree(worktreePath, hiding).removed.length === 0) return;
  }
}

export type PutBack = { kind: "done" } | { kind: "tampered"; finding: string } | { kind: "failed"; why: string; atCommit: boolean; foreign?: true };

/**
 * The worktree as `commit` has it, and `atCommit` where the branch at least is: what a check or a failed repair left behind is gone, and the branch
 * is at that commit. Of the files git ignores, those go that were not in `ignoredBeforeCheck`: the next
 * check could read them. Without it they stay.
 */
export async function putBack(
  runner: Runner,
  gitPath: string,
  worktree: Worktree,
  commit: string,
  onOwnCommands: boolean,
  ignoredBeforeCheck?: IgnoredFiles,
): Promise<PutBack> {
  const tampered = await worktree.tampering();
  if (tampered) return { kind: "tampered", finding: tampered };
  let atCommit = false;
  const failed = (why: string): PutBack => ({ kind: "failed", why, atCommit });
  try {
    // A reset checks files out, and that runs a smudge filter as surely as staging runs a clean one
    const planted = await plantedConfig(runner, gitPath, worktree.path);
    if (planted) return failed(`the checkout's git config has ${planted}`);
    const git = gitIn(runner, gitPath, worktree.path);
    await git(["reset", "--hard", "--quiet", commit], { alsoConfig: ["core.fileMode=true"] });
    atCommit = true;
    // A project's own commands may leave a cache or a venv that ignores itself, and the next check needs it
    if (!onOwnCommands) await unhide(git, worktree.path);
    const left = nulFields(await git(["ls-files", "-z", "--others", "--exclude-standard"]));
    const refused = removeFromWorktree(worktree.path, left).refused;
    if (ignoredBeforeCheck) {
      const ignored = await ignoredFiles(runner, gitPath, worktree.path);
      if (ignoredBeforeCheck.kind === "unreadable") return failed(ignoredBeforeCheck.detail);
      if (ignored.kind === "unreadable") return failed(ignored.detail);
      refused.push(...removeWithEmptyParents(worktree.path, [...ignored.files.keys()].filter((path) => !ignoredBeforeCheck.files.has(path))).refused);
    }
    if (refused.length > 0) return failed(`not every file left behind could be removed: ${refused.slice(0, NAMED_AT_MOST).map(quoteLine).join(", ")}`);
    const hidden = onOwnCommands ? null : await hiddenFromGit(runner, gitPath, worktree.path, worktree.baseSha);
    return hidden ? failed(hidden.detail) : { kind: "done" };
  } catch (error) {
    return failed(String(error));
  }
}

interface ChangedFile {
  path: string;
  before: string | null;
  after: string | null;
}

async function changedBetween(git: Git, before: string, after: string): Promise<ChangedFile[]> {
  const fields = nulFields(
    await git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--raw", "--no-abbrev", "-z", before, after, "--"]),
  );
  const files: ChangedFile[] = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [oldMode, newMode, oldSha, newSha] = fields[at].slice(1).split(" ");
    const regular = (mode: string) => mode.startsWith("100");
    files.push({ path: fields[at + 1], before: regular(oldMode) ? oldSha : null, after: regular(newMode) ? newSha : null });
  }
  return files;
}

async function textsOf(git: Git, shas: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(shas)];
  if (unique.length === 0) return new Map();
  const blobs = blobsFromBatch(await git(["cat-file", "--batch"], { stdin: unique.map((sha) => `${sha}\n`).join(""), bytes: true }), unique.length);
  return new Map(unique.map((sha, index) => [sha, blobs[index].toString("utf8")]));
}

const named = (things: string[]): string =>
  `${things.slice(0, NAMED_AT_MOST).map(quoteLine).join(", ")}${things.length > NAMED_AT_MOST ? ` and ${things.length - NAMED_AT_MOST} more` : ""}`;

/** Why a repair's commit is not taken: it lost a test, or carries what a check wrote. Null when it is. */
export async function refusalOfRepair(
  runner: Runner,
  gitPath: string,
  worktreePath: string,
  before: string,
  after: string,
  writtenByChecks: IgnoredFiles,
): Promise<string | null> {
  const git = gitIn(runner, gitPath, worktreePath);
  const files = await changedBetween(git, before, after);

  const ofAnEarlierCheck = writtenByChecks.kind === "listed" ? files.filter(({ path, after }) => after && writtenByChecks.files.has(path)) : [];
  if (ofAnEarlierCheck.length > 0) return `it committed files git had ignored, which a check wrote: ${named(ofAnEarlierCheck.map(({ path }) => path))}`;

  const gone = files.filter(({ path, before, after }) => before && !after && TEST_FILE.test(path));
  if (gone.length > 0) return `it removed a test file: ${named(gone.map(({ path }) => path))}`;

  const suspects = files.filter(({ path }) => TEST_FILE.test(path) || MAY_HOLD_TESTS.test(path));
  const texts = await textsOf(git, suspects.flatMap(({ before, after }) => [before, after]).filter((sha) => sha !== null));
  const left = new Map<string, number>();
  const turnedOff: string[] = [];
  const casesOf = (path: string, sha: string | null) => (sha === null ? null : testCasesIn(path, texts.get(sha) ?? ""));
  // A new file may open with a guard of its own, unless a test may have been moved into it to be skipped
  const mayBeMoved = suspects.some(({ path, before, after }) => {
    const has = new Map<string, number>();
    for (const name of casesOf(path, after)?.names ?? []) has.set(name, (has.get(name) ?? 0) + 1);
    return (casesOf(path, before)?.names ?? []).some((name) => {
      const remaining = has.get(name) ?? 0;
      has.set(name, remaining - 1);
      return remaining <= 0;
    });
  });
  for (const { path, before, after } of suspects) {
    let more = 0;
    for (const [sha, sign] of [[before, 1], [after, -1]] as const) {
      const cases = casesOf(path, sha);
      if (!cases) continue;
      more -= sign * cases.turnedOff;
      for (const name of cases.names) left.set(name, (left.get(name) ?? 0) + sign);
    }
    if (more > 0 && (before || mayBeMoved)) turnedOff.push(path);
  }
  const lost = [...left].filter(([, count]) => count > 0).map(([name]) => name);
  if (lost.length > 0) return `it removed or renamed a test: ${named(lost)}`;
  return turnedOff.length > 0 ? `it turned a test off in ${named(turnedOff)}` : null;
}
