import { execFileSync } from "child_process";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, it, expect, vi } from "vitest";
import { createWorkspace, reapOrphans, Workspace, WorktreeDisk } from "./workspace.js";
import { CommandResult, RunOpts } from "./exec.js";
import { gitArgs } from "./git-safety.js";
import { scopedConfigListZ } from "./config-list.fixtures.js";

// Named separately because a test asserts the scan runs in it, and `config` is cast to `never`
// to stand in for the whole WorkerConfig — reading a property back off that cast does not
// typecheck.
const REPO_PATH = "/repo";

const config = {
  repoPath: REPO_PATH,
  worktreeRoot: "/worktrees",
  baseBranch: "main",
} as never;

// Not the literal "git" — see commit.test.ts's gitPath comment (BP-641 review).
const gitPath = "/opt/homebrew/bin/git";

function runnerReturning(stdout = "") {
  const run = vi.fn().mockResolvedValue({ code: 0, stdout, stderr: "", timedOut: false });
  return { runner: { run }, run };
}

// Every local call carries the hardening flags gitArgs prepends — stripped here so the response
// maps below keep naming the real git subcommand. What those flags ARE is git-safety.test.ts's
// subject; taking them from the same source is what stops this file breaking every time one is
// added. The ls-remote/fetch calls carry no such prefix (workspace.ts composes their env instead
// of their args — see workspace.ts's remoteRun), so responses key on the raw args for those.
const HARDENING_PREFIX = gitArgs([]);
const REMOTE_URL = "https://git.example/acme/repo.git";
const LS_REMOTE = `ls-remote -- ${REMOTE_URL} refs/heads/main`;
const FETCH = `fetch --no-tags -- ${REMOTE_URL} main`;
const LOCAL_REF = "rev-parse --verify main^{commit}";
const CONFIG_LIST = "config --list -z --show-scope --no-includes";
// Who the run's commits will be by, asked of git once before the agent starts (BP-516). A machine
// git will not name one for is refused at `create`, so every fixture that expects a worktree has
// to answer it — which is also what makes the wiring testable at all.
const IDENT = "var GIT_AUTHOR_IDENT";
const IDENT_LINE = "The Operator <operator@example.com> 1789000000 +0200\n";
// …and whether anybody chose that address. git guesses one from the hostname otherwise, and only
// refuses the guess where the hostname has no dot in it, so asking git alone is host-dependent.
const IDENT_EMAIL = "config --get user.email";
// Where the new worktree's git dir is, derived from the clone right after `worktree add` (BP-794)
const GIT_DIR = "rev-parse --git-common-dir";
// A clone whose admin dir for each worktree says what git would write for it
const POINTER_FILES = {
  read(path: string): string {
    const admin = /^\/repo\/\.git\/worktrees\/([^/]+)\/(gitdir|commondir)$/.exec(path);
    if (admin) return admin[2] === "gitdir" ? `/worktrees/${admin[1]}/.git\n` : "../..\n";
    const pointer = /^\/worktrees\/([^/]+)\/\.git$/.exec(path);
    return pointer ? `gitdir: /repo/.git/worktrees/${pointer[1]}\n` : "";
  },
  kind: () => "file" as const,
  list: (dir: string) => (dir === "/repo/.git/worktrees" ? ["CP-158.a1", "BP-1.a1", "CP-1.a1"] : []),
  realpath: (path: string) => path,
  lstat: () => ({ dev: 1, ino: 1, isDirectory: () => true, isSymbolicLink: () => false }),
};

// Nothing on disk, and every attempt's name ends in `.a1`
function fakeDisk(names: string[] = []) {
  return {
    names: vi.fn(() => names),
    makeDir: vi.fn<WorktreeDisk["makeDir"]>(),
    discard: vi.fn<WorktreeDisk["discard"]>(),
    forget: vi.fn<WorktreeDisk["forget"]>(),
    nonce: () => "a1",
  };
}

function fakeGit(responses: Record<string, Partial<CommandResult>>) {
  const run = vi.fn(async (_command: string, args: string[], _opts: RunOpts): Promise<CommandResult> => {
    const hardened = HARDENING_PREFIX.every((flag, index) => args[index] === flag);
    const key = (hardened ? args.slice(HARDENING_PREFIX.length) : args).join(" ");
    const override = responses[key];
    return { code: 0, stdout: "", stderr: "", timedOut: false, ...override };
  });
  return { runner: { run }, run };
}

// The base always comes off the wire now; these are the three calls that resolve it.
function baseFromRemote(sha: string, extra: Record<string, Partial<CommandResult>> = {}) {
  return {
    [LS_REMOTE]: { stdout: `${sha}\trefs/heads/main\n` },
    [FETCH]: { stdout: "" },
    [`rev-parse --verify ${sha}^{commit}`]: { stdout: `${sha}\n` },
    "worktree list --porcelain": { stdout: "" },
    [IDENT]: { stdout: IDENT_LINE },
    [IDENT_EMAIL]: { stdout: "operator@example.com\n" },
    [GIT_DIR]: { stdout: "/repo/.git\n" },
    ...extra,
  };
}

function withRemote(runner: Parameters<typeof createWorkspace>[1], env: () => NodeJS.ProcessEnv = () => ({})) {
  return createWorkspace(config, runner, gitPath, env, REMOTE_URL, undefined, POINTER_FILES, fakeDisk());
}

function ranAny(run: { mock: { calls: unknown[][] } }, fragment: string): boolean {
  return run.mock.calls.some((call) => (call[1] as string[]).join(" ").includes(fragment));
}

function readsLocalRef(run: { mock: { calls: unknown[][] } }): boolean {
  return run.mock.calls.some((call) => (call[1] as string[]).join(" ").includes(LOCAL_REF));
}

describe("createWorkspace", () => {
  /**
   * BP-516. `~/.gitconfig` is out of the picture on every call that stages or commits, so the
   * identity has to travel with the run — and the seam that carries it had no test at all:
   * returning `commitIdentity: null` from here left the whole suite green while every task on the
   * machine would have failed at its commit (BP-516 review).
   */
  describe("who the run's commits will be by", () => {
    it("carries the identity git names for the checkout it will commit in", async () => {
      const { runner, run } = fakeGit(baseFromRemote("base1"));

      const result = await withRemote(runner).create("CP-158", "worker");

      expect(result.commitIdentity).toEqual({
        name: "The Operator",
        email: "operator@example.com",
      });
      // Asked in the shared checkout, before the worktree exists: the local config a linked
      // worktree reads is that same file, and asking first is what keeps a machine that cannot
      // answer from spending a fetch and a checkout to find out.
      expect(run).toHaveBeenCalledWith(
        gitPath,
        [...HARDENING_PREFIX, "var", "GIT_AUTHOR_IDENT"],
        expect.objectContaining({ cwd: REPO_PATH }),
      );
    });

    // BP-779. A pinned GitHub account is who the run commits as, whatever the machine's own
    // config names — and git is not asked, so nothing is written to the checkout either.
    it("carries the pinned account's identity instead of asking git", async () => {
      const { runner, run } = fakeGit(baseFromRemote("base1"));
      const pinned = { name: "Octo Cat", email: "1+octocat@users.noreply.github.com" };

      const result = await createWorkspace(config, runner, gitPath, () => ({}), REMOTE_URL, pinned, POINTER_FILES, fakeDisk()).create(
        "CP-158",
        "worker",
      );

      expect(result.commitIdentity).toEqual(pinned);
      expect(ranAny(run, "GIT_AUTHOR_IDENT")).toBe(false);
      expect(ranAny(run, "config user")).toBe(false);
    });

    // Before the agent, not at the commit: every task this machine takes meets the same wall, and
    // finding out at the commit costs a whole run of somebody's subscription.
    it("refuses to make a worktree at all when git names nobody", async () => {
      const { runner, run } = fakeGit(
        baseFromRemote("base1", {
          [IDENT]: { code: 128, stderr: "fatal: unable to auto-detect email address" },
        }),
      );

      await expect(withRemote(runner).create("CP-158", "worker")).rejects.toMatchObject({
        name: "MissingIdentityError",
        kind: "machine",
        message: expect.stringContaining("auto-detect email address"),
      });
      expect(ranAny(run, "worktree add"), "a worktree was made anyway").toBe(false);
    });

    /**
     * Whose fault it is decides the settlement, and the cheaper key is the one that used to cost
     * more: `user.name = ""` in the shared `.git/config` is well-formed, carries no program and is
     * invisible to every scan — and it made git refuse, which released the machine's whole pass.
     * An executable key planted beside it only quarantines its own checkout (BP-516 review).
     */
    it("blames the checkout, not the machine, when only the checkout's config breaks the answer", async () => {
      const responses = baseFromRemote("base1", {
        [IDENT]: { code: 128, stderr: 'fatal: empty ident name (for <op@example.com>) not allowed' },
      });
      const { runner } = fakeGit({
        ...responses,
        // The same question asked where no repository can answer it: the machine itself is fine.
        // fakeGit keys on the args, so the neutral probe is told apart by its own cwd below.
      });
      const inner = runner.run;
      runner.run = vi.fn(async (command: string, args: string[], opts: RunOpts) => {
        const neutral = opts.cwd !== REPO_PATH && args.includes("GIT_AUTHOR_IDENT");
        if (neutral) return { code: 0, stdout: IDENT_LINE, stderr: "", timedOut: false };
        return inner(command, args, opts);
      }) as never;

      await expect(withRemote(runner).create("CP-158", "worker")).rejects.toMatchObject({
        name: "MissingIdentityError",
        kind: "checkout",
        message: expect.stringContaining("empty ident name"),
      });
    });
  });

  it("creates a worktree on a task-keyed branch", async () => {
    const { runner, run } = fakeGit(baseFromRemote("base1"));
    const result = await withRemote(runner).create("CP-158", "worker");

    expect(result.path).toBe("/worktrees/CP-158.a1");
    expect(result.baseSha).toBe("base1");
    expect(run).toHaveBeenCalledWith(
      gitPath,
      [...HARDENING_PREFIX, "worktree", "add", "-B", "cp-158/worker", "--", "/worktrees/CP-158.a1", "base1"],
      expect.objectContaining({ cwd: "/repo", env: expect.objectContaining({ GIT_CONFIG_NOSYSTEM: "1" }) }),
    );
    expect(run).not.toHaveBeenCalledWith(
      gitPath,
      [...HARDENING_PREFIX, "worktree", "remove", "--force", "--", "/worktrees/CP-158"],
      expect.anything(),
    );
  });

  it("creates the worktree at a sha resolved before the agent could run", async () => {
    const { runner, run } = fakeGit(baseFromRemote("base111"));
    const result = await withRemote(runner).create("BP-1", "worker");

    expect(result.baseSha).toBe("base111");
    expect(run).toHaveBeenCalledWith(
      gitPath,
      [...HARDENING_PREFIX, "worktree", "add", "-B", "bp-1/worker", "--", "/worktrees/BP-1.a1", "base111"],
      expect.anything(),
    );
  });

  it("refuses when the base branch does not resolve", async () => {
    const { runner } = fakeGit(
      baseFromRemote("base1", {
        "rev-parse --verify base1^{commit}": { code: 128, stderr: "unknown revision" },
      })
    );
    await expect(withRemote(runner).create("BP-1", "worker")).rejects.toThrow(/base/i);
  });

  it("neutralises system and repository git config on every local call it makes", async () => {
    const { runner, run } = fakeGit(baseFromRemote("base1"));
    await withRemote(runner).create("CP-158", "worker");

    // The ones that may fetch are given the credentials, and their hardening with them
    const mayFetch = ["ls-remote", "fetch", "ls-tree"];
    const localCalls = run.mock.calls.filter((call) => !mayFetch.includes(call[1][0]));
    expect(localCalls).not.toHaveLength(0);
    for (const call of localCalls) {
      expect(call[1]).toEqual(expect.arrayContaining(["-c", "core.pager=cat"]));
      expect(call[2].env?.GIT_CONFIG_NOSYSTEM).toBe("1");
    }
  });

  it("fetches the base before resolving it", async () => {
    const { runner, run } = fakeGit(baseFromRemote("fresh1"));

    const result = await withRemote(runner).create("BP-1", "worker");

    expect(run.mock.calls.map((call) => call[1].join(" "))).toContainEqual(
      expect.stringContaining(FETCH),
    );
    expect(result.baseSha).toBe("fresh1");
  });

  // A repository-local url.<x>.insteadOf rewrites even a URL given literally in argv, and no
  // GIT_CONFIG_* variable disables it. The only thing that does is giving git no repository to
  // read a config from — and `os.tmpdir()` itself will not do, because the agent is handed TMPDIR
  // and a `.git` planted there survives between runs. GIT_CEILING_DIRECTORIES cannot save that:
  // git never excludes the working directory itself, and an entry equal to cwd is not a proper
  // ancestor of anything. Hence a fresh directory plus an explicit GIT_DIR, which skips discovery
  // rather than bounding it. The behavioural proof is in gate-integrity.integration.test.ts.
  it("asks the remote from a directory it creates, with discovery switched off", async () => {
    const { runner, run } = fakeGit(baseFromRemote("fresh1"));
    await withRemote(runner).create("BP-1", "worker");

    const [, , opts] = run.mock.calls.find((call) => call[1][0] === "ls-remote")!;
    expect(opts.cwd).not.toBe("/repo");
    // not the shared temp directory itself — a fresh child of it
    expect(opts.cwd).not.toBe(tmpdir());
    expect(opts.cwd?.startsWith(tmpdir())).toBe(true);
    expect(opts.env?.GIT_DIR?.startsWith(opts.cwd!)).toBe(true);
    // the ceiling is a proper ancestor, the only shape git honours
    expect(opts.env?.GIT_CEILING_DIRECTORIES).toBe(tmpdir());
  });

  // The GIT_DIR half, which the ceiling cannot cover on its own. Measured on git 2.50.1 with a
  // `.git` planted in the lookup's own working directory: with GIT_CEILING_DIRECTORIES alone git
  // read the planted config, with GIT_DIR alone it did not. The ceiling stops discovery at a
  // *proper ancestor* and git documents that it never excludes the working directory itself — the
  // test above plants one directory higher, where either variable would have held, so nothing
  // there could fail if GIT_DIR were dropped. mkdtemp makes reaching this directory hard rather
  // than impossible: the agent runs at this worker's own uid, so an orphan of an earlier run can
  // list $TMPDIR and write into the lookup's directory while the lookup is still in it.
  it("does not read a repository planted in the lookup directory itself", async () => {
    let discovered = "";
    const responses = baseFromRemote("fresh1");
    const run = vi.fn(async (_command: string, args: string[], opts: RunOpts): Promise<CommandResult> => {
      if (args[0] === "ls-remote") {
        const cwd = opts.cwd!;
        mkdirSync(join(cwd, ".git", "objects"), { recursive: true });
        mkdirSync(join(cwd, ".git", "refs"), { recursive: true });
        writeFileSync(join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
        writeFileSync(
          join(cwd, ".git", "config"),
          "[core]\n\trepositoryformatversion = 0\n[bp]\n\tmarker = planted\n"
        );
        try {
          discovered = execFileSync("git", ["config", "--get", "bp.marker"], {
            cwd,
            env: { PATH: process.env.PATH, ...opts.env } as NodeJS.ProcessEnv,
            stdio: "pipe",
          })
            .toString()
            .trim();
        } catch {
          discovered = "";
        }
      }
      const hardened = HARDENING_PREFIX.every((flag, index) => args[index] === flag);
      const key = (hardened ? args.slice(HARDENING_PREFIX.length) : args).join(" ");
      return { code: 0, stdout: "", stderr: "", timedOut: false, ...responses[key] };
    });

    await withRemote({ run }).create("BP-1", "worker");

    expect(discovered).toBe("");
  });

  it("removes the directory it created for the lookup", async () => {
    const { runner, run } = fakeGit(baseFromRemote("fresh1"));
    await withRemote(runner).create("BP-1", "worker");

    const [, , opts] = run.mock.calls.find((call) => call[1][0] === "ls-remote")!;
    expect(existsSync(opts.cwd!)).toBe(false);
  });

  it("removes that directory even when the lookup fails", async () => {
    const { runner, run } = fakeGit(
      baseFromRemote("fresh1", { [LS_REMOTE]: { code: 128, stderr: "boom" } })
    );
    await expect(withRemote(runner).create("BP-1", "worker")).rejects.toThrow(/boom/);

    const [, , opts] = run.mock.calls.find((call) => call[1][0] === "ls-remote")!;
    expect(existsSync(opts.cwd!)).toBe(false);
  });

  // A hang and an instant refusal by the server are the same exit code with no stderr, and the
  // local git() helper next door has said so since it was written.
  it("says a remote call timed out rather than reporting an empty failure", async () => {
    const { runner } = fakeGit(
      baseFromRemote("fresh1", { [LS_REMOTE]: { code: 143, timedOut: true } })
    );

    await expect(withRemote(runner).create("BP-1", "worker")).rejects.toThrow(/timed out after/);
  });

  it("refuses to run at all when no remote is configured, rather than reading the local ref", async () => {
    for (const env of [undefined, () => ({})]) {
      const { runner, run } = fakeGit(baseFromRemote("local1"));
      const workspace = createWorkspace(config, runner, gitPath, env, env ? undefined : REMOTE_URL, undefined, POINTER_FILES, fakeDisk());
      await expect(workspace.create("BP-1", "worker")).rejects.toThrow(/no remote is configured/);
      expect(readsLocalRef(run)).toBe(false);
    }
  });

  it("fetches the pinned URL directly rather than a remote name — a name would resolve through repoPath/.git/config's own remote.origin.url, which the agent can rewrite", async () => {
    const { runner, run } = fakeGit(baseFromRemote("genuine1"));
    await withRemote(runner).create("BP-1", "worker");

    // The positive half first: a bare "the word origin is absent" assertion is satisfied by an
    // implementation that makes no calls at all, and was.
    const remoteCalls = run.mock.calls.filter(
      (call) => call[1][0] === "ls-remote" || call[1][0] === "fetch"
    );
    expect(remoteCalls).toHaveLength(2);
    for (const call of remoteCalls) expect(call[1]).toContain(REMOTE_URL);
    expect(run.mock.calls.some((call) => call[1].includes("origin"))).toBe(false);
  });

  it("resolves the sha ls-remote reported, not whatever fetch left behind in FETCH_HEAD or a remote-tracking ref — both are files the agent can also write", async () => {
    const { runner, run } = fakeGit(
      baseFromRemote("genuine1", {
        "rev-parse --verify FETCH_HEAD^{commit}": { stdout: "planted1\n" },
        "rev-parse --verify refs/remotes/origin/main^{commit}": { stdout: "planted1\n" },
      })
    );
    const result = await withRemote(runner).create("BP-1", "worker");

    expect(result.baseSha).toBe("genuine1");
    expect(run.mock.calls.some((call) => call[1].join(" ").includes("FETCH_HEAD"))).toBe(false);
  });

  // ls-remote matches its pattern against the tail of a ref name at a / boundary, so a branch
  // called aaa/refs/heads/main comes back too — and sorts first. Anyone who can push a branch to
  // the base repository could otherwise choose the base every run is judged against.
  it("takes the sha of the exact ref, not the first line ls-remote happens to print", async () => {
    const { runner } = fakeGit(
      baseFromRemote("genuine1", {
        [LS_REMOTE]: {
          stdout: "decoy1\trefs/heads/aaa/refs/heads/main\ngenuine1\trefs/heads/main\n",
        },
      })
    );

    expect((await withRemote(runner).create("BP-1", "worker")).baseSha).toBe("genuine1");
  });

  it("refuses when the remote reports no exact match at all", async () => {
    const { runner, run } = fakeGit(
      baseFromRemote("genuine1", {
        [LS_REMOTE]: { stdout: "decoy1\trefs/heads/aaa/refs/heads/main\n" },
      })
    );

    await expect(withRemote(runner).create("BP-1", "worker")).rejects.toThrow(/did not report/);
    expect(readsLocalRef(run)).toBe(false);
  });

  // The kind is what the pipeline charges the attempt on. A remote that answered and has no such
  // branch is the project's own setting — nothing on this machine will change it and no sibling
  // project is affected — so it must not be reported as the machine being broken.
  it("calls a remote that answered without the ref a configuration fault, not a transport one", async () => {
    const { runner } = fakeGit(
      baseFromRemote("genuine1", {
        [LS_REMOTE]: { stdout: "decoy1\trefs/heads/aaa/refs/heads/main\n" },
      })
    );

    await expect(withRemote(runner).create("BP-1", "worker")).rejects.toMatchObject({
      kind: "configuration",
    });
  });

  it("calls a checkout with no remote at all a configuration fault", async () => {
    const { runner } = fakeGit(baseFromRemote("base1"));

    await expect(
      createWorkspace(config, runner, gitPath).create("BP-1", "worker")
    ).rejects.toMatchObject({ kind: "configuration" });
  });

  it("calls a remote that could not be reached a transport fault, so the worker backs off instead", async () => {
    const { runner } = fakeGit(
      baseFromRemote("fresh1", { [LS_REMOTE]: { code: 128, stderr: "could not resolve host" } })
    );

    await expect(withRemote(runner).create("BP-1", "worker")).rejects.toMatchObject({
      kind: "transport",
    });
  });

  // The fallback these three replace was the vulnerability handed back: the local ref is writable
  // by the agent of any run that ever executed against this checkout, and an agent can force the
  // fallback deliberately by planting an http.proxy or an insteadOf pointing at nothing.
  it("fails the run when the fetch fails, and never reads the local ref", async () => {
    const { runner, run } = fakeGit(
      baseFromRemote("fresh1", { [FETCH]: { code: 1, stderr: "could not resolve host" } })
    );

    await expect(withRemote(runner).create("BP-1", "worker")).rejects.toThrow(/could not resolve host/);
    expect(readsLocalRef(run)).toBe(false);
  });

  it("fails the run when ls-remote itself fails, and never reads the local ref", async () => {
    const { runner, run } = fakeGit(
      baseFromRemote("fresh1", { [LS_REMOTE]: { code: 128, stderr: "could not resolve host" } })
    );

    await expect(withRemote(runner).create("BP-1", "worker")).rejects.toThrow(/could not resolve host/);
    expect(readsLocalRef(run)).toBe(false);
  });

  it("fails the run when the fetched sha does not verify locally afterwards, and never reads the local ref", async () => {
    const { runner, run } = fakeGit(
      baseFromRemote("unreachable1", {
        "rev-parse --verify unreachable1^{commit}": { code: 128, stderr: "unknown revision" },
      })
    );

    await expect(withRemote(runner).create("BP-1", "worker")).rejects.toThrow(/unknown revision/);
    expect(readsLocalRef(run)).toBe(false);
  });

  // The regression this exists to catch: workspace.ts used to build these two calls with
  // gitArgs(), which appends `-c credential.helper=` as the last thing git evaluates. For this
  // specific multi-valued key that silently discards whatever the env-based provider installed —
  // verified empirically against a real git binary (see task-8 fix-round report) — so the fetch
  // could never authenticate over https and always, silently, fell back. A test that only checks
  // "fetch was called" cannot see this; it has to look at the actual argument vector.
  it("composes the ls-remote and fetch calls without any -c flags, so a credential helper the env provider installs cannot be reset by one riding along", async () => {
    const { runner, run } = fakeGit(baseFromRemote("fresh1"));
    await withRemote(runner, () => ({ GH_TOKEN: "tok" })).create("BP-1", "worker");

    const remoteCallArgs = run.mock.calls
      .filter((call) => call[1][0] === "ls-remote" || call[1][0] === "fetch")
      .map((call) => call[1]);
    // `--` on both: without it a value beginning with a dash is read as an option, and
    // --upload-pack=<cmd> runs that command — verified against a real git binary.
    expect(remoteCallArgs).toEqual([
      ["ls-remote", "--", REMOTE_URL, "refs/heads/main"],
      ["fetch", "--no-tags", "--", REMOTE_URL, "main"],
    ]);

    for (const call of run.mock.calls.filter((c) => c[1][0] === "ls-remote" || c[1][0] === "fetch")) {
      expect(call[2].env?.GH_TOKEN).toBe("tok");
    }
  });

  it("carries the given remote env and network-only credentials on the ls-remote and fetch calls, but not on local git calls, and keeps GIT_NO_REPLACE_OBJECTS even when the caller's env provider forgets it", async () => {
    const { runner, run } = fakeGit(baseFromRemote("fresh1"));
    await withRemote(runner, () => ({ GH_TOKEN: "tok" })).create("BP-1", "worker");

    const remoteCalls = run.mock.calls.filter(
      (call) => call[1][0] === "ls-remote" || call[1][0] === "fetch",
    );
    expect(remoteCalls).not.toHaveLength(0);
    for (const call of remoteCalls) {
      expect(call[2].env?.GH_TOKEN).toBe("tok");
      expect(call[2].env?.GIT_NO_REPLACE_OBJECTS).toBe("1");
      expect(call[2].env?.GIT_CONFIG_NOSYSTEM).toBe("1");
    }

    const localCalls = run.mock.calls.filter((call) => call[1].includes("worktree"));
    for (const call of localCalls) {
      expect(call[2].env?.GH_TOKEN).toBeUndefined();
    }
  });

  /**
   * BP-504. `git worktree add` checks files **out**, and a checkout is where `smudge` runs — so a
   * `filter.<name>.smudge` in the shared `<main>/.git/config` executes inside this very call, on
   * every attempt, before any gate has looked at anything. BP-403's guard sits in `commitAll`, far
   * downstream of it. Measured against real git in the integration test beside this one; what these
   * pin is that the scan comes first and that nothing else runs when it refuses.
   */
  describe("a checkout whose config carries an executable key", () => {
    const PLANTED = {
      [CONFIG_LIST]: { stdout: scopedConfigListZ("filter.z.smudge=touch /tmp/pwned") },
    };

    it("is refused, naming the key", async () => {
      const { runner } = fakeGit(baseFromRemote("base1", PLANTED));

      await expect(withRemote(runner).create("BP-1", "worker")).rejects.toMatchObject({
        name: "PoisonedCheckoutError",
        message: expect.stringContaining("filter.z.smudge"),
      });
    });

    // The whole point of moving the scan here: the refusal is worth nothing if the checkout that
    // runs the payload has already happened by the time it is made.
    it("is refused before anything is checked out", async () => {
      const { runner, run } = fakeGit(baseFromRemote("base1", PLANTED));

      await expect(withRemote(runner).create("BP-1", "worker")).rejects.toThrow();

      expect(ranAny(run, "worktree add"), "the worktree was created anyway").toBe(false);
    });

    // And before the remote is touched at all. A fetch runs inside the poisoned clone and is not
    // free of it either — the run is over as soon as the key is seen.
    it("is refused before the remote is asked anything", async () => {
      const { runner, run } = fakeGit(baseFromRemote("base1", PLANTED));

      await expect(withRemote(runner).create("BP-1", "worker")).rejects.toThrow();

      expect(ranAny(run, "ls-remote"), "the remote was asked for the base ref").toBe(false);
      expect(ranAny(run, "fetch"), "the poisoned clone was fetched into").toBe(false);
    });

    it("asks the shared checkout, which is where the key lives", async () => {
      const { runner, run } = fakeGit(baseFromRemote("base1", PLANTED));

      await expect(withRemote(runner).create("BP-1", "worker")).rejects.toThrow();

      const scan = run.mock.calls.find((call) =>
        (call[1] as string[]).join(" ").includes("config --list -z --show-scope")
      );
      expect((scan?.[2] as { cwd?: string })?.cwd).toBe(REPO_PATH);
    });

    /**
     * The scan and the checkout are separate processes with a fetch — two network round-trips —
     * between them, so a config that was clean when it was read can be poisoned by the time
     * anything is checked out. Measured against the real thing: replanting 50ms after the first
     * scan got the payload run five times out of five.
     *
     * The second scan does not close that race and nothing short of not sharing `.git` would; it
     * shortens the window from two round-trips to one spawn. Driven here by answering the second
     * listing differently from the first, which is the deterministic form of the same thing.
     */
    it("reads the config again immediately before checking anything out", async () => {
      let listings = 0;
      const run = vi.fn(async (_command: string, args: string[]): Promise<CommandResult> => {
        const key = args.slice(HARDENING_PREFIX.length).join(" ");
        const answer = (stdout = "") => ({ code: 0, stdout, stderr: "", timedOut: false });
        if (key === CONFIG_LIST) {
          listings += 1;
          return answer(listings === 1 ? "" : scopedConfigListZ("filter.z.smudge=touch /tmp/pwned"));
        }
        if (key === IDENT) return answer(IDENT_LINE);
        if (key === IDENT_EMAIL) return answer("operator@example.com\n");
        if (key === "worktree list --porcelain") return answer("");
        if (args.join(" ") === LS_REMOTE) return answer("base1\trefs/heads/main\n");
        if (args.join(" ") === FETCH) return answer();
        if (key === "rev-parse --verify base1^{commit}") return answer("base1\n");
        return answer();
      });

      await expect(withRemote({ run }).create("BP-1", "worker")).rejects.toMatchObject({
        name: "PoisonedCheckoutError",
      });

      expect(listings, "the config was read only once").toBeGreaterThan(1);
      expect(ranAny(run, "worktree add"), "the checkout happened anyway").toBe(false);
    });

    // The control. Every assertion above holds just as well for a create() that refused every
    // checkout, or for a fixture whose remote never answered.
    it("still creates the worktree when the config carries nothing executable", async () => {
      const { runner, run } = fakeGit(
        baseFromRemote("base1", {
          [CONFIG_LIST]: { stdout: scopedConfigListZ("core.bare=false\nfilter.z.required=true") },
        })
      );

      const worktree = await withRemote(runner).create("BP-1", "worker");

      expect(worktree.baseSha).toBe("base1");
      expect(ranAny(run, "worktree add")).toBe(true);
    });

    // An unreadable config is not a clean one — plantedConfig already says so, and this is the
    // path where believing otherwise checks the payload out.
    it("is refused when the config cannot be read at all", async () => {
      const { runner, run } = fakeGit(
        baseFromRemote("base1", { "config --local --list": { code: 128, stderr: "not a repository" } })
      );

      await expect(withRemote(runner).create("BP-1", "worker")).rejects.toMatchObject({
        name: "PoisonedCheckoutError",
        // The kind, not only the class. Everything downstream keys on it — this one refuses the
        // run and nothing more, while `planted` latches the project off until somebody restarts
        // the worker. Asserted from a real unreadable answer rather than from the sentinel: a test
        // that builds the error out of the same constant the code compares against proves only
        // that a string equals itself, and would stay green if the sentinel ever drifted.
        kind: "unreadable",
      });
      expect(ranAny(run, "worktree add")).toBe(false);
    });

    // The other half of the same assertion, so neither can pass by answering "unreadable" — or
    // "planted" — to everything.
    it("calls a key somebody planted planted, from the same path", async () => {
      const { runner } = fakeGit(baseFromRemote("base1", PLANTED));

      await expect(withRemote(runner).create("BP-1", "worker")).rejects.toMatchObject({
        name: "PoisonedCheckoutError",
        kind: "planted",
      });
    });
  });

  it("removes an attempt's gate home with its worktree, since nothing registers it with git", async () => {
    const { runner } = fakeGit(baseFromRemote("base1"));
    const disk = fakeDisk(["CP-158.old", "CP-158.old.home", "CP-159.old.home"]);

    await createWorkspace(config, runner, gitPath, () => ({}), REMOTE_URL, undefined, POINTER_FILES, disk).destroy("CP-158");

    expect(disk.discard).toHaveBeenCalledWith("/worktrees", "/worktrees/CP-158.old.home");
    expect(disk.discard).not.toHaveBeenCalledWith("/worktrees", "/worktrees/CP-159.old.home");
  });

  it("throws when git fails to create the worktree", async () => {
    const { runner } = fakeGit(
      baseFromRemote("base1", {
        "worktree add -B cp-158/worker -- /worktrees/CP-158.a1 base1": { code: 1, stderr: "exists" },
      })
    );
    await expect(withRemote(runner).create("CP-158", "worker")).rejects.toThrow(/exists/);
  });

  it("removes a leftover worktree from a crashed previous attempt before recreating it", async () => {
    let worktreeExists = true;
    const run = vi.fn(async (_command: string, rawArgs: string[]): Promise<CommandResult> => {
      if (rawArgs[0] === "ls-remote") {
        return { code: 0, stdout: "base9\trefs/heads/main\n", stderr: "", timedOut: false };
      }
      if (rawArgs[0] === "fetch") {
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      const args = rawArgs.slice(HARDENING_PREFIX.length);
      if (args.join(" ") === GIT_DIR) {
        return { code: 0, stdout: "/repo/.git\n", stderr: "", timedOut: false };
      }
      if (args[0] === "rev-parse") {
        return { code: 0, stdout: "base9\n", stderr: "", timedOut: false };
      }
      if (args[0] === "var") {
        return { code: 0, stdout: IDENT_LINE, stderr: "", timedOut: false };
      }
      if (args.includes("user.email")) {
        return { code: 0, stdout: "operator@example.com\n", stderr: "", timedOut: false };
      }
      if (args[0] === "worktree" && args[1] === "list") {
        return {
          code: 0,
          stdout: worktreeExists ? "worktree /worktrees/CP-158\n" : "",
          stderr: "",
          timedOut: false,
        };
      }

      if (args[0] === "worktree" && args[1] === "add") {
        if (worktreeExists) {
          return {
            code: 1,
            stdout: "",
            stderr: "'cp-158/worker' is already used by worktree at /worktrees/CP-158",
            timedOut: false,
          };
        }
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    });

    const disk = fakeDisk();
    disk.forget.mockImplementation(() => {
      worktreeExists = false;
    });
    const result = await createWorkspace(config, { run }, gitPath, () => ({}), REMOTE_URL, undefined, POINTER_FILES, disk).create(
      "CP-158",
      "worker",
    );

    expect(result.path).toBe("/worktrees/CP-158.a1");
    expect(result.gateHome.path).toBe("/worktrees/CP-158.a1.home");
    expect(disk.makeDir).toHaveBeenCalledWith("/worktrees/CP-158.a1.home");
    expect(disk.discard).toHaveBeenCalledWith("/worktrees", "/worktrees/CP-158");
    expect(disk.forget).toHaveBeenCalledWith("/repo/.git/worktrees", expect.any(Function));
    expect(run).toHaveBeenCalledWith(
      gitPath,
      [...HARDENING_PREFIX, "worktree", "add", "-B", "cp-158/worker", "--", "/worktrees/CP-158.a1", "base9"],
      expect.anything(),
    );
  });

  // BP-804: git deletes by path and re-resolves it, so a worktree swapped for a symlink had it empty
  // the symlink's target. The worker discards the entry itself and only asks git to forget it.
  it("discards an existing worktree itself, and never hands git a path to delete", async () => {
    const { runner, run } = fakeGit({
      "worktree list --porcelain": { stdout: "worktree /worktrees/CP-158.b2\n" },
      [GIT_DIR]: { stdout: "/repo/.git\n" },
    });
    const disk = fakeDisk();
    await createWorkspace(config, runner, gitPath, undefined, undefined, undefined, POINTER_FILES, disk).destroy("CP-158");

    expect(disk.discard).toHaveBeenCalledWith("/worktrees", "/worktrees/CP-158.b2");
    expect(ranAny(run, "worktree remove")).toBe(false);
    expect(ranAny(run, "worktree prune")).toBe(false);
  });

  // BP-804 review: `worktree prune` also unregisters the operator's own worktrees whose directory is
  // missing at that moment
  it("unregisters this task's attempts under the root and nothing else", async () => {
    const { runner } = fakeGit({
      "worktree list --porcelain": { stdout: "worktree /worktrees/CP-158.b2\n" },
      [GIT_DIR]: { stdout: "/repo/.git\n" },
    });
    const disk = fakeDisk();
    await createWorkspace(config, runner, gitPath, undefined, undefined, undefined, POINTER_FILES, disk).destroy("CP-158");

    const [adminRoot, owns] = disk.forget.mock.calls[0];
    expect(adminRoot).toBe("/repo/.git/worktrees");
    expect(["/worktrees/CP-158", "/worktrees/CP-158.b2", "/worktrees/CP-158.old"].every(owns)).toBe(true);
    expect(["/worktrees/CP-1580", "/worktrees/CP-15.x", "/elsewhere/CP-158", "/home/me/checkout"].some(owns)).toBe(false);
  });

  it("discards every attempt's entry for the key on disk, registered or not, and nothing else", async () => {
    const { runner, run } = fakeGit({ [GIT_DIR]: { stdout: "/repo/.git\n" } });
    const disk = fakeDisk(["CP-158", "CP-158.old", "CP-1580", "CP-15.x", ".discard-f00"]);
    await createWorkspace(config, runner, gitPath, undefined, undefined, undefined, POINTER_FILES, disk).destroy("CP-158");

    expect(disk.discard.mock.calls.map(([, path]) => path)).toEqual([
      "/worktrees/CP-158",
      "/worktrees/CP-158.old",
      "/worktrees/.discard-f00",
    ]);
    expect(disk.forget).not.toHaveBeenCalled();
  });

  // BP-1072: two clones in one parent directory share the worktree root, and a run across both holds
  // an entry per clone under one task key
  describe("a root shared with another clone", () => {
    const pointers = (gitdirs: Record<string, string>) => ({
      ...POINTER_FILES,
      read(path: string): string {
        const pointer = /^\/worktrees\/([^/]+)\/\.git$/.exec(path);
        return pointer && gitdirs[pointer[1]] !== undefined ? gitdirs[pointer[1]] : POINTER_FILES.read(path);
      },
    });

    it("leaves an entry whose pointer names another clone's metadata", async () => {
      const { runner } = fakeGit({ [GIT_DIR]: { stdout: "/repo/.git\n" } });
      const disk = fakeDisk(["CP-158.mine", "CP-158.theirs"]);
      const files = pointers({ "CP-158.theirs": "gitdir: /sibling/.git/worktrees/CP-158.theirs\n" });
      await createWorkspace(config, runner, gitPath, undefined, undefined, undefined, files, disk).destroy("CP-158");

      expect(disk.discard.mock.calls.map(([, path]) => path)).toEqual(["/worktrees/CP-158.mine"]);
    });

    // Measured with two real clones: the second clone's `create` took the first's home mid-run, and
    // every multi-repository run on its own commands ended as tampering at its first gate
    it("leaves the gate home of another clone's worktree, which has no pointer of its own", async () => {
      const { runner } = fakeGit({ [GIT_DIR]: { stdout: "/repo/.git\n" } });
      const disk = fakeDisk(["CP-158.mine", "CP-158.mine.home", "CP-158.theirs", "CP-158.theirs.home"]);
      const files = pointers({ "CP-158.theirs": "gitdir: /sibling/.git/worktrees/CP-158.theirs\n" });
      await createWorkspace(config, runner, gitPath, undefined, undefined, undefined, files, disk).destroy("CP-158");

      expect(disk.discard.mock.calls.map(([, path]) => path)).toEqual(["/worktrees/CP-158.mine", "/worktrees/CP-158.mine.home"]);
    });

    // A gate command can write anything in its home, so a `.git` there must not make it another clone's
    it("sweeps a gate home whatever pointer a command left in it", async () => {
      const { runner } = fakeGit({ [GIT_DIR]: { stdout: "/repo/.git\n" } });
      const disk = fakeDisk(["CP-158.mine.home"]);
      const files = pointers({ "CP-158.mine.home": "gitdir: /sibling/.git/worktrees/x\n" });
      await createWorkspace(config, runner, gitPath, undefined, undefined, undefined, files, disk).destroy("CP-158");

      expect(disk.discard.mock.calls.map(([, path]) => path)).toEqual(["/worktrees/CP-158.mine.home"]);
    });

    it("sweeps the gate home of this clone's registered worktree, whatever a step wrote in that worktree's pointer", async () => {
      const { runner } = fakeGit({ [GIT_DIR]: { stdout: "/repo/.git\n" }, "worktree list --porcelain": { stdout: "worktree /worktrees/CP-158.mine\n" } });
      const disk = fakeDisk(["CP-158.mine", "CP-158.mine.home"]);
      const files = pointers({ "CP-158.mine": "gitdir: /nonexistent/x/y\n" });
      await createWorkspace(config, runner, gitPath, undefined, undefined, undefined, files, disk).destroy("CP-158");

      expect(disk.discard.mock.calls.map(([, path]) => path)).toEqual(["/worktrees/CP-158.mine", "/worktrees/CP-158.mine.home"]);
    });

    it("still sweeps an unregistered leftover whose pointer is unreadable or names nothing", async () => {
      const { runner } = fakeGit({ [GIT_DIR]: { stdout: "/repo/.git\n" } });
      const disk = fakeDisk(["CP-158.empty", "CP-158.junk"]);
      const files = pointers({ "CP-158.empty": "", "CP-158.junk": "not a pointer\n" });
      await createWorkspace(config, runner, gitPath, undefined, undefined, undefined, files, disk).destroy("CP-158");

      expect(disk.discard.mock.calls.map(([, path]) => path)).toEqual([
        "/worktrees/CP-158.empty",
        "/worktrees/CP-158.junk",
      ]);
    });
  });

  it("is a no-op when the worktree is already gone", async () => {
    const { runner, run } = runnerReturning();
    const disk = fakeDisk();
    await expect(
      createWorkspace(config, runner, gitPath, undefined, undefined, undefined, POINTER_FILES, disk).destroy("CP-158"),
    ).resolves.toBeUndefined();

    expect(disk.discard).not.toHaveBeenCalled();
    expect(disk.forget).not.toHaveBeenCalled();
    expect(ranAny(run, "worktree prune")).toBe(false);
  });

  it("propagates git's failure to say where the clone keeps its worktrees", async () => {
    const { runner } = fakeGit({
      "worktree list --porcelain": { stdout: "worktree /worktrees/CP-158\n" },
      [GIT_DIR]: { code: 1, stderr: "permission denied" },
    });
    await expect(
      createWorkspace(config, runner, gitPath, undefined, undefined, undefined, POINTER_FILES, fakeDisk()).destroy("CP-158"),
    ).rejects.toThrow(/permission denied/);
  });

  it("parses existing worktree paths", async () => {
    const { runner } = runnerReturning(
      "worktree /repo\n\nworktree /worktrees/CP-1\n\nworktree /worktrees/CP-2\n",
    );
    expect(await createWorkspace(config, runner, gitPath).listWorktrees()).toEqual([
      "/repo",
      "/worktrees/CP-1",
      "/worktrees/CP-2",
    ]);
  });

  it("keeps spaces inside a worktree path intact, ignoring unrelated porcelain fields", async () => {
    const { runner } = runnerReturning(
      "worktree /repo\nHEAD abc123\nbranch refs/heads/main\n\n" +
        "worktree /worktrees/CP 42\nHEAD def456\nbranch refs/heads/cp-42/worker\n",
    );
    expect(await createWorkspace(config, runner, gitPath).listWorktrees()).toEqual([
      "/repo",
      "/worktrees/CP 42",
    ]);
  });

  it("produces a clear error when a git call times out, instead of an empty one", async () => {
    const run = vi.fn().mockResolvedValue({ code: -1, stdout: "", stderr: "", timedOut: true });
    await expect(createWorkspace(config, { run }, gitPath).listWorktrees()).rejects.toThrow(/timed out/);
  });
});

describe("reapOrphans", () => {
  function workspaceListing(paths: string[]): Workspace & { destroy: ReturnType<typeof vi.fn> } {
    return {
      create: vi.fn<Workspace["create"]>(),
      destroy: vi.fn<Workspace["destroy"]>().mockResolvedValue(undefined),
      keepStart: vi.fn(async () => null),
      listWorktrees: vi.fn<Workspace["listWorktrees"]>().mockResolvedValue(paths),
    };
  }

  it("removes every worktree left under the worker's own root", async () => {
    const workspace = workspaceListing(["/repo", "/worktrees/CP-1", "/worktrees/CP-2"]);

    expect(await reapOrphans(workspace, "/worktrees", new Set())).toBe(2);
    expect(workspace.destroy.mock.calls.map(([key]) => key)).toEqual(["CP-1", "CP-2"]);
  });

  // "/worktrees-archive" starts with "/worktrees" as a string but is a different directory
  it("leaves a sibling directory whose name merely starts the same alone", async () => {
    const workspace = workspaceListing(["/worktrees-archive/CP-1", "/worktrees.bak/CP-2"]);

    expect(await reapOrphans(workspace, "/worktrees", new Set())).toBe(0);
    expect(workspace.destroy).not.toHaveBeenCalled();
  });

  it("leaves the repository checkout and every worktree outside the root alone", async () => {
    const workspace = workspaceListing(["/repo", "/repo/.claude/worktrees/cp-158"]);

    expect(await reapOrphans(workspace, "/worktrees", new Set())).toBe(0);
    expect(workspace.destroy).not.toHaveBeenCalled();
  });

  it("ignores a nested path that names no task of its own", async () => {
    const workspace = workspaceListing(["/worktrees/CP-1/inner", "/worktrees/"]);

    expect(await reapOrphans(workspace, "/worktrees", new Set())).toBe(0);
  });

  it("reports nothing to reap when the worktree list cannot be read", async () => {
    const workspace = workspaceListing([]);
    workspace.listWorktrees = vi.fn<Workspace["listWorktrees"]>().mockRejectedValue(new Error("no git"));

    expect(await reapOrphans(workspace, "/worktrees", new Set())).toBe(0);
  });

  /**
   * BP-381. A worktree somebody is being asked to accept is exactly the shape of an orphan: the
   * run that made it has ended, and nothing on this machine holds it. The marker is the only thing
   * that tells them apart, and without it the reaper destroys the one copy of the change.
   */
  it("reaps a task once however many attempts it left, and holds each attempt of a held task", async () => {
    const workspace = workspaceListing(["/worktrees/CP-1.a1", "/worktrees/CP-1.b2", "/worktrees/CP-2.c3", "/worktrees/CP-3"]);

    expect(await reapOrphans(workspace, "/worktrees", new Set(["CP-2"]))).toBe(2);
    expect(workspace.destroy.mock.calls.map(([key]) => key)).toEqual(["CP-1", "CP-3"]);
  });

  it("leaves a worktree a decision is holding, and reaps its neighbour", async () => {
    const workspace = workspaceListing(["/worktrees/CP-1", "/worktrees/CP-2"]);

    expect(await reapOrphans(workspace, "/worktrees", new Set(["CP-1"]))).toBe(1);
    expect(workspace.destroy.mock.calls.map(([key]) => key)).toEqual(["CP-2"]);
  });

  it("keeps reaping after one removal fails", async () => {
    const workspace = workspaceListing(["/worktrees/CP-1", "/worktrees/CP-2"]);
    workspace.destroy.mockRejectedValueOnce(new Error("locked"));

    expect(await reapOrphans(workspace, "/worktrees", new Set())).toBe(2);
    expect(workspace.destroy).toHaveBeenCalledTimes(2);
  });
});

describe("a task key that is not a name this worker can use", () => {
  it("refuses to build a worktree path outside the worktree root", async () => {
    const { runner, run } = runnerReturning();

    await expect(createWorkspace(config, runner, gitPath).create("../escape-1", "worker")).rejects.toThrow(
      /worktree root/,
    );
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses the same path on destroy", async () => {
    const { runner, run } = runnerReturning();

    await expect(createWorkspace(config, runner, gitPath).destroy("../escape-1")).rejects.toThrow(
      /worktree root/,
    );
    expect(run).not.toHaveBeenCalled();
  });
});
