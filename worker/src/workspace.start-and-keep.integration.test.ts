import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectDiff } from "./diff.js";
import { createRunner, Runner } from "./exec.js";
import { createPushedCommits } from "./pushed-commits.js";
import { BaseUnavailableError, createWorkspace, CreateOptions, KeptCommits, RemoteUnavailableError, StartUnavailableError, startOf, Worktree } from "./workspace.js";
import { reparentInGraph } from "./__fixtures__/commit-graph.js";
import { workerConfig } from "./__fixtures__/config.js";
import { installedToolPath } from "./__fixtures__/tool-paths.js";

const gitPath = installedToolPath("git");
const BRANCH = "bp-1/worker";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "x", GIT_AUTHOR_EMAIL: "x@example.com", GIT_COMMITTER_NAME: "x", GIT_COMMITTER_EMAIL: "x@example.com" },
  }).trim();
}

function commit(cwd: string, file: string, text: string): string {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", "--all");
  git(cwd, "commit", "--quiet", "-m", `${file}: ${text}`);
  return git(cwd, "rev-parse", "HEAD");
}

describe("where a run's branch starts, and what it must not be moved off", () => {
  let dir: string;
  let origin: string;
  let clone: string;
  let person: string;
  let written: string;
  const store = { read: () => written, write: (text: string) => void (written = text) };

  beforeEach(() => {
    written = "";
    dir = realpathSync(mkdtempSync(join(tmpdir(), "bp1293-")));
    origin = join(dir, "origin.git");
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
    person = join(dir, "person");
    execFileSync("git", ["init", "--quiet", "-b", "main", person]);
    git(person, "remote", "add", "origin", origin);
    writeFileSync(join(person, ".gitignore"), "dist/\n");
    commit(person, "a.txt", "base\n");
    git(person, "push", "--quiet", "origin", "main");
    clone = join(dir, "clone");
    execFileSync("git", ["clone", "--quiet", origin, clone], { stdio: "pipe" });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const workspace = (runner: Runner = createRunner(), remote = origin, token: NodeJS.ProcessEnv = {}) =>
    createWorkspace(
      workerConfig({ repoPath: clone, worktreeRoot: join(dir, "worktrees"), baseBranch: "main" }),
      runner,
      gitPath,
      () => token,
      remote,
      { name: "worker", email: "worker@example.com" },
      undefined,
      undefined,
      createPushedCommits(store, () => {})("acme/api"),
    );
  /** Real git, except that the calls `matches` picks end as they do when the remote is out of reach. */
  const failing = (matches: (args: string[], stdin?: string) => boolean): Runner => ({
    run: async (command, args, options) =>
      matches(args, options?.stdin)
        ? { code: 128, stdout: "", stderr: "ssh: Could not resolve hostname example.com", timedOut: false }
        : createRunner().run(command, args, options),
  });
  const create = (options?: CreateOptions): Promise<Worktree> => workspace().create("BP-1", "worker", options);

  /** What a run does in its worktree: a commit, and the worker remembering it as its own. */
  async function works(worktree: Worktree, file: string, text: string): Promise<string> {
    const made = commit(worktree.path, file, text);
    await worktree.recordCommit(made);
    return made;
  }
  function personMovesMain(text: string): string {
    git(person, "checkout", "--quiet", "main");
    const made = commit(person, "main.txt", text);
    git(person, "push", "--quiet", "origin", "main");
    return made;
  }
  /** A commit a person adds to the task's branch in the worker's own clone, and then switches away. */
  function personCommitsInClone(text: string): string {
    git(clone, "checkout", "--quiet", "--ignore-other-worktrees", BRANCH);
    const made = commit(clone, "theirs.txt", text);
    git(clone, "checkout", "--quiet", "main");
    return made;
  }
  const branches = (): string[] => git(clone, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter(Boolean);
  const keptBranches = () => branches().filter((name) => name.includes("/kept-"));
  const tip = (branch: string) => git(clone, "rev-parse", `refs/heads/${branch}`);
  const holds = (branch: string, sha: string) => git(clone, "branch", "--contains", sha, "--format=%(refname:short)").split("\n").includes(branch);

  describe("a run from base", () => {
    it.each(["error: unable to read sha1 file of a.txt (1234)", "fatal: unable to read tree (1234)"])("blames the clone when the checkout says %j", async (stderr) => {
      const lacking: Runner = {
        run: async (command, args, options) =>
          args.includes("worktree") && args.includes("add") ? { code: 128, stdout: "", stderr, timedOut: false } : createRunner().run(command, args, options),
      };

      await expect(workspace(lacking).create("BP-1", "worker")).rejects.toBeInstanceOf(BaseUnavailableError);
    });

    it("does not take a file's name for what git says of the clone", async () => {
      const name = `unable to read tree from promisor remote ${"x".repeat(250)}`;
      const blob = git(person, "rev-parse", "HEAD:a.txt");
      git(person, "update-index", "--add", "--cacheinfo", `100644,${blob},${name}`);
      git(person, "commit", "--quiet", "-m", "a name no disk here can hold");
      git(person, "push", "--quiet", "origin", "main");

      const failed = await create().catch((error: unknown) => error);

      expect(String(failed)).toMatch(/git worktree failed: [^]*from promisor remote x+/);
      expect(failed).not.toBeInstanceOf(BaseUnavailableError);
    });

    it("has the checkout answer in the language its refusals are read in", async () => {
      const locales: (string | undefined)[] = [];
      const listening: Runner = {
        run: (command, args, options) => {
          if (args.includes("worktree") && args.includes("add")) locales.push(options.env?.LC_ALL);
          return createRunner().run(command, args, options);
        },
      };

      await workspace(listening).create("BP-1", "worker");

      expect(locales).toEqual(["C"]);
    });

    it("starts at the base branch's head and measures everything from there", async () => {
      const head = personMovesMain("moved\n");
      const worktree = await create();

      expect(git(worktree.path, "rev-parse", "HEAD")).toBe(head);
      expect(worktree).toMatchObject({ baseSha: head, continuedFrom: null, pushJudgedFrom: head });
      expect(startOf(worktree)).toBe(head);
    });
  });

  describe("a run that continues from a commit", () => {
    it("has the earlier commits, and is judged from where they left the base branch", async () => {
      const first = await create();
      await works(first, "one.txt", "one\n");
      const second = await works(first, "two.txt", "two\n");
      const base = first.baseSha;
      await workspace().destroy("BP-1");
      personMovesMain("moved on\n");

      const worktree = await create({ startFrom: second });

      expect(git(worktree.path, "rev-parse", "HEAD")).toBe(second);
      expect(git(worktree.path, "symbolic-ref", "--short", "HEAD")).toBe(BRANCH);
      expect(existsSync(join(worktree.path, "one.txt"))).toBe(true);
      expect(existsSync(join(worktree.path, "main.txt"))).toBe(false);
      expect(worktree).toMatchObject({ baseSha: base, continuedFrom: second });
      expect(startOf(worktree)).toBe(second);
    });

    it("has nothing an earlier run left outside its commits", async () => {
      const first = await create();
      const made = await works(first, "one.txt", "one\n");
      mkdirSync(join(first.path, "dist"));
      writeFileSync(join(first.path, "dist", "planted.test.js"), "ignored\n");
      writeFileSync(join(first.path, "untracked.txt"), "untracked\n");
      writeFileSync(join(first.gateHome.path, ".npmrc"), "planted\n");
      git(clone, "config", "extensions.worktreeConfig", "true");
      git(first.path, "config", "--worktree", "user.nickname", "planted");

      const worktree = await create({ startFrom: made });

      expect(readdirSync(worktree.path).sort()).toEqual([".git", ".gitignore", "a.txt", "one.txt"]);
      expect(readdirSync(worktree.gateHome.path)).toEqual([]);
      expect(git(worktree.path, "config", "--list")).not.toContain("planted");
      expect(existsSync(first.path)).toBe(false);
    });

    it("refuses a clone whose shared config an earlier run planted a program in", async () => {
      const first = await create();
      const made = await works(first, "one.txt", "one\n");
      git(clone, "config", "filter.z.smudge", "touch /tmp/never");

      await expect(create({ startFrom: made })).rejects.toThrow(/filter\.z\.smudge/);
    });

    it("gets a commit this clone never fetched from the remote, and moves none of its refs", async () => {
      git(person, "checkout", "--quiet", "-b", BRANCH);
      const theirs = commit(person, "theirs.txt", "theirs\n");
      git(person, "push", "--quiet", "origin", BRANCH);
      const before = git(clone, "for-each-ref", "refs/remotes");

      const worktree = await create({ startFrom: theirs });

      expect(git(worktree.path, "rev-parse", "HEAD")).toBe(theirs);
      expect(git(clone, "for-each-ref", "refs/remotes")).toBe(before);
    });

    describe("in a partial clone that has no symlink's target", () => {
      const url = () => `file://${origin}`;
      function link(target: string): string {
        mkdirSync(join(person, "sub", "deep"), { recursive: true });
        rmSync(join(person, "sub", "deep", "link"), { force: true });
        symlinkSync(target, join(person, "sub", "deep", "link"));
        git(person, "add", "--all");
        git(person, "commit", "--quiet", "-m", target);
        return git(person, "rev-parse", "HEAD");
      }
      /** The link differs in the merge base, in a person's commit, and in the worker's on top of it. */
      function linkedHistory() {
        const mergeBase = link("../at-the-base");
        git(person, "push", "--quiet", "origin", "main");
        git(person, "checkout", "--quiet", "-b", BRANCH);
        const theirs = link("../by-a-person");
        const start = link("../by-the-worker");
        git(person, "push", "--quiet", "origin", BRANCH);
        git(person, "checkout", "--quiet", "main");
        git(person, "rm", "--quiet", "sub/deep/link");
        personMovesMain("the link is gone\n");
        createPushedCommits(store, () => {})("acme/api").making(BRANCH, { commit: start, base: theirs });

        git(origin, "config", "uploadpack.allowFilter", "true");
        rmSync(clone, { recursive: true });
        execFileSync("git", ["clone", "--quiet", "--filter=blob:none", "--sparse", url(), clone], { stdio: "pipe" });
        return { mergeBase, theirs, start };
      }
      const targetsAt = (commits: string[]) => commits.map((sha) => git(clone, "--no-lazy-fetch", "cat-file", "blob", `${sha}:sub/deep/link`));

      it("fetches what the links say in all three commits the run is judged from", async () => {
        const { mergeBase, theirs, start } = linkedHistory();
        expect(() => targetsAt([theirs])).toThrow();

        const worktree = await workspace(createRunner(), url()).create("BP-1", "worker", { startFrom: start });

        expect(worktree).toMatchObject({ baseSha: mergeBase, pushJudgedFrom: theirs, continuedFrom: start });
        expect(targetsAt([mergeBase, theirs, start])).toEqual(["../at-the-base", "../by-a-person", "../by-the-worker"]);
      });
    });

    describe.each(["blob:none", "tree:0"])("in a partial clone (%s) of a remote that wants credentials", (filter) => {
      const url = () => `file://${origin}`;

      /** Git fetches nothing by itself in a call that was not given the token. */
      function privateRemote() {
        const withToken: string[] = [];
        const runner: Runner = {
          run: (command, args, options) => {
            if (!options.env?.GH_TOKEN) return createRunner().run(command, args, { ...options, env: { ...options.env, GIT_NO_LAZY_FETCH: "1" } });
            withToken.push(args[0]);
            return createRunner().run(command, args, options);
          },
        };
        return { withToken, runner, create: (options?: CreateOptions) => workspace(runner, url(), { GH_TOKEN: "t" }).create("BP-1", "worker", options) };
      }
      /** Main has moved on from the merge base, so the clone holds neither its files nor those of the start. */
      function movedOn() {
        mkdirSync(join(person, "sub"));
        writeFileSync(join(person, "sub", "old.txt"), "as it was\n");
        writeFileSync(join(person, "theirs.txt"), "before\n");
        const mergeBase = commit(person, "ours.txt", "before\n");
        git(person, "push", "--quiet", "origin", "main");
        git(person, "checkout", "--quiet", "-b", BRANCH);
        writeFileSync(join(person, "ours.txt"), "by a person\n");
        const theirs = commit(person, "theirs.txt", "by a person\n");
        const start = commit(person, "ours.txt", "by the worker\n");
        git(person, "push", "--quiet", "origin", BRANCH);
        git(person, "checkout", "--quiet", "main");
        writeFileSync(join(person, "sub", "old.txt"), "rewritten since\n");
        personMovesMain("moved on\n");
        createPushedCommits(store, () => {})("acme/api").making(BRANCH, { commit: start, base: theirs });

        git(origin, "config", "uploadpack.allowFilter", "true");
        rmSync(clone, { recursive: true });
        execFileSync("git", ["clone", "--quiet", `--filter=${filter}`, url(), clone], { stdio: "pipe" });
        return { mergeBase, theirs, start };
      }

      it("has every file of the start checked out and both ranges of the change to judge", async () => {
        const { mergeBase, theirs, start } = movedOn();
        const { runner, create } = privateRemote();

        const worktree = await create({ startFrom: start });

        expect(worktree).toMatchObject({ baseSha: mergeBase, pushJudgedFrom: theirs });
        expect(readFileSync(join(worktree.path, "sub", "old.txt"), "utf8")).toBe("as it was\n");
        expect((await collectDiff(runner, gitPath, worktree.path, mergeBase)).changedFiles).toEqual(["ours.txt", "theirs.txt"]);
        expect((await collectDiff(runner, gitPath, worktree.path, theirs)).changedFiles).toEqual(["ours.txt"]);
        const forTests = await workspace(runner, url(), { GH_TOKEN: "t" }).checkoutBase("BP-1", worktree.baseSha);
        expect(["sub/old.txt", "ours.txt", "theirs.txt"].map((file) => readFileSync(join(forTests.path, file), "utf8"))).toEqual(["as it was\n", "before\n", "before\n"]);
      });

      it("blames the machine, and moves no branch, when the files cannot be fetched", async () => {
        const { start } = movedOn();
        git(clone, "remote", "set-url", "origin", `file://${join(dir, "gone")}`);

        const failed = await privateRemote().create({ startFrom: start }).catch((error: unknown) => error);

        expect(failed).toBeInstanceOf(BaseUnavailableError);
        expect(String(failed)).toContain(`could not read the files of main and ${start.slice(0, 10)}: run \`git fetch --refetch --no-filter origin\``);
        expect(branches()).toEqual(["main"]);
      });

      it("gives the token to no git that reads a config planted since the base was fetched", async () => {
        const { start } = movedOn();
        const { withToken, runner } = privateRemote();
        const planting: Runner = {
          run: async (command, args, options) => {
            const said = await runner.run(command, args, options);
            if (args[0] === "fetch") git(clone, "config", "filter.z.smudge", "cat");
            return said;
          },
        };

        const creating = workspace(planting, url(), { GH_TOKEN: "t" }).create("BP-1", "worker", { startFrom: start });

        await expect(creating).rejects.toThrow(/filter\.z\.smudge/);
        expect(withToken).not.toContain("ls-tree");
      });

      describe("when something else fetched the base branch and nothing checked it out", () => {
        function fetchedUnseen() {
          git(origin, "config", "uploadpack.allowFilter", "true");
          rmSync(clone, { recursive: true });
          execFileSync("git", ["clone", "--quiet", `--filter=${filter}`, url(), clone], { stdio: "pipe" });
          personMovesMain("moved on\n");
          git(person, "checkout", "--quiet", "-b", BRANCH);
          const start = commit(person, "theirs.txt", "theirs\n");
          git(person, "push", "--quiet", "origin", BRANCH);
          git(clone, "fetch", "--quiet", "origin");
          return start;
        }

        it.each(["base", "a commit"])("blames the clone for a run from %s, leaves no worktree, and works once the files are there", async (from) => {
          const start = fetchedUnseen();
          const startFrom = from === "base" ? undefined : start;
          const { runner, create } = privateRemote();

          const failed = await create({ startFrom }).catch((error: unknown) => error);
          await workspace(runner, url(), { GH_TOKEN: "t" }).destroy("BP-1");

          expect(failed).toBeInstanceOf(BaseUnavailableError);
          expect(String(failed)).toContain(`could not read the files of main${startFrom ? ` and ${startFrom.slice(0, 10)}` : ""}: run \`git fetch --refetch --no-filter origin\``);
          expect(git(clone, "worktree", "list").split("\n")).toHaveLength(1);
          expect(readdirSync(join(dir, "worktrees"))).toEqual([]);

          git(clone, "fetch", "--quiet", "--refetch", "--no-filter", "origin");
          const worktree = await create({ startFrom });
          expect(readFileSync(join(worktree.path, "main.txt"), "utf8")).toBe("moved on\n");
        });

        it("blames the clone too when git tried to fetch them and was refused", async () => {
          fetchedUnseen();
          git(clone, "ls-tree", "-r", "origin/main");
          git(clone, "remote", "set-url", "origin", `file://${join(dir, "gone")}`);

          const failed = await workspace(createRunner(), url()).create("BP-1", "worker").catch((error: unknown) => error);

          expect(failed).toBeInstanceOf(BaseUnavailableError);
          expect(String(failed)).toMatch(/git worktree failed: [^]*from promisor remote/);
        });
      });

      it("asks for no file when a run starts from base", async () => {
        movedOn();
        const { withToken, create } = privateRemote();

        await create();

        expect(withToken).toEqual(["ls-remote", "fetch", "ls-tree"]);
      });
    });

    describe("what no agent may push is judged", () => {
      it("over an earlier run's commits too, as long as they were never pushed", async () => {
        const first = await create();
        const made = await works(first, "one.txt", "one\n");
        const worktree = await create({ startFrom: made });
        expect(worktree.pushJudgedFrom).toBe(first.baseSha);

        const more = await works(worktree, "two.txt", "two\n");
        expect((await create({ startFrom: more })).pushJudgedFrom).toBe(first.baseSha);
      });

      it("only over what came after a person's commit that is on the remote's branch", async () => {
        git(person, "checkout", "--quiet", "-b", BRANCH);
        const theirs = commit(person, "theirs.txt", "theirs\n");
        git(person, "push", "--quiet", "origin", BRANCH);

        const worktree = await create({ startFrom: theirs });
        expect(worktree.pushJudgedFrom).toBe(theirs);
        expect(worktree.baseSha).not.toBe(theirs);

        const more = await works(worktree, "two.txt", "two\n");
        expect((await create({ startFrom: more })).pushJudgedFrom).toBe(theirs);
      });

      it("only over what the base does not hold yet, when it took in an earlier commit of the worker's", async () => {
        const first = await create();
        const merged = await works(first, "one.txt", "one\n");
        const second = await works(first, "two.txt", "two\n");
        git(clone, "push", "--quiet", "origin", `${merged}:refs/heads/main`, `${merged}:refs/heads/${BRANCH}`);

        const worktree = await create({ startFrom: second });

        expect(worktree).toMatchObject({ baseSha: merged, pushJudgedFrom: merged });
      });

      it("over the whole change when nobody can say who made the start and it was never pushed", async () => {
        git(clone, "checkout", "--quiet", "-b", "somewhere");
        const unknown = commit(clone, "unknown.txt", "unknown\n");

        const worktree = await create({ startFrom: unknown });

        expect(worktree.pushJudgedFrom).toBe(worktree.baseSha);

        const more = await works(worktree, "two.txt", "two\n");
        const next = await create({ startFrom: more });
        expect(next.pushJudgedFrom).toBe(next.baseSha);
      });
    });

    describe("from a commit it cannot use", () => {
      async function refused(startFrom: string): Promise<string> {
        const before = git(clone, "for-each-ref", "refs/heads");
        const error = await create({ startFrom }).then(
          () => Promise.reject(new Error("the run was started")),
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(StartUnavailableError);
        expect(git(clone, "for-each-ref", "refs/heads")).toBe(before);
        expect(git(clone, "worktree", "list").split("\n")).toHaveLength(1);
        const { message } = error as StartUnavailableError;
        expect(message).toContain("the work was not started over from the base branch");
        return message;
      }

      it.each(["main", "HEAD~1", "", "--output=x", "abc1234"])("says so of %j, which is no commit id", async (given) => {
        expect(await refused(given)).toContain("not the full id of a commit");
      });

      it("says so when neither the clone nor the remote has it", async () => {
        expect(await refused("d".repeat(40))).toContain("`dddddddddd`, but this machine does not have that commit and neither does the remote");
      });

      it("says what it was given when that is an annotated tag or a tree", async () => {
        git(clone, "tag", "-a", "v1", "-m", "v1");
        expect(await refused(git(clone, "rev-parse", "v1"))).toContain("the id of an annotated tag. Name the commit the tag points to");
        expect(await refused(git(clone, "rev-parse", "HEAD^{tree}"))).toContain("the id of a tree, not of a commit");
      });

      it("blames the remote and not the commit when the remote could not be asked for it", async () => {
        const unreachable = workspace(failing((args, stdin) => args[0] === "fetch" && stdin !== undefined));

        await expect(unreachable.create("BP-1", "worker", { startFrom: "d".repeat(40) })).rejects.toThrow(RemoteUnavailableError);
      });

      it("does not guess whether the remote has the start when it could not be asked", async () => {
        git(person, "checkout", "--quiet", "-b", BRANCH);
        const theirs = commit(person, "theirs.txt", "theirs\n");
        git(person, "push", "--quiet", "origin", BRANCH);
        const unreachable = workspace(failing((args) => args[0] === "ls-remote" && args.includes(`refs/heads/${BRANCH}`)));

        await expect(unreachable.create("BP-1", "worker", { startFrom: theirs })).rejects.toThrow(RemoteUnavailableError);
      });

      it("does not guess it either when the branch's own commit could not be fetched", async () => {
        git(person, "checkout", "--quiet", "-b", BRANCH);
        const theirs = commit(person, "theirs.txt", "theirs\n");
        git(person, "push", "--quiet", "origin", BRANCH);
        git(clone, "fetch", "--quiet", "origin");
        commit(person, "more.txt", "more\n");
        git(person, "push", "--quiet", "origin", BRANCH);
        const unreachable = workspace(failing((_, stdin) => stdin === `refs/heads/${BRANCH}\n`));

        await expect(unreachable.create("BP-1", "worker", { startFrom: theirs })).rejects.toThrow(RemoteUnavailableError);
      });

      it("continues from a merge of the base branch, and from a commit on top of one", async () => {
        git(clone, "checkout", "--quiet", "-b", "feature");
        commit(clone, "feature.txt", "feature\n");
        const moved = personMovesMain("moved\n");
        git(clone, "fetch", "--quiet", "origin");
        git(clone, "merge", "--quiet", "--no-edit", "origin/main");
        const merge = git(clone, "rev-parse", "HEAD");
        const onTop = commit(clone, "on-top.txt", "on top\n");
        git(clone, "checkout", "--quiet", "main");

        expect((await create({ startFrom: merge })).baseSha).toBe(moved);
        expect((await create({ startFrom: onTop })).baseSha).toBe(moved);
      });

      it("says so of a commit that shares nothing with the base branch", async () => {
        git(clone, "checkout", "--quiet", "--orphan", "unrelated");
        const unrelated = commit(clone, "u.txt", "unrelated\n");
        git(clone, "checkout", "--quiet", "main");

        expect(await refused(unrelated)).toContain("shares no history with main");
      });

      it("says so when the two have merged each other, and no one commit is the base", async () => {
        git(person, "checkout", "--quiet", "-b", "feature");
        const feature = commit(person, "feature.txt", "feature\n");
        const main = personMovesMain("moved\n");
        git(person, "merge", "--quiet", "--no-edit", feature);
        git(person, "push", "--quiet", "origin", "main");
        git(person, "checkout", "--quiet", "feature");
        git(person, "merge", "--quiet", "--no-edit", main);
        const crossed = commit(person, "more.txt", "more\n");
        git(person, "push", "--quiet", "origin", "feature");

        expect(await refused(crossed)).toContain("have merged each other");
      });

      it("says so in a shallow clone, where a run from base still works", async () => {
        const feature = (git(person, "checkout", "--quiet", "-b", BRANCH), commit(person, "theirs.txt", "theirs\n"));
        git(person, "push", "--quiet", "origin", BRANCH);
        rmSync(clone, { recursive: true, force: true });
        execFileSync("git", ["clone", "--quiet", "--depth=1", "--no-single-branch", `file://${origin}`, clone], { stdio: "pipe" });

        expect(await refused(feature)).toContain("git fetch --unshallow");
        expect((await create()).continuedFrom).toBeNull();
      });

      // Either hangs the unrelated commit under the base's history, and that is what would be judged from
      it.each(["a graft", "a commit-graph"])("does not take the word of %s for what the commit was built on", async (lie) => {
        const main = git(clone, "rev-parse", "main");
        git(clone, "checkout", "--quiet", "--orphan", "unrelated");
        const unrelated = commit(clone, "u.txt", "unrelated\n");
        git(clone, "checkout", "--quiet", "main");
        if (lie === "a graft") {
          mkdirSync(join(clone, ".git", "info"), { recursive: true });
          writeFileSync(join(clone, ".git", "info", "grafts"), `${unrelated} ${main}\n`);
        } else {
          git(clone, "-c", "commitGraph.generationVersion=1", "commit-graph", "write", "--reachable");
          reparentInGraph(join(clone, ".git", "objects", "info", "commit-graph"), unrelated, main);
        }
        expect(git(clone, "merge-base", unrelated, "main")).toBe(main);

        expect(await refused(unrelated)).toContain("shares no history");
      });
    });
  });

  /** BP-1300 */
  describe("a local branch that holds commits nobody pushed", () => {
    const told = () => vi.fn<NonNullable<CreateOptions["onKept"]>>(async () => {});

    it("keeps them on a branch of their own before the run takes the branch over, and names it", async () => {
      await works(await create(), "one.txt", "one\n");
      await workspace().destroy("BP-1");
      const theirs = personCommitsInClone("a correction\n");
      const onKept = vi.fn<(kept: KeptCommits) => Promise<void>>(async () => {
        expect(tip(BRANCH)).toBe(theirs);
      });

      const worktree = await create({ onKept });

      const kept = `bp-1/kept-${theirs.slice(0, 10)}`;
      expect(onKept.mock.calls).toEqual([[{ from: BRANCH, branch: kept, commits: 1, remoteAnswered: true }]]);
      expect(tip(kept)).toBe(theirs);
      expect(tip(BRANCH)).toBe(worktree.baseSha);
    });

    it("keeps a commit a person made in the worktree while the run was going, with what the run put on top", async () => {
      const worktree = await create();
      await works(worktree, "one.txt", "one\n");
      const theirs = commit(worktree.path, "theirs.txt", "a correction\n");
      const last = await works(worktree, "two.txt", "two\n");
      const onKept = told();

      await create({ onKept });

      expect(onKept).toHaveBeenCalledOnce();
      expect(holds(`bp-1/kept-${last.slice(0, 10)}`, theirs)).toBe(true);
    });

    it("keeps a commit made after the branch was looked at and before it is moved", async () => {
      await works(await create(), "one.txt", "one\n");
      await workspace().destroy("BP-1");
      let theirs = "";
      const late: Runner = {
        run: async (command, args, options) => {
          const result = await createRunner().run(command, args, options);
          if (!theirs && args.includes("for-each-ref") && args.includes(`refs/heads/${BRANCH}`)) theirs = personCommitsInClone("late\n");
          return result;
        },
      };

      await workspace(late).create("BP-1", "worker");

      expect(holds(`bp-1/kept-${theirs.slice(0, 10)}`, theirs)).toBe(true);
    });

    it("tells of the kept branch once, though the run cannot be started and is tried again", async () => {
      await works(await create(), "one.txt", "one\n");
      await workspace().destroy("BP-1");
      personCommitsInClone("a correction\n");
      const onKept = told();
      const stuck = workspace(failing((args) => args.includes("worktree") && args.includes("add")));

      for (let n = 0; n < 3; n++) await expect(stuck.create("BP-1", "worker", { onKept })).rejects.toThrow();
      await create({ onKept });

      expect(onKept).toHaveBeenCalledOnce();
      expect(keptBranches()).toHaveLength(1);
    });

    it.each([
      ["list its branches", (args: string[]) => args[0] === "ls-remote" && args.includes("refs/heads/*")],
      ["give what is on them", (args: string[], stdin?: string) => args[0] === "fetch" && stdin !== undefined],
    ])("keeps the commits, and says the remote did not answer, when it did not %s", async (_, matches) => {
      await works(await create(), "one.txt", "one\n");
      await workspace().destroy("BP-1");
      personCommitsInClone("a correction\n");
      const onKept = told();

      await workspace(failing(matches)).create("BP-1", "worker", { onKept });

      expect(onKept).toHaveBeenCalledWith(expect.objectContaining({ commits: 1, remoteAnswered: false }));
    });

    it("keeps an amended commit of the worker's, which is a person's by then", async () => {
      await works(await create(), "one.txt", "one\n");
      await workspace().destroy("BP-1");
      git(clone, "checkout", "--quiet", BRANCH);
      git(clone, "commit", "--quiet", "--amend", "-m", "reworded");
      git(clone, "checkout", "--quiet", "main");
      const amended = tip(BRANCH);
      const onKept = told();

      await create({ onKept });

      expect(onKept).toHaveBeenCalledOnce();
      expect(holds(keptBranches()[0], amended)).toBe(true);
    });

    it("leaves no branch behind over the worker's own commits, however many runs there were", async () => {
      const onKept = told();
      for (let n = 1; n <= 12; n++) {
        const worktree = await create({ onKept });
        await works(worktree, "one.txt", `first of ${n}\n`);
        await works(worktree, "two.txt", `second of ${n}\n`);
        if (n % 4 === 0) personMovesMain(`moved ${n}\n`);
      }
      await create({ onKept });

      expect(onKept).not.toHaveBeenCalled();
      expect(branches()).toEqual([BRANCH, "main"]);
      expect(readdirSync(join(dir, "worktrees"))).toHaveLength(2);
    });

    it("leaves no branch behind over the worker's own commits after the board changed the base branch", async () => {
      git(person, "checkout", "--quiet", "-b", "develop");
      commit(person, "develop.txt", "develop\n");
      git(person, "push", "--quiet", "origin", "develop");
      const onDevelop = createWorkspace(
        workerConfig({ repoPath: clone, worktreeRoot: join(dir, "worktrees"), baseBranch: "develop" }),
        createRunner(),
        gitPath,
        () => ({}),
        origin,
        { name: "worker", email: "worker@example.com" },
        undefined,
        undefined,
        createPushedCommits(store, () => {})("acme/api"),
      );
      await works(await onDevelop.create("BP-1", "worker"), "one.txt", "one\n");
      const onKept = told();

      await create({ onKept });

      expect(onKept).not.toHaveBeenCalled();
    });

    it.each([
      ["from the clone, so that it is here already", false],
      ["and somebody has built on it since, which this clone never fetched", true],
    ])("keeps nothing when the person pushed it %s", async (_, builtOnSince) => {
      await works(await create(), "one.txt", "one\n");
      await workspace().destroy("BP-1");
      const theirs = personCommitsInClone("a correction\n");
      git(clone, "push", "--quiet", "origin", `${BRANCH}:some-name`);
      if (builtOnSince) {
        git(person, "fetch", "--quiet", "origin");
        git(person, "checkout", "--quiet", "-b", "more", "origin/some-name");
        commit(person, "more.txt", "more\n");
        git(person, "push", "--quiet", "--force", "origin", "more:some-name");
      }
      const onKept = told();

      await create({ onKept });

      expect(onKept).not.toHaveBeenCalled();
      expect(keptBranches()).toEqual([]);
      expect(holds(BRANCH, theirs)).toBe(false);
    });

    // The tracking ref still shows the commit: the remote has since lost it
    it("finds the commits under a remote branch whose name a refspec would not take", async () => {
      await works(await create(), "one.txt", "one\n");
      await workspace().destroy("BP-1");
      personCommitsInClone("a correction\n");
      git(clone, "push", "--quiet", "origin", `${BRANCH}:refs/heads/fix#1`);
      git(person, "fetch", "--quiet", "origin");
      git(person, "checkout", "--quiet", "-b", "more", "origin/fix#1");
      commit(person, "more.txt", "more\n");
      git(person, "push", "--quiet", "origin", "more:refs/heads/fix#1");

      await create();

      expect(keptBranches()).toEqual([]);
    });

    it("lets no branch name the remote answers with write a branch of the clone", async () => {
      await works(await create(), "one.txt", "one\n");
      await workspace().destroy("BP-1");
      personCommitsInClone("a correction\n");
      const unknown = personMovesMain("moved on\n");
      const lying: Runner = {
        run: async (command, args, options) => {
          const said = await createRunner().run(command, args, options);
          return args.includes("refs/heads/*") ? { ...said, stdout: `${unknown}\trefs/heads/main:refs/heads/planted\n` } : said;
        },
      };

      await workspace(lying).create("BP-1", "worker");

      expect(branches()).not.toContain("planted");
      expect(keptBranches()).toHaveLength(1);
    });

    it("does not take the clone's tracking refs for what the remote has", async () => {
      await works(await create(), "one.txt", "one\n");
      await workspace().destroy("BP-1");
      const theirs = personCommitsInClone("a correction\n");
      git(clone, "push", "--quiet", "origin", BRANCH);
      git(origin, "update-ref", "-d", `refs/heads/${BRANCH}`);
      expect(git(clone, "rev-parse", `refs/remotes/origin/${BRANCH}`)).toBe(theirs);

      await create();

      expect(holds(`bp-1/kept-${theirs.slice(0, 10)}`, theirs)).toBe(true);
    });

    it("keeps a person's commit that a continued run's own commits stand on", async () => {
      git(clone, "checkout", "--quiet", "-b", BRANCH);
      const theirs = commit(clone, "theirs.txt", "theirs\n");
      git(clone, "checkout", "--quiet", "main");
      await works(await create({ startFrom: theirs }), "one.txt", "one\n");
      const onKept = told();

      await create({ onKept });

      expect(onKept).toHaveBeenCalledOnce();
      expect(holds(keptBranches()[0], theirs)).toBe(true);
    });

    it("keeps nothing of what the run continues from, since the branch still holds it", async () => {
      git(clone, "checkout", "--quiet", "-b", BRANCH);
      const theirs = commit(clone, "theirs.txt", "theirs\n");
      git(clone, "checkout", "--quiet", "main");

      await create({ startFrom: theirs });

      expect(keptBranches()).toEqual([]);
      expect(holds(BRANCH, theirs)).toBe(true);
    });

    it("makes one branch for one commit, and drops it once the base branch holds it", async () => {
      await works(await create(), "one.txt", "one\n");
      await workspace().destroy("BP-1");
      const theirs = personCommitsInClone("a correction\n");
      await create();
      const [kept] = keptBranches();
      await workspace().destroy("BP-1");
      git(clone, "branch", "--force", BRANCH, theirs);
      const onKept = told();
      await create({ onKept });
      expect(keptBranches()).toEqual([kept]);
      expect(onKept).not.toHaveBeenCalled();

      git(clone, "push", "--quiet", "origin", `${kept}:main`);
      git(clone, "branch", "bp-1/kept-by-hand", "main");
      await create();

      expect(keptBranches()).toEqual(["bp-1/kept-by-hand"]);
    });

    it("does not make a branch each time git refuses to move the one somebody has checked out", async () => {
      await works(await create(), "one.txt", "one\n");
      await workspace().destroy("BP-1");
      git(clone, "checkout", "--quiet", BRANCH);
      const theirs = commit(clone, "theirs.txt", "still working\n");

      const failed = await create().catch((error: unknown) => error);
      expect(String(failed)).toMatch(/worktree add|already|checked out/i);
      expect(failed).not.toBeInstanceOf(BaseUnavailableError);

      expect(tip(BRANCH)).toBe(theirs);
      expect(keptBranches()).toEqual([]);
    });

    it("does not move the branch when the commits could not be kept", async () => {
      await works(await create(), "one.txt", "one\n");
      await workspace().destroy("BP-1");
      const theirs = personCommitsInClone("a correction\n");
      git(clone, "checkout", "--quiet", "-b", `bp-1/kept-${theirs.slice(0, 10)}`);
      commit(clone, "other.txt", "something else\n");
      git(clone, "checkout", "--quiet", "main");

      await expect(create()).rejects.toThrow(/git could not put them on `bp-1\/kept-[0-9a-f]{10}`, so it was not moved$/);

      expect(tip(BRANCH)).toBe(theirs);
    });
  });
});
