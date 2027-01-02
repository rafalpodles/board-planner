import { Runner, RunOpts } from "./exec.js";
import { gitArgs, localGitEnv, requireGitPath } from "./git-safety.js";
import { blobsFromBatch } from "./hidden-files.js";
import { changedImports } from "./imports.js";
import { faultyLinks, LinkTree, placedLinks, redirectedLinks } from "./links.js";
import { DiffStats } from "./types.js";

const GIT_TIMEOUT_MS = 60_000;
const BASE_OBJECT_ID = /^[0-9a-f]{7,64}$/;
const MAX_PATCH_CHARS = 200_000;

async function git(
  runner: Runner,
  gitPath: string,
  args: string[],
  opts: RunOpts,
): Promise<string> {
  const result = await runner.run(requireGitPath(gitPath), gitArgs(args), {
    ...opts,
    // Defence in depth rather than a hole this closes: every diff below already passes
    // `--no-ext-diff --no-textconv`, so neither a global driver nor a global textconv can
    // substitute the patch. The environment is what holds for a call added later without those
    // flags, and what keeps this module's answer the same as the staging path's (BP-516).
    env: localGitEnv([], opts.env),
  });
  if (result.timedOut) {
    throw new Error(`git ${args[0]} timed out after ${opts.timeoutMs}ms`);
  }
  if (result.code !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

/**
 * `core.quotePath=false` stops git quoting a non-ASCII path, which is the common case. It does not
 * stop it quoting one that carries a quote, a backslash, a tab or a newline — and a quoted name is
 * one every rule in `protected-paths` reads as something other than the file it is.
 *
 * So a name this worker cannot read back is refused rather than judged. Nothing downstream has to
 * ask whether its input was really the path: the run ends and a person looks (BP-381).
 */
function refuseQuotedPath(path: string): string {
  if (path.startsWith('"')) {
    throw new Error(
      `refusing the change: git quoted the path ${path}, and a quoted name is not the one the gates would read`,
    );
  }
  return path;
}

function parseNumstat(
  output: string,
): Pick<DiffStats, "changedLines" | "changedFiles" | "suppressedDiffs"> {
  let changedLines = 0;
  const changedFiles: string[] = [];
  const suppressedDiffs: string[] = [];

  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const [added, removed, rawPath] = line.split("\t");
    if (!rawPath) continue;

    const path = refuseQuotedPath(rawPath);
    changedFiles.push(path);
    if (added !== "-" && removed !== "-") {
      changedLines += Number(added) + Number(removed);
    } else {
      // `-` on both sides is git saying "I am not going to show you this one", and it is the ONE
      // signal that catches every way that happens. See DiffStats.suppressedDiffs.
      suppressedDiffs.push(path);
    }
  }

  return { changedLines, changedFiles, suppressedDiffs };
}

function boundPatch(patch: string): Pick<DiffStats, "patch" | "truncated"> {
  if (patch.length <= MAX_PATCH_CHARS) return { patch, truncated: false };
  const cut = patch.lastIndexOf("\n", MAX_PATCH_CHARS);
  const kept = patch.slice(0, cut > 0 ? cut : MAX_PATCH_CHARS);
  return {
    patch: `${kept}\n\n[patch truncated: exceeded ${MAX_PATCH_CHARS} characters]`,
    truncated: true,
  };
}

/** Brings a partial clone everything it left out, and leaves its worktrees and commits as they are. */
export const FETCH_ALL_OBJECTS = "git fetch --refetch --no-filter origin";

/** This machine cannot read where the links lead, in a partial clone that could not fetch them for one. Says nothing about the change. */
export class UnreadableLinksError extends Error {
  constructor(cause: unknown) {
    const said = cause instanceof Error ? cause.message : String(cause);
    super(`this machine could not read where the repository's symlinks lead, so the change was not judged. If the checkout is a partial clone, run \`${FETCH_ALL_OBJECTS}\` in it. ${said}`);
  }
}

interface LinkEntry {
  path: string;
  blob: string;
}

/** What `ls-tree -r -z` lists, with the links apart. */
export function entriesOf(listing: string): { paths: string[]; links: LinkEntry[]; blobs: Map<string, string> } {
  const paths: string[] = [];
  const blobs = new Map<string, string>();
  const links: LinkEntry[] = [];
  for (const entry of listing.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab === -1) continue;
    const path = entry.slice(tab + 1);
    const blob = entry.slice(0, tab).split(" ")[2];
    paths.push(path);
    if (!entry.startsWith("160000 ")) blobs.set(path, blob);
    if (entry.startsWith("120000 ")) links.push({ path, blob });
  }
  return { paths, links, blobs };
}

async function readBlobs(runner: Runner, gitPath: string, blobs: string[], opts: RunOpts): Promise<string[]> {
  const stdin = blobs.map((blob) => `${blob}\n`).join("");
  const read = blobsFromBatch(await git(runner, gitPath, ["cat-file", "--batch"], { ...opts, stdin, stdoutEncoding: "latin1" }), blobs.length);
  return read.map((blob) => blob.toString("utf8"));
}

/** The blob of a symlink is its target, byte for byte: a name may end in a space or a newline. */
async function readLinkTree(runner: Runner, gitPath: string, sha: string, opts: RunOpts): Promise<LinkTree & { blobs: Map<string, string> }> {
  const { paths, links, blobs } = entriesOf(await git(runner, gitPath, ["ls-tree", "-r", "-z", "--full-tree", sha], opts));
  if (links.length === 0) return { paths, links: [], blobs };
  try {
    const targets = await readBlobs(runner, gitPath, links.map(({ blob }) => blob), opts);
    return { paths, links: links.map(({ path }, index) => ({ path, target: targets[index] })), blobs };
  } catch (error) {
    throw new UnreadableLinksError(error);
  }
}

export async function collectDiff(
  runner: Runner,
  gitPath: string,
  worktreePath: string,
  baseSha: string,
  /** Only a run that was told remarks is judged by them, and they cost a walk through the repository's files. */
  readImports = false,
): Promise<DiffStats> {
  // BP-327 put a guard here because the base arrived as free policy text: `--output=<path>` in
  // git's option slot writes that file under the operator's uid, and a positional that no `--` can
  // protect has to be refused before it reaches the command line. BP-382 changed what arrives —
  // workspace.ts resolves the base off the wire and hands over `rev-parse --verify`'s own output —
  // so the guard tightens from "is it a ref name" to "is it an object id". A ref name reaching
  // here would mean some caller went back to naming something the agent can rewrite.
  if (!BASE_OBJECT_ID.test(baseSha)) {
    throw new Error(
      `refusing base ${JSON.stringify(baseSha)}: git would not read it as an object id`,
    );
  }

  const opts: RunOpts = { cwd: worktreePath, timeoutMs: GIT_TIMEOUT_MS };

  // Resolved once, and every read below names the object id rather than the ref. `HEAD` is a file
  // the agent can rewrite between two calls, so a diff taken from one commit and a review taken
  // from another was a timing question rather than a guarantee — and the review gate now checks
  // this sha out to read the change (BP-404). Same rule the base already follows two blocks up.
  const headSha = (
    await git(runner, gitPath, ["rev-parse", "--verify", "HEAD^{commit}"], opts)
  ).trim();
  if (!BASE_OBJECT_ID.test(headSha)) {
    throw new Error(
      `refusing head ${JSON.stringify(headSha)}: git would not read it as an object id`,
    );
  }

  // Two trees, not a range: a merge-base is computed from history, and history is what the agent
  // rewrites to hide a file from this diff (BP-382).
  const numstatOutput = await git(
    runner,
    gitPath,
    [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--numstat",
      // A rename is printed as `old => new`, which is also a name a file may have: a new
      // `.github/workflows/q => r.yml` read back as `r.yml` (BP-1127). Without rename detection
      // every path is literal, and a rename is its deletion and its addition, both listed.
      "--no-renames",
      baseSha,
      headSha,
      "--",
    ],
    opts,
  );
  const { changedLines, changedFiles, suppressedDiffs } = parseNumstat(numstatOutput);

  // --no-ext-diff: a repo-local diff.external replaces the patch git prints with a program's
  // output, so the review gate would read attacker-chosen text while the commit held something
  // else — measured. repos.ts flags diff.external and the push refuses on it, but that is a
  // poisoned review followed by a refused push; this closes it where the diff is taken.
  //
  // --no-textconv: the sibling leaf. diff.<driver>.textconv is the same substitution through a
  // per-path attribute (.git/info/attributes, itself untracked and invisible to protected-paths)
  // instead of a blanket repo setting — measured with the attribute and driver both planted: an
  // unguarded call returns an empty patch and runs the textconv program, which is Bash back under
  // an agent this pipeline took Bash away from.
  // A third read, and the cheapest way to learn a thing `--numstat` cannot express: it prints a
  // symlink as `1  0  <path>`, exactly like a one-line text file. The mode is in `--raw`. Runs for
  // every diff. What the links say is in the tree of the head, read last.
  const rawOutput = await git(
    runner,
    gitPath,
    ["diff", "--no-ext-diff", "--no-textconv", "--raw", "--no-renames", baseSha, headSha, "--"],
    opts,
  );
  const changedLinks = new Set<string>();
  let touchesLinks = false;
  const gitlinks: string[] = [];
  for (const line of rawOutput.split("\n")) {
    // `:<oldmode> <newmode> <oldsha> <newsha> <status>\t<path>`, and a rename carries two paths —
    // the destination is the last, which is the one that exists after the change
    if (!line.startsWith(":")) continue;
    const [meta, ...paths] = line.split("\t");
    const fields = meta.slice(1).split(/\s+/);
    const path = refuseQuotedPath(paths[paths.length - 1]);

    if (fields[0] === "120000" || fields[1] === "120000") touchesLinks = true;
    /*
     * The one place `--numstat`'s `-` for both counts is NOT equivalent to "the patch does not
     * show it". A gitlink — a submodule pointer — measures `1  1` and prints two object ids:
     *
     *     -Subproject commit a45e9ae…
     *     +Subproject commit 97c1dd2…
     *
     * Which is the whole of what a reader is shown for a change that can carry anything at all.
     * Bumping one needs no `.gitmodules` edit either, so the protected path does not fire. Read
     * from the mode here because the mode is the only place it is expressed.
     */
    if (fields[1] === "160000") {
      suppressedDiffs.push(path);
      gitlinks.push(path);
      continue;
    }

    if (fields[1] === "120000") changedLinks.add(path);
  }

  const patchOutput = await git(
    runner,
    gitPath,
    ["diff", "--no-ext-diff", "--no-textconv", baseSha, headSha, "--"],
    opts,
  );
  const { patch, truncated } = boundPatch(patchOutput);

  const head = await readLinkTree(runner, gitPath, headSha, opts);
  const symlinks = head.links.filter(({ path }) => changedLinks.has(path));
  if (symlinks.length !== changedLinks.size) {
    throw new Error(`refusing the change: git lists ${changedLinks.size} changed symlinks and its tree has ${symlinks.length} of them`);
  }
  const base = touchesLinks ? await readLinkTree(runner, gitPath, baseSha, opts) : head;
  symlinks.push(...redirectedLinks(head, base, changedLinks));
  const faulty = faultyLinks(head, base, changedLinks);
  const unchangedLinks = placedLinks(head, changedLinks);

  const instructionImports = readImports
    ? await changedImports({ ...head, paths: head.paths.filter((path) => head.blobs.has(path)) }, [...changedFiles, ...symlinks.map(({ path }) => path)], (paths) => readBlobs(runner, gitPath, paths.map((path) => head.blobs.get(path)!), opts))
    : undefined;

  return { instructionImports, changedLines, changedFiles, patch, truncated, headSha, symlinks, faultyLinks: faulty, unchangedLinks, suppressedDiffs, gitlinks };
}


