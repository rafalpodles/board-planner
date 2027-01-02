import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join, resolve, sep } from "path";
import {
  CommitIdentity,
  MissingIdentityError,
  ResolvedIdentity,
  resolveCommitIdentity,
} from "./commit.js";
import { isGitRefName, WorkerConfig } from "./config.js";
import { entriesOf, FETCH_ALL_OBJECTS } from "./diff.js";
import { blobsFromBatch } from "./hidden-files.js";
import { plantedConfig, UNREADABLE_CONFIG } from "./repos.js";
import { CommandResult, Runner, RunOpts } from "./exec.js";
import { gitArgs, localGitEnv, requireGitPath } from "./git-safety.js";
import { dirReplaced, RecordedDir, recordDir } from "./sandbox.js";
import { GitPin, nodePointerFiles, pinTampering, PointerFiles, recordPin } from "./worktree-pin.js";
import { DISCARDED, nodeWorktreeDisk, WorktreeDisk } from "./worktree-disk.js";
import { builtOn, keptBranch, NOTHING_PUSHED, PushedCommits } from "./pushed-commits.js";

export { nodeWorktreeDisk, type WorktreeDisk };

const GIT_TIMEOUT_MS = 60_000;

/**
 * Which of the two things went wrong, because they are owed opposite treatment.
 *
 * `transport` — the remote could not be reached, or would not serve what it was asked for. Nothing
 * about the task caused it and the next task would fail identically, so the run is released with
 * its attempt refunded and the worker backs off.
 * `configuration` — the remote answered, and this repository has no such base branch. That belongs
 * to the project rather than the machine, it repeats until a human changes something, and every
 * other project on this worker is unaffected: the attempt is charged so the task escalates.
 */
export type BaseFaultKind = "transport" | "configuration";

/** The base could not be established from the remote. */
export class BaseUnavailableError extends Error {
  readonly kind: BaseFaultKind;

  constructor(message: string, kind: BaseFaultKind = "transport") {
    super(message);
    this.name = "BaseUnavailableError";
    this.kind = kind;
  }
}

/**
 * The shared checkout carries a key git would run, and the run is over before it does.
 *
 * Its own class because the pipeline owes this a different answer from every other creation
 * failure: the task did nothing, and the next task on this machine meets the same key.
 */
export class PoisonedCheckoutError extends Error {
  /** What was found — a key with its scope, or plantedConfig's sentinel for a config it cannot read. */
  readonly finding: string;

  /**
   * Which of the two, because they are owed different treatment — the same split, and for the same
   * reason, as `BaseUnavailableError.kind` above.
   *
   * `planted` — a key somebody put there. It repeats until a human removes it, so the project is
   * quarantined and the machine stops offering it.
   * `unreadable` — git would not answer. A checkout that has just been moved or re-cloned, a
   * machine under load, a 60-second timeout. The run is still refused, because a config this
   * cannot read is one it cannot vouch for — but latching a project off until the process
   * restarts on the strength of one bad answer is a different claim, and a wrong one.
   */
  readonly kind: "planted" | "unreadable";

  constructor(finding: string) {
    // Branched rather than phrased to fit both: this message is the only account of the failure
    // that reaches the board, and "an unreadable git config is in the git config" sends a person
    // looking for a planted key that was never found.
    super(
      finding === UNREADABLE_CONFIG
        ? "refusing to check out: the shared checkout's git config could not be read, so nothing can vouch for what a checkout would run"
        : `refusing to check out: ${JSON.stringify(finding)} is in the shared checkout's git config, and a checkout is where git runs one`
    );
    this.name = "PoisonedCheckoutError";
    this.finding = finding;
    this.kind = finding === UNREADABLE_CONFIG ? "unreadable" : "planted";
  }
}

/** The run was to go on from a commit and cannot. Never answered with a run from base: the caller decides that. */
export class StartUnavailableError extends Error {
  constructor(commit: string, readonly why: string) {
    const named = OBJECT_ID.test(commit) ? `\`${commit.slice(0, SHORT)}\`` : "an earlier commit";
    super(`this run was to continue from ${named}, but ${why}. Nothing was run, and the work was not started over from the base branch`);
    this.name = "StartUnavailableError";
  }
}

/** The remote could not be asked something a continued run turns on. This machine's fault, as an unreachable base is. */
export class RemoteUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteUnavailableError";
  }
}

// What a remote that answered says of a commit it will not give, beside every way of not answering
const REMOTE_HAS_NO_SUCH_COMMIT = /not our ref|unadvertised object|couldn't find remote ref/i;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHORT = 10;
// Anchored, since the message can hold a file name of the repository
const CLONE_LACKS_OBJECTS = /(?:^|failed: )(?:fatal|error): (?:could not fetch [0-9a-f]+ from promisor remote|unable to read (?:tree|sha1 file of) )/m;

/** Commits on the task's local branch that this worker has no record of making and did not find on the remote (BP-1300). */
export interface KeptCommits {
  from: string;
  branch: string;
  commits: number;
  /** False when the remote did not say, so that it may have them after all. */
  remoteAnswered: boolean;
}

export interface CreateOptions {
  /** The full id of the commit to continue from. Left out, the run starts from base. */
  startFrom?: string;
  /** The branch on the remote that holds the start, where it is not the run's own: of a pull request somebody else opened, or one whose work went aside. */
  remoteBranch?: string;
  /** Told once, when the kept branch is made and before the other is moved, so that the commits are not lost track of. */
  onKept?: (kept: KeptCommits) => Promise<void>;
}

export interface Worktree {
  path: string;
  /**
   * What the whole change is judged from: the base branch's head for a run from base, and for one
   * that continues, the commit its start and the base branch have in common. Resolved before the
   * agent runs and held in this process: a ref name is rewritable by the run.
   */
  baseSha: string;
  /** The commit a continued run goes on from; null for a run from base. What the run itself added is measured from `startOf`. */
  continuedFrom: string | null;
  /**
   * What no agent may push is judged from here, as long as the branch holds it when the push comes
   * (`pushJudgedFrom` in pipeline.ts). Not from the start when the start is the worker's own or was
   * never on the remote: what an earlier run wrote there has not met that rule yet. Not from the base
   * when a person's commits are in between, since those are theirs to push (BP-1293).
   */
  pushJudgedFrom: string;
  /**
   * Who this run's commits are by, resolved before the worktree exists and held in this process for
   * the same reason `baseSha` is. Every git call inside the checkout has `~/.gitconfig` out of the
   * picture (BP-516), so the identity that file holds has to travel with the run rather than be
   * read back at the commit.
   *
   * It is not evidence of who ran anything, and reading it early does not make it so: an earlier
   * run's agent can put a `user.email` in that file or in the shared `.git/config`, and neither is
   * a key git *runs*, so no scan refuses it. What a commit says about its author is worth exactly
   * what the machine's own configuration is worth. The identity a push acts under is pinned
   * separately (BP-373).
   *
   * Never absent: a machine git will not name an identity for is refused at `create`, before the
   * agent runs, rather than at the commit an hour of somebody's subscription later.
   */
  commitIdentity: CommitIdentity;
  /** Every git and gh call against `path` runs with this git dir, never through `path/.git` (BP-794). */
  pin: GitPin;
  /** `path` as `worktree add` left it; every confinement of the run is to this and never to `path` resolved again (BP-804). */
  dir: RecordedDir;
  /**
   * The `HOME` of a project's own gate commands. Beside the worktree rather than in it, so no diff
   * sees it, and under a root no confined process may write, so nothing can have planted it. Its
   * name keeps the task key, which is how `clear` removes it with the worktree.
   */
  gateHome: RecordedDir;
  /**
   * Replaces it with an empty one, after a step that committed: the next gate judges a new tree and
   * must start clean. Never by emptying: a gate command can swap the directory for a link to the real
   * home, and this runs unconfined. `discard` moves whatever is there aside and follows nothing.
   */
  emptyGateHome(): void;
  /** What a step or gate has done to the directory, `.git` or the index flags since creation, or null. */
  tampering(): Promise<string | null>;
  /**
   * Remembers a commit of this run's as the worker's own, which is what lets a later run move the
   * branch off it. Not one with a commit under it that somebody else made during the run.
   */
  recordCommit(commit: string): Promise<void>;
}

/** Where the commits this run makes begin. */
export function startOf(worktree: Pick<Worktree, "baseSha" | "continuedFrom">): string {
  return worktree.continuedFrom ?? worktree.baseSha;
}

export interface Workspace {
  create(taskKey: string, slug: string, options?: CreateOptions): Promise<Worktree>;
  destroy(taskKey: string): Promise<void>;
  /**
   * For a run that ends before it has a worktree to push from: keeps the commit it was to continue from
   * on a branch of its own in the clone, and names it. Null when the remote has the commit, or no clone does.
   */
  keepStart(taskKey: string, commit: string): Promise<Pick<KeptCommits, "branch" | "remoteAnswered"> | null>;
  listWorktrees(): Promise<string[]>;
}

/** A clean checkout of a base commit that no step has written in, for running the repository's own tests. */
export interface BaseCheckout {
  path: string;
  dir: RecordedDir;
  gateHome: RecordedDir;
  /** The clone's `.git`, as `GateContext` wants it. */
  checkoutGitDir: string;
  discard(): void;
}

/** What a run may ask of one repository's base branch beyond the commit it started from. */
export interface BaseAccess {
  /** The server's address for the repository, which is what an answer about it is remembered under. */
  remote: string;
  branch: string;
  /** Beside the run's own worktree and under the same key, so whatever clears the one clears the other. */
  checkoutBase(taskKey: string, baseSha: string): Promise<BaseCheckout>;
  /** Where the base branch is now, and the files that differ there from `baseSha`. */
  changedOnBase(baseSha: string): Promise<{ head: string; files: string[] }>;
  /** Where the base branch is now, without fetching anything. */
  baseHead(): Promise<string>;
  /** Fetches the base branch, for `checkoutBase` of the commit it answers. */
  fetchBase(): Promise<string>;
}

const GATE_HOME_SUFFIX = ".home";
const KEPT_BRANCH = /^[a-z0-9][a-z0-9_-]*-\d+\/kept-[0-9a-f]{10}$/;

/** The task a directory under the root belongs to: `<KEY>`, since BP-804 `<KEY>.<nonce>`, and that with `.home`. */
export function taskKeyOf(name: string): string {
  return name.split(".")[0];
}

// A worktree under the worker's own root belongs to a run that died with its process. Nothing
// holds it, and leaving it there makes the next attempt on that task collide with its own branch
//
// `held` is the exception, and it is required rather than defaulted for the reason
// `quarantineProject` is: an assembly that forgot it would destroy the one copy of a change
// somebody is being asked to accept, and would do it without anything failing to compile (BP-381).
export async function reapOrphans(
  workspace: Workspace,
  worktreeRoot: string,
  held: ReadonlySet<string>
): Promise<number> {
  const prefix = worktreeRoot.endsWith(sep) ? worktreeRoot : `${worktreeRoot}${sep}`;
  const names = (await workspace.listWorktrees().catch(() => []))
    .filter((path) => path.startsWith(prefix))
    .map((path) => path.slice(prefix.length))
    .filter((name) => name.length > 0 && !name.includes(sep));
  const orphans = [...new Set(names.map(taskKeyOf))].filter((taskKey) => taskKey.length > 0 && !held.has(taskKey));

  for (const taskKey of orphans) {
    await workspace.destroy(taskKey).catch(() => {});
  }
  return orphans.length;
}

export function createWorkspace(
  config: WorkerConfig,
  runner: Runner,
  gitPath: string,
  remoteEnv?: () => NodeJS.ProcessEnv,
  remoteUrl?: string,
  // The pinned GitHub account's identity; without one, whatever git config names (BP-779)
  pinnedIdentity?: CommitIdentity,
  files: PointerFiles = nodePointerFiles,
  disk: WorktreeDisk = nodeWorktreeDisk,
  record: PushedCommits = NOTHING_PUSHED
): Workspace & BaseAccess {
  // api.ts refuses a key that is not a name; this is the sink where a key becomes a path, and the
  // only place that can still tell a traversal from a directory name
  function pathFor(taskKey: string): string {
    const root = resolve(config.worktreeRoot);
    const path = resolve(root, taskKey);
    if (!path.startsWith(`${root}${sep}`)) {
      throw new Error(
        `refusing task key ${JSON.stringify(taskKey)}: its path falls outside the worktree root ${root}`
      );
    }
    return path;
  }

  async function git(args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<string> {
    const result = await runner.run(requireGitPath(gitPath), gitArgs(args), {
      cwd: config.repoPath,
      timeoutMs: GIT_TIMEOUT_MS,
      env: localGitEnv([], extraEnv),
    });
    if (result.timedOut) {
      throw new Error(`git ${args[0]} timed out after ${GIT_TIMEOUT_MS}ms`);
    }
    if (result.code !== 0) {
      throw new Error(`git ${args[0]} failed: ${result.stderr || result.stdout}`);
    }
    return result.stdout;
  }

  function ask(args: string[], stdin?: string): Promise<CommandResult> {
    return runner.run(requireGitPath(gitPath), gitArgs(args), {
      cwd: config.repoPath,
      timeoutMs: GIT_TIMEOUT_MS,
      env: localGitEnv(),
      ...(stdin === undefined ? {} : { stdin }),
    });
  }

  async function registeredWorktreePaths(): Promise<string[]> {
    const output = await git(["worktree", "list", "--porcelain"]);
    return output
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length).trim());
  }

  // Two clones in one parent directory share this root, and a run across both holds one entry per
  // clone under the same task key: a sweep that took every entry with the key removed the sibling's
  // fresh worktree. An entry whose pointer names another clone's metadata is that sibling's; one
  // with no readable pointer is a leftover nobody can claim and is still swept.
  async function belongsToAnotherClone(path: string): Promise<boolean> {
    const pointer = join(path, ".git");
    if (files.kind(pointer) !== "file") return false;
    let text: string;
    try {
      text = files.read(pointer);
    } catch {
      return false;
    }
    const named = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
    if (!named) return false;
    const metadata = files.realpath(dirname(resolve(path, named)));
    return metadata !== files.realpath(join(await commonDir(), "worktrees"));
  }

  // Every attempt's entry for the key, registered or merely on disk: a leftover symlink that git
  // never registered would otherwise fail every later `worktree add` with "already exists"
  async function clear(taskKey: string): Promise<void> {
    const root = resolve(config.worktreeRoot);
    pathFor(taskKey);
    const ours = (path: string) =>
      (dirname(path) === root || dirname(path) === files.realpath(root)) &&
      taskKeyOf(basename(path)) === taskKey;
    const registered = (await registeredWorktreePaths()).filter(ours);
    const known = registered.map((path) => join(root, basename(path)));
    const onDisk = [...known];
    for (const name of disk.names(root).filter((name) => taskKeyOf(name) === taskKey)) {
      const path = join(root, name);
      // A gate home belongs to whoever its worktree does: it has no pointer of its own, and one a
      // gate command wrote into it says nothing
      const owner = path.endsWith(GATE_HOME_SUFFIX) ? path.slice(0, -GATE_HOME_SUFFIX.length) : path;
      if (known.includes(path)) continue;
      if (known.includes(owner) || !(await belongsToAnotherClone(owner))) onDisk.push(path);
    }
    for (const path of new Set(onDisk)) {
      disk.discard(root, path);
    }
    for (const name of disk.names(root).filter((name) => name.startsWith(DISCARDED))) disk.discard(root, join(root, name));
    // Only this task's entries: `worktree prune` would also unregister any of the operator's own
    // worktrees whose directory is missing at that moment, an unmounted disk's say
    if (registered.length > 0) disk.forget(join(await commonDir(), "worktrees"), ours);
  }

  async function commonDir(): Promise<string> {
    const answered = (await git(["rev-parse", "--git-common-dir"])).replace(/\n$/, "");
    if (!answered) throw new Error("git named no common dir for the clone");
    return resolve(config.repoPath, answered);
  }

  // The answer must not come from anything repoPath/.git can redirect, and passing `url` rather
  // than the remote name `origin` is not enough to achieve that: a repository-local
  // url.<x>.insteadOf rewrites every URL git sees, including one given literally in argv, and no
  // GIT_CONFIG_* variable turns that off — GIT_CONFIG_NOSYSTEM and GIT_CONFIG_GLOBAL drop the
  // system and global files only. Measured; the comment that used to stand here claimed the
  // opposite and the gate was reopened through it.
  //
  // GH_CONFIG_DIR/XDG_CONFIG_HOME travel with it for the same reason delivery.ts carries them: the
  // credential helper is `gh`, and an operator who moved gh's config would otherwise be able to
  // push but not to resolve a base.
  //
  // No `-c` flags ride along: gitArgs()'s `-c credential.helper=` is the last thing git evaluates,
  // and for that multi-valued key it silently discards whatever env() installed — verified
  // empirically, and it made every https fetch fail to authenticate. hardenedGitConfig() already
  // covers hooksPath/fsmonitor/pager/protocol for this class of call, same as delivery's push.
  async function remoteRun(
    env: () => NodeJS.ProcessEnv,
    cwd: string,
    args: string[],
    extraEnv: NodeJS.ProcessEnv = {},
    input: Pick<RunOpts, "stdin" | "stdoutEncoding"> = {}
  ): Promise<CommandResult> {
    const result = await runner.run(requireGitPath(gitPath), args, {
      ...input,
      cwd,
      timeoutMs: GIT_TIMEOUT_MS,
      env: {
        ...localGitEnv(
          ["SSH_AUTH_SOCK", "GH_TOKEN", "GITHUB_TOKEN", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"],
          // The neutral GIT_DIR rides in the middle slot rather than after the hardening, so this
          // call site cannot decide what git reads on its way past (BP-516 review).
          extraEnv,
        ),
        ...env(),
      },
    });
    // A killed child contributes no stderr, so without this a 60 s hang and an instant refusal by
    // the server read identically to whoever has to diagnose it.
    if (result.timedOut) {
      return { ...result, stderr: `git ${args[0]} timed out after ${GIT_TIMEOUT_MS}ms` };
    }
    return result;
  }

  // Where the call that decides the base runs. `os.tmpdir()` is NOT a safe place for it: the agent
  // is handed TMPDIR (env.ts's allowlist) and can write there, the directory persists between
  // runs, and a `.git` file planted in it is honoured — GIT_CEILING_DIRECTORIES cannot prevent
  // that, because git documents that the ceiling never excludes the working directory itself, and
  // an entry equal to cwd is not even a proper ancestor, so it matches nothing at all. Measured.
  //
  // So: a fresh directory this process creates (mkdtemp is 0700 and its name is unpredictable, so
  // nothing can be lying in wait inside it), plus an explicit GIT_DIR, which makes git skip
  // repository discovery outright rather than merely bounding it.
  function withNeutralGitHome<T>(run: (opts: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), "bp-worker-base-"));
    return run({
      cwd: dir,
      env: { GIT_DIR: join(dir, "no-repository"), GIT_CEILING_DIRECTORIES: tmpdir() },
    }).finally(() => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // a leftover empty temp directory is not worth failing a run over
      }
    });
  }

  // ls-remote matches its pattern against the *tail* of a ref name at a `/` boundary, so asking
  // for refs/heads/main also returns refs/heads/aaa/refs/heads/main — which sorts first. Taking
  // the first line hands the base to anyone who can push a branch to the base repository, which
  // includes this worker. Only the exact ref counts.
  function shaForExactRef(lsRemoteStdout: string, ref: string): string {
    for (const line of lsRemoteStdout.split("\n")) {
      // ls-remote prints exactly `<oid> TAB <ref>`; the ref name is what has to match, and the
      // object id is verified as an object further down rather than by its spelling here.
      const [sha, name] = line.trim().split(/\s+/);
      if (name === ref && sha) return sha;
    }
    return "";
  }

  const lsRemoteRefs = (env: () => NodeJS.ProcessEnv, url: string, pattern: string): Promise<CommandResult> =>
    withNeutralGitHome(({ cwd, env: neutralEnv }) => remoteRun(env, cwd, ["ls-remote", "--", url, pattern], neutralEnv));

  /** Objects only: no ref of the operator's clone moves, FETCH_HEAD included. */
  async function fetchObjects(...wanted: string[]): Promise<CommandResult | null> {
    if (!remoteEnv || !remoteUrl) return null;
    return remoteRun(
      remoteEnv,
      config.repoPath,
      ["fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", "--stdin", "--", remoteUrl],
      { LC_ALL: "C" },
      { stdin: wanted.map((each) => `${each}\n`).join("") }
    );
  }

  const isCommit = async (sha: string): Promise<boolean> =>
    (await ask(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`])).stdout.trim() === sha;
  const isAncestor = async (ancestor: string, of: string): Promise<boolean> =>
    (await ask(["merge-base", "--is-ancestor", ancestor, of])).code === 0;

  interface Start {
    mergeBase: string;
    pushJudgedFrom: string;
  }

  async function resolveStart(commit: string, baseHead: string, branch: string, remoteBranch: string): Promise<Start> {
    const refuse = (why: string) => new StartUnavailableError(commit, why);
    if (!OBJECT_ID.test(commit)) throw refuse("what it was given is not the full id of a commit");

    // Cut history answers the questions below as if it were whole
    const shallow = await ask(["rev-parse", "--is-shallow-repository"]);
    if (shallow.code !== 0 || shallow.stdout.trim() !== "false") {
      throw refuse("this machine's clone is shallow, so what the commit was built on cannot be read. Run `git fetch --unshallow` in it");
    }

    const typeOf = async () => (await ask(["cat-file", "-t", commit])).stdout.trim();
    let type = await typeOf();
    if (!type) {
      const fetched = await fetchObjects(commit);
      type = await typeOf();
      if (!type && fetched && fetched.code !== 0 && !REMOTE_HAS_NO_SUCH_COMMIT.test(fetched.stderr)) {
        throw new RemoteUnavailableError(
          `could not fetch ${commit.slice(0, SHORT)}, the commit to continue from, from ${remoteUrl} (${fetched.stderr || fetched.stdout || "fetch failed"})`
        );
      }
      if (!type) throw refuse("this machine does not have that commit and neither does the remote");
    }
    if (type === "tag") throw refuse("that is the id of an annotated tag. Name the commit the tag points to");
    if (type !== "commit") throw refuse(`that is the id of a ${type}, not of a commit`);

    const common = await ask(["merge-base", "--all", baseHead, commit]);
    if (common.code !== 0 && common.code !== 1) {
      throw refuse("git could not read the history under it");
    }
    const bases = common.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    if (bases.length === 0) throw refuse(`it shares no history with ${config.baseBranch}`);
    if (bases.length > 1) {
      throw refuse(`it and ${config.baseBranch} have merged each other, so there is no one commit to judge the change from`);
    }

    const [mergeBase] = bases;
    const under = builtOn(record, branch, commit);
    const head = await remoteBranchHead(remoteBranch);
    if (head) record.seen(remoteBranch, head);
    const judgedAlready = head !== "" && !(await isAncestor(under, mergeBase)) && (await isAncestor(under, head));
    return { mergeBase, pushJudgedFrom: judgedAlready ? under : mergeBase };
  }

  /** Where the branch is on the remote now, with its commits in the clone, or empty where there is no such branch. */
  async function remoteBranchHead(branch: string): Promise<string> {
    if (!remoteEnv || !remoteUrl) return "";
    const ref = `refs/heads/${branch}`;
    const unread = (said: CommandResult | null) =>
      new RemoteUnavailableError(`could not read ${ref} from ${remoteUrl} (${said?.stderr || said?.stdout || "no answer"})`);
    const listed = await lsRemoteRefs(remoteEnv, remoteUrl, ref);
    if (listed.code !== 0) throw unread(listed);
    const head = shaForExactRef(listed.stdout, ref);
    if (head && !(await isCommit(head))) {
      const fetched = await fetchObjects(ref);
      if (!(await isCommit(head))) throw unread(fetched);
    }
    return head;
  }

  /** The commits under `tip` and under none of `bases`, or null when git could not walk them. */
  async function beyond(tip: string, bases: string[], ignoreMissing = false): Promise<string[] | null> {
    const listed = await ask(
      ["rev-list", ...(ignoreMissing ? ["--ignore-missing"] : []), "--stdin"],
      [tip, ...bases.map((base) => `^${base}`)].map((line) => `${line}\n`).join("")
    );
    if (listed.code !== 0 || listed.timedOut) return null;
    return listed.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  }

  async function remoteHeads(): Promise<{ sha: string; ref: string }[] | null> {
    if (!remoteEnv || !remoteUrl) return null;
    const listed = await lsRemoteRefs(remoteEnv, remoteUrl, "refs/heads/*");
    if (listed.code !== 0) return null;
    return listed.stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .map(([sha, ref]) => ({ sha, ref }))
      .filter(({ sha, ref }) => OBJECT_ID.test(sha) && ref?.startsWith("refs/heads/"));
  }

  /** What is under `tip` that this worker has no record of making and did not find on the remote. */
  async function unpushedByOthers(
    tip: string,
    branch: string,
    known: string[]
  ): Promise<{ left: Set<string>; remoteAnswered: boolean }> {
    const left = new Set((await beyond(tip, known)) ?? [tip]);
    for (const { commit, base } of record.made(branch)) {
      if (left.size === 0) break;
      if (!OBJECT_ID.test(commit) || !OBJECT_ID.test(base)) continue;
      for (const own of (await beyond(commit, [base])) ?? []) left.delete(own);
    }
    if (left.size === 0) return { left, remoteAnswered: true };

    const heads = await remoteHeads();
    if (!heads) return { left, remoteAnswered: false };
    const dropPushed = async () => {
      const unpushed = await beyond(tip, [...known, ...heads.map((head) => head.sha)], true);
      if (!unpushed) return;
      const still = new Set(unpushed);
      for (const sha of left) if (!still.has(sha)) left.delete(sha);
    };
    await dropPushed();
    if (left.size === 0 || heads.length === 0) return { left, remoteAnswered: true };
    const fetched = await fetchObjects(...heads.map(({ ref, sha }) => (isGitRefName(ref) ? ref : sha)));
    await dropPushed();
    return { left, remoteAnswered: fetched?.code === 0 };
  }

  /** The kept branch of the task that has the commit already. */
  const keptWith = async (taskKey: string, commit: string): Promise<string> =>
    (await ask(["for-each-ref", "--count=1", `--contains=${commit}`, "--format=%(refname:short)", `refs/heads/${taskKey.toLowerCase()}/kept-*`])).stdout.trim();

  const tipOf = async (branch: string): Promise<string> =>
    (await git(["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`])).trim();

  async function keepUnpushed(
    taskKey: string,
    branch: string,
    tip: string,
    known: string[],
    onKept: CreateOptions["onKept"]
  ): Promise<void> {
    if (!tip) return;
    const { left, remoteAnswered } = await unpushedByOthers(tip, branch, known);
    if (left.size === 0) return;
    // Git will not move a branch somebody has checked out, so there is nothing to save it from
    if ((await git(["worktree", "list", "--porcelain"])).split("\n").includes(`branch refs/heads/${branch}`)) return;

    if (await keptWith(taskKey, tip)) return;
    const kept = keptBranch(taskKey, tip);
    if ((await ask(["branch", "--no-track", "--", kept, tip])).code !== 0) {
      throw new Error(
        `\`${branch}\` in this machine's clone holds commits that may be nowhere else, and git could not put them on \`${kept}\`, so it was not moved`
      );
    }
    await onKept?.({ from: branch, branch: kept, commits: left.size, remoteAnswered });
  }

  async function dropKeptInBase(baseHead: string): Promise<void> {
    const listed = await ask(["for-each-ref", `--merged=${baseHead}`, "--format=%(refname:short)", "refs/heads/*/kept-*"]);
    const names = listed.stdout.split("\n").filter((name) => KEPT_BRANCH.test(name));
    if (listed.code === 0 && names.length > 0) await ask(["branch", "-D", "--", ...names]);
  }

  async function readRemoteHead(env: () => NodeJS.ProcessEnv, url: string): Promise<string> {
    const ref = `refs/heads/${config.baseBranch}`;
    const lsRemote = await lsRemoteRefs(env, url, ref);
    if (lsRemote.code !== 0) {
      throw new BaseUnavailableError(
        `could not read ${ref} from ${url} (${lsRemote.stderr || lsRemote.stdout || "ls-remote failed"})`
      );
    }

    const remoteSha = shaForExactRef(lsRemote.stdout, ref);
    if (!remoteSha) {
      throw new BaseUnavailableError(`${url} did not report ${ref}`, "configuration");
    }
    return remoteSha;
  }

  // FETCH_HEAD, refs/remotes/origin/<branch> — whatever `git fetch` leaves behind to say what it
  // got — lives in the same shared ref store this module stopped trusting names in. BP-349's
  // confinement keeps the agent out of it, and none of what follows leans on that: the store is
  // shared with every other worktree of this clone, and the confinement is the operator's to
  // switch off. ls-remote's answer is read straight off this process's own stdout, in memory, before
  // anything is written to disk; rev-parse is then asked about that exact object id, a
  // content-addressed lookup no planted ref can redirect. The fetch itself may still be
  // redirected — it has to run inside the clone to write objects there — but that is harmless:
  // a server the agent points us at cannot make *this* sha appear.
  async function resolveFreshBase(env: () => NodeJS.ProcessEnv, url: string): Promise<string> {
    const remoteSha = await readRemoteHead(env, url);

    // `--` guards both positional arguments: without it a value beginning with a dash is read as
    // an option, and --upload-pack=<cmd> runs that command. delivery.ts guards its push the same
    // way, for the same reason.
    const fetched = await remoteRun(env, config.repoPath, [
      "fetch",
      "--no-tags",
      "--",
      url,
      config.baseBranch,
    ]);
    if (fetched.code !== 0) {
      throw new BaseUnavailableError(
        `could not fetch ${config.baseBranch} from ${url} (${fetched.stderr || fetched.stdout || "fetch failed"})`
      );
    }

    // `^{commit}` is load-bearing, and it is the only thing proving the fetch actually delivered
    // anything: `rev-parse --verify <sha>` exits 0 for an object that is NOT present and simply
    // echoes the sha back, while `<sha>^{commit}` requires it locally. It refuses a blob or a
    // tree; it does not refuse an annotated tag — it peels one, returning a different sha than the
    // one asked for, which is why the result is what gets used rather than remoteSha.
    try {
      return (await git(["rev-parse", "--verify", `${remoteSha}^{commit}`])).trim();
    } catch (error) {
      throw new BaseUnavailableError(
        `fetched ${config.baseBranch} from ${url} but ${remoteSha} did not resolve afterwards (${String(error)})`
      );
    }
  }

  // There is deliberately no fallback to the local ref. That ref is writable by the agent of any
  // run that has ever executed against this checkout and it survives between runs, so reading it
  // is the vulnerability this module exists to close — and an agent can force a fallback on
  // purpose by planting an http.proxy or an insteadOf that points at nothing. A base that cannot
  // be verified fails the run instead: an operator sees why, and no gate ever judges a diff
  // against a base somebody else chose.
  async function resolveBase(read: typeof resolveFreshBase = resolveFreshBase): Promise<string> {
    if (!remoteEnv || !remoteUrl) {
      throw new BaseUnavailableError(
        `no remote is configured for this checkout, so ${config.baseBranch} could only be read from the local ref store, which a previous run's agent can write`,
        "configuration"
      );
    }
    return read(remoteEnv, remoteUrl);
  }

  async function fetchBase(): Promise<string> {
    await refuseIfPoisoned();
    return resolveBase();
  }

  const objectsMissing = (what: string, whose: string, error: unknown) =>
    new BaseUnavailableError(
      `could not read the ${what} of ${whose}: run \`${FETCH_ALL_OBJECTS}\` in ${config.repoPath} (${error instanceof Error ? error.message : String(error)})`
    );

  /**
   * The checkout and every diff of the run read files and links without the credentials of the remote.
   * In a partial clone that may need a fetch, so it is made here, with them, before a model step is paid for.
   */
  async function bringObjects(env: () => NodeJS.ProcessEnv, startSha: string, comparedWith: string[], whose: string): Promise<void> {
    async function bring(what: string, args: string[], input?: Pick<RunOpts, "stdin" | "stdoutEncoding">, check?: (stdout: string) => void): Promise<string> {
      try {
        const read = await remoteRun(env, config.repoPath, args, {}, input);
        if (read.code !== 0 || read.timedOut) throw new Error(read.stderr || `git ${args[0]} failed`);
        check?.(read.stdout);
        return read.stdout;
      } catch (error) {
        throw objectsMissing(what, whose, error);
      }
    }

    const { links: entries } = entriesOf(await bring("files", ["ls-tree", "-r", "-z", "--full-tree", startSha]));
    const links = new Set(entries.map(({ blob }) => blob));
    // What they share with the start is the start's own, so what differs is the rest. The base head is
    // expected to be complete in the clone; where it is not, the checkout says so
    for (const commit of new Set(comparedWith)) {
      if (commit === startSha) continue;
      await bring("files", ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", commit, startSha, "--"]);
    }
    if (links.size === 0) return;
    const stdin = [...links].map((blob) => `${blob}\n`).join("");
    await bring("symlinks", ["cat-file", "--batch"], { stdin, stdoutEncoding: "latin1" }, (stdout) => blobsFromBatch(stdout, links.size));
  }

  /**
   * Whether the machine has nobody to commit as, or this checkout is what broke the answer.
   *
   * Asked in a directory with no repository in it, so the answer is the machine's own config and
   * nothing else. It matters because the two settlements are opposite, and the cheaper key is the
   * one that used to cost more: `user.name = ""` in the shared `.git/config` is well-formed,
   * carries no program, is invisible to every scan — and made `git var` refuse, which released the
   * whole worker's pass. An executable key planted beside it only quarantines its own checkout
   * (BP-516 review).
   */
  async function whoseFault(inTheCheckout: ResolvedIdentity): Promise<"machine" | "checkout"> {
    if (inTheCheckout.ok) return "machine";
    const onTheMachine = await withNeutralGitHome(({ cwd, env }) =>
      resolveCommitIdentity(runner, gitPath, cwd, env),
    );
    return onTheMachine.ok ? "checkout" : "machine";
  }

  /**
   * `git worktree add` checks files **out**, and a checkout is where a `filter.<name>.smudge`
   * runs — so a key an earlier run's agent planted in the shared `<main>/.git/config` executes
   * inside this module, on every later attempt, before any gate has seen anything. BP-403's guard
   * is in `commitAll`, downstream of the run this one would already have started. Measured on git
   * 2.50.1: workspace.planted-config.integration.test.ts plants one and watches git run it.
   */
  async function refuseIfPoisoned(): Promise<void> {
    // The scan and the checkout read the same config, because both go through `localGitEnv`. A scan
    // judging a config git will not read answers a different question from the one asked, in both
    // directions: it would refuse over an operator's own credential helper, and — measured — one
    // malformed line in `~/.gitconfig` makes `--local --list` exit 128, which is read as unreadable
    // and refuses every project on the machine until somebody notices.
    const planted = await plantedConfig(runner, gitPath, config.repoPath);
    if (planted) throw new PoisonedCheckoutError(planted);
  }

  return {
    async create(taskKey, slug, { startFrom, remoteBranch, onKept } = {}) {
      const path = `${pathFor(taskKey)}.${disk.nonce()}`;
      const branch = `${taskKey.toLowerCase()}/${slug}`;

      // First, ahead of the fetch and well ahead of `worktree add`. That command checks files
      // **out**, and a checkout is exactly where a `filter.<name>.smudge` runs — so a key planted
      // in the shared `<main>/.git/config` by an earlier run's agent executes inside this call, on
      // every later attempt, before any gate has seen anything. BP-403's guard is in `commitAll`,
      // downstream of the run this one would already have started. Measured on git 2.50.1:
      // workspace.planted-config.integration.test.ts plants one and watches git run it.
      await refuseIfPoisoned();

      // Before the fetch and before the worktree, because nothing about the answer needs either:
      // a machine git will not name an identity for fails every task it takes, and finding that
      // out after two network round-trips and a checkout spends a claim on a question that could
      // have been asked first. (The pipeline's own catch destroys the worktree either way — the
      // saving is the work not done, not a leak avoided.) Read in the shared checkout, which is
      // the config a linked worktree has: the per-worktree scope is the only thing that could
      // differ, and a key in it is refused above.
      const identity: ResolvedIdentity = pinnedIdentity
        ? { ok: true, identity: pinnedIdentity }
        : await resolveCommitIdentity(runner, gitPath, config.repoPath);
      if (!identity.ok) throw new MissingIdentityError(identity.reason, await whoseFault(identity));

      let baseSha: string;
      try {
        baseSha = await resolveBase();
      } catch (error) {
        // A BaseUnavailableError already says which branch, which remote and what git answered, so
        // wrapping it restated the first clause of its own message — "could not resolve base
        // branch main: could not read refs/heads/main from …" — inside a notification budget of
        // two hundred characters (BP-619). Rethrown as it is, kind and all.
        if (error instanceof BaseUnavailableError) throw error;
        // Anything else reached here without naming the subject, so this is where it is named. The
        // pipeline tells a machine fault from a project's own misconfiguration by the kind, and an
        // unexpected throw is this machine's until something says otherwise.
        throw new BaseUnavailableError(
          `could not resolve base branch ${config.baseBranch}: ${String(error)}`,
          "transport"
        );
      }

      const start = startFrom === undefined ? null : await resolveStart(startFrom, baseSha, branch, remoteBranch ?? branch);
      const startSha = startFrom ?? baseSha;

      await clear(taskKey);
      await dropKeptInBase(baseSha);
      const keep = (tip: string) => keepUnpushed(taskKey, branch, tip, [baseSha, startSha], onKept);
      const tip = await tipOf(branch);
      await keep(tip);
      const judgedFrom = { baseSha: start?.mergeBase ?? baseSha, pushJudgedFrom: start?.pushJudgedFrom ?? baseSha };
      const whose = startFrom === undefined ? config.baseBranch : `${config.baseBranch} and ${startFrom.slice(0, SHORT)}`;
      if (remoteEnv) {
        // The credentials go to a git that reads the shared config, as in the checkout below
        await refuseIfPoisoned();
        await bringObjects(remoteEnv, startSha, [baseSha, judgedFrom.baseSha, judgedFrom.pushJudgedFrom], whose);
      }
      // Again, immediately before the checkout. The scan above and this command are separate
      // processes with a fetch between them — two network round-trips, which is a window an
      // attacker with a watcher can win: measured, replanting 50ms after the first scan got the
      // payload run five times out of five. This does not close the race, and nothing short of not
      // sharing `.git` would; it shortens it from two round-trips to one spawn.
      await refuseIfPoisoned();
      const moved = await tipOf(branch);
      if (moved !== tip) await keep(moved);
      // -B resets the branch instead of failing if a crashed previous attempt already created it
      try {
        await git(["worktree", "add", "-B", branch, "--", path, startSha], { LC_ALL: "C" });
      } catch (error) {
        throw remoteEnv && CLONE_LACKS_OBJECTS.test(String(error)) ? objectsMissing("files", whose, error) : error;
      }
      const dir = recordDir(path, files.realpath, files.lstat);
      const gateHomePath = `${path}${GATE_HOME_SUFFIX}`;
      disk.makeDir(gateHomePath);
      const gateHome = recordDir(gateHomePath, files.realpath, files.lstat);
      const pin = await recordPin(runner, gitPath, config.repoPath, path, files);
      const under = startFrom === undefined ? baseSha : builtOn(record, branch, startFrom);
      const own = new Set<string>();
      return {
        path,
        ...judgedFrom,
        continuedFrom: startFrom ?? null,
        commitIdentity: identity.identity,
        pin,
        dir,
        gateHome,
        emptyGateHome(this: Worktree) {
          disk.discard(dirname(gateHomePath), gateHomePath);
          disk.makeDir(gateHomePath);
          this.gateHome = recordDir(gateHomePath, files.realpath, files.lstat);
        },
        tampering: async () => {
          const replaced = dirReplaced(dir, files.lstat);
          return replaced ? `its directory ${replaced}` : pinTampering(runner, gitPath, pin, files);
        },
        recordCommit: async (commit) => {
          own.add(commit);
          const made = await beyond(commit, [startSha]);
          if (made?.every((each) => own.has(each))) record.making(branch, { commit, base: under });
        },
      };
    },

    async destroy(taskKey) {
      await clear(taskKey);
    },

    async keepStart(taskKey, commit) {
      if (!OBJECT_ID.test(commit) || !(await isCommit(commit))) return null;
      const heads = await remoteHeads();
      if (heads && (await beyond(commit, heads.map((head) => head.sha), true))?.length === 0) return null;
      const already = await keptWith(taskKey, commit);
      const kept = already || keptBranch(taskKey, commit);
      return already || (await ask(["branch", "--no-track", "--", kept, commit])).code === 0 ? { branch: kept, remoteAnswered: heads !== null } : null;
    },

    remote: remoteUrl ?? "",
    branch: config.baseBranch,

    async checkoutBase(taskKey, baseSha) {
      const root = resolve(config.worktreeRoot);
      const path = `${pathFor(taskKey)}.${disk.nonce()}`;
      const gateHomePath = `${path}${GATE_HOME_SUFFIX}`;
      const common = await commonDir();
      const discard = () => {
        disk.discard(root, path);
        disk.discard(root, gateHomePath);
        disk.forget(join(common, "worktrees"), (workTree) => basename(workTree) === basename(path));
      };
      try {
        // The run has executed the agent's code since `create` asked, and this checks files out too
        await refuseIfPoisoned();
        await git(["worktree", "add", "--detach", "--", path, baseSha]);
        disk.makeDir(gateHomePath);
        return {
          path,
          dir: recordDir(path, files.realpath, files.lstat),
          gateHome: recordDir(gateHomePath, files.realpath, files.lstat),
          checkoutGitDir: files.realpath(common),
          discard,
        };
      } catch (error) {
        discard();
        throw error;
      }
    },

    async changedOnBase(baseSha) {
      const head = await fetchBase();
      if (head === baseSha) return { head, files: [] };
      // Two trees and no renames, as collectDiff reads the change, so the names of both can be compared
      const names = await git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", baseSha, head, "--"]);
      return { head, files: names.split("\0").filter(Boolean) };
    },

    baseHead: () => resolveBase(readRemoteHead),

    fetchBase,

    listWorktrees() {
      return registeredWorktreePaths();
    },
  };
}
