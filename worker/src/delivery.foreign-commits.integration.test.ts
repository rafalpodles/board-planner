import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BranchTakenError, createDelivery } from "./delivery.js";
import { createRunner, Runner } from "./exec.js";
import { Store } from "./outbox.js";
import { createPushedCommits } from "./pushed-commits.js";
import { reparentInGraph } from "./__fixtures__/commit-graph.js";
import { serveRepositories } from "./__fixtures__/git-daemon.js";
import { GH_PATH, installedToolPath } from "./__fixtures__/tool-paths.js";

const gitPath = installedToolPath("git");
const BRANCH = "bp-1/worker";

function git(cwd: string, author: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: author,
      GIT_AUTHOR_EMAIL: "someone@example.com",
      GIT_COMMITTER_NAME: author,
      GIT_COMMITTER_EMAIL: "someone@example.com",
    },
  }).trim();
}

const base = (checkout: string): string => git(checkout, "x", "rev-parse", "refs/remotes/origin/main");

/** BP-1292. Real git over a real transport: the question is what a rerun's push does to the remote. */
describe("a rerun and the commits somebody else pushed to its branch", () => {
  let dir: string;
  let state: string;
  let served: Awaited<ReturnType<typeof serveRepositories>>;

  const remoteHead = (name: string, branch: string): string =>
    git(join(dir, `${name}.git`), "x", "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);
  const onRemote = (name: string, commit: string, branch: string): boolean =>
    git(join(dir, `${name}.git`), "x", "branch", "--contains", commit, "--format=%(refname:short)").split("\n").includes(branch);

  function seed(name: string): void {
    const origin = join(dir, `${name}.git`);
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
    const work = join(dir, `${name}-seed`);
    execFileSync("git", ["init", "--quiet", "-b", "main", work]);
    writeFileSync(join(work, "a.txt"), "base\n");
    git(work, "seed", "add", ".");
    git(work, "seed", "commit", "--quiet", "-m", "base");
    git(work, "seed", "push", "--quiet", origin, "main");
  }

  function clone(name: string, as: string): string {
    execFileSync("git", ["clone", "--quiet", served.url(`${name}.git`), join(dir, as)], { stdio: "pipe" });
    return join(dir, as);
  }

  /** What an attempt does: the branch is rebuilt from base with one commit of the run's own. */
  function attempt(checkout: string, text: string): string {
    git(checkout, "Worker", "checkout", "--quiet", "-B", BRANCH, "origin/main");
    writeFileSync(join(checkout, "work.txt"), text);
    git(checkout, "Worker", "add", ".");
    git(checkout, "Worker", "commit", "--quiet", "-m", text);
    return git(checkout, "Worker", "rev-parse", "HEAD");
  }

  function personPushes(name: string, as: string, author: string, branch = BRANCH): string {
    const theirs = clone(name, as);
    git(theirs, author, "checkout", "--quiet", branch);
    writeFileSync(join(theirs, `${as}.txt`), "a person's fix\n");
    git(theirs, author, "add", ".");
    git(theirs, author, "commit", "--quiet", "-m", "a person's fix");
    git(theirs, author, "push", "--quiet", "origin", branch);
    return git(theirs, author, "rev-parse", "HEAD");
  }

  const setBase = (commit: string) => void git(join(dir, "api.git"), "x", "update-ref", "refs/heads/main", commit);
  function moveBase(): void {
    writeFileSync(join(dir, "api-seed", "a.txt"), "base moved on\n");
    git(join(dir, "api-seed"), "seed", "commit", "--quiet", "-am", "base moved on");
    git(join(dir, "api-seed"), "seed", "push", "--quiet", join(dir, "api.git"), "main");
  }

  const file: Store = {
    read: () => (existsSync(state) ? readFileSync(state, "utf8") : ""),
    write: (text) => writeFileSync(state, text),
  };
  // Built anew for every push, so everything a later one knows came off the disk, as after a restart
  const delivery = (name: string, store: Store = file) =>
    createDelivery(createRunner(), gitPath, GH_PATH, "main", undefined, createPushedCommits(store, () => {})(`acme/${name}`));
  const refusal = (push: Promise<void>): Promise<BranchTakenError> =>
    push.then(
      () => Promise.reject(new Error("the push was not refused")),
      (error) => {
        expect(error).toBeInstanceOf(BranchTakenError);
        return error as BranchTakenError;
      },
    );

  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "bp1292-")));
    state = join(dir, "pushed-commits.json");
    seed("api");
    seed("web");
    served = await serveRepositories(dir, "api.git");
  });

  afterEach(() => {
    served.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["without a fetch in between", false],
    ["after a fetch moved the clone's tracking ref", true],
  ])("leaves a person's commit on the branch, %s", async (_, fetched) => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    const theirs = personPushes("api", "person", "Jan Kowalski");
    if (fetched) git(checkout, "Worker", "fetch", "--quiet", "origin");
    const second = attempt(checkout, "second");

    const error = await refusal(delivery("api").push(checkout, BRANCH, second, base(checkout)));

    expect(remoteHead("api", BRANCH)).toBe(theirs);
    expect(error.savedTo).toBe(`${BRANCH}-2`);
    expect(remoteHead("api", `${BRANCH}-2`)).toBe(second);
    expect(error.message).toContain(`\`${BRANCH}\` on the remote is at \`${theirs.slice(0, 10)}\``);
    expect(error.message).toContain("by Jan Kowalski,");
    expect(error.message).toMatch(new RegExp(`^This run's work is on \`${BRANCH}-2\``));
    expect(error.message).toContain("Delete either branch once nobody needs it");
  });

  it("takes a push that landed without an answer for what it is, and a later run may replace it", async () => {
    const checkout = clone("api", "checkout");
    const first = attempt(checkout, "first");
    const real = createRunner();
    const run: typeof real.run = async (command, args, opts) => {
      const answer = await real.run(command, args, opts);
      return args.includes("push") ? { ...answer, code: -1, timedOut: true } : answer;
    };
    await createDelivery({ ...real, run }, gitPath, GH_PATH, "main", undefined, createPushedCommits(file, () => {})("acme/api"))
      .push(checkout, BRANCH, first, base(checkout));
    expect(remoteHead("api", BRANCH)).toBe(first);

    const second = attempt(checkout, "second");
    await delivery("api").push(checkout, BRANCH, second, base(checkout));
    expect(remoteHead("api", BRANCH)).toBe(second);
  });

  it("does not move the person's own tracking ref while reading whose commits they are", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    git(checkout, "Worker", "fetch", "--quiet", "origin");
    const before = git(checkout, "Worker", "rev-parse", `refs/remotes/origin/${BRANCH}`);
    personPushes("api", "person", "Jan");

    await refusal(delivery("api").push(checkout, BRANCH, attempt(checkout, "second"), base(checkout)));

    expect(git(checkout, "Worker", "rev-parse", `refs/remotes/origin/${BRANCH}`)).toBe(before);
  });

  it("replaces its own earlier push, by a worker restarted in between and from another checkout", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    const second = attempt(checkout, "second");
    await delivery("api").push(checkout, BRANCH, second, base(checkout));
    expect(remoteHead("api", BRANCH)).toBe(second);

    const other = clone("api", "other-checkout");
    const third = attempt(other, "third");
    await delivery("api").push(other, BRANCH, third, base(other));

    expect(remoteHead("api", BRANCH)).toBe(third);
    expect(remoteHead("api", `${BRANCH}-2`)).toBe("");
  });

  it("replaces its own earlier push after the base moved on", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    const older = base(checkout);
    moveBase();
    git(checkout, "Worker", "fetch", "--quiet", "origin");
    expect(base(checkout)).not.toBe(older);
    const second = attempt(checkout, "second");

    await delivery("api").push(checkout, BRANCH, second, base(checkout));

    expect(remoteHead("api", BRANCH)).toBe(second);
    expect(remoteHead("api", `${BRANCH}-2`)).toBe("");
  });

  it("keeps what it pushed to each repository apart, though the branch has one name in both", async () => {
    const api = clone("api", "api");
    const web = clone("web", "web");
    await delivery("api").push(api, BRANCH, attempt(api, "first"), base(api));
    await delivery("web").push(web, BRANCH, attempt(web, "first web"), base(web));
    const theirs = personPushes("web", "person", "Jan");
    const [secondApi, secondWeb] = [attempt(api, "second"), attempt(web, "second web")];

    expect(await delivery("api").takenBy(api, BRANCH, secondApi, base(api))).toBeNull();
    expect(await delivery("web").takenBy(web, BRANCH, secondWeb, base(web))).toContain("by Jan");
    expect(await delivery("web").pushAside(web, BRANCH, secondWeb, base(web))).toBe(`${BRANCH}-2`);

    expect(remoteHead("web", BRANCH)).toBe(theirs);
    expect(remoteHead("web", `${BRANCH}-2`)).toBe(secondWeb);
  });

  // The first run after the worker is updated, and a task another machine delivered before
  it("leaves a branch alone that it has no record of pushing", async () => {
    const checkout = clone("api", "checkout");
    const unrecorded = attempt(checkout, "before the record existed");
    git(checkout, "Worker", "push", "--quiet", "origin", BRANCH);

    const error = await refusal(delivery("api").push(checkout, BRANCH, attempt(checkout, "second"), base(checkout)));

    expect(remoteHead("api", BRANCH)).toBe(unrecorded);
    expect(error.savedTo).toBe(`${BRANCH}-2`);
  });

  it("uses the branch again once somebody deleted it", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    git(join(dir, "api.git"), "x", "update-ref", "-d", `refs/heads/${BRANCH}`);
    const second = attempt(checkout, "second");

    await delivery("api").push(checkout, BRANCH, second, base(checkout));

    expect(remoteHead("api", BRANCH)).toBe(second);
  });

  it("replaces its own side branch, and passes one a person pushed to as well", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    personPushes("api", "person", "Jan");
    await refusal(delivery("api").push(checkout, BRANCH, attempt(checkout, "second"), base(checkout)));
    const third = attempt(checkout, "third");
    expect((await refusal(delivery("api").push(checkout, BRANCH, third, base(checkout)))).savedTo).toBe(`${BRANCH}-2`);
    expect(remoteHead("api", `${BRANCH}-2`)).toBe(third);

    const theirs = personPushes("api", "person-2", "Anna", `${BRANCH}-2`);
    const fourth = attempt(checkout, "fourth");

    expect((await refusal(delivery("api").push(checkout, BRANCH, fourth, base(checkout)))).savedTo).toBe(`${BRANCH}-3`);
    expect(remoteHead("api", `${BRANCH}-2`)).toBe(theirs);
    expect(remoteHead("api", `${BRANCH}-3`)).toBe(fourth);
  });

  it("knows a push that landed although recording it failed", async () => {
    const checkout = clone("api", "checkout");
    let writes = 0;
    const failsAfterThePush: Store = {
      read: file.read,
      write: (text) => {
        if (++writes > 1) throw new Error("disk full");
        file.write(text);
      },
    };
    await delivery("api", failsAfterThePush).push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    expect(writes).toBe(2);
    const second = attempt(checkout, "second");

    await delivery("api").push(checkout, BRANCH, second, base(checkout));

    expect(remoteHead("api", BRANCH)).toBe(second);
  });

  it("still knows its earlier push after one that was recorded and never landed", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    createPushedCommits(file)("acme/api").pushing(BRANCH, { commit: attempt(checkout, "never landed"), base: base(checkout) });
    const third = attempt(checkout, "third");

    await delivery("api").push(checkout, BRANCH, third, base(checkout));

    expect(remoteHead("api", BRANCH)).toBe(third);
  });

  it("is refused by the remote when somebody pushes after the branch was read", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    const second = attempt(checkout, "second");
    const real = createRunner();
    let theirs = "";
    const racing: Runner = {
      run: async (command, args, options) => {
        if (args[0] === "push") {
          theirs = personPushes("api", "person", "Jan");
          git(checkout, "Worker", "fetch", "--quiet", "origin");
        }
        return real.run(command, args, options);
      },
    };
    const late = createDelivery(racing, gitPath, GH_PATH, "main", undefined, createPushedCommits(file)("acme/api"));

    await expect(late.push(checkout, BRANCH, second, base(checkout))).rejects.toThrow(/stale info/);

    expect(remoteHead("api", BRANCH)).toBe(theirs);
  });

  it("uses the branch again once everything on it is in the base, and not before", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    const theirs = personPushes("api", "person", "Jan");
    const before = base(checkout);
    setBase(theirs);
    git(checkout, "Worker", "fetch", "--quiet", "origin");
    const second = attempt(checkout, "second");

    expect(await delivery("api").takenBy(checkout, BRANCH, second, before)).toContain("no record of pushing");
    expect(await delivery("api").takenBy(checkout, BRANCH, second, base(checkout))).toBeNull();
    await delivery("api").push(checkout, BRANCH, second, base(checkout));

    expect(remoteHead("api", BRANCH)).toBe(second);
    expect(remoteHead("api", `${BRANCH}-2`)).toBe("");
  });

  // A clone can carry a graft of its own, from whoever set one up, and it can hang a person's commit under the base
  it("does not take a graft's word for what the base holds", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    const theirs = personPushes("api", "person", "Jan");
    moveBase();
    git(checkout, "Worker", "fetch", "--quiet", "origin");
    const second = attempt(checkout, "second");
    mkdirSync(join(checkout, ".git", "info"), { recursive: true });
    writeFileSync(join(checkout, ".git", "info", "grafts"), `${base(checkout)} ${theirs}\n`);
    expect(git(checkout, "x", "merge-base", theirs, base(checkout))).toBe(theirs);

    await refusal(delivery("api").push(checkout, BRANCH, second, base(checkout)));

    expect(remoteHead("api", BRANCH)).toBe(theirs);
  });

  // The same claim as the graft's, in the cache git reads parents from before the commits themselves
  it("does not take a commit-graph's word for it either", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    const theirs = personPushes("api", "person", "Jan");
    moveBase();
    git(checkout, "Worker", "fetch", "--quiet", "origin");
    const second = attempt(checkout, "second");
    git(checkout, "x", "-c", "commitGraph.generationVersion=1", "commit-graph", "write", "--reachable");
    reparentInGraph(join(checkout, ".git", "objects", "info", "commit-graph"), base(checkout), theirs);
    expect(git(checkout, "x", "merge-base", theirs, base(checkout))).toBe(theirs);

    await refusal(delivery("api").push(checkout, BRANCH, second, base(checkout)));

    expect(remoteHead("api", BRANCH)).toBe(theirs);
  });

  // The branch was free because the base held Jan's commit; then the base was pushed back to before it
  it("does not replace its own commit when what that was built on has left the base", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    const older = base(checkout);
    const theirs = personPushes("api", "person", "Jan");
    setBase(theirs);
    git(checkout, "Worker", "fetch", "--quiet", "origin");
    const second = attempt(checkout, "second");
    await delivery("api").push(checkout, BRANCH, second, base(checkout));
    setBase(older);
    git(checkout, "Worker", "fetch", "--quiet", "origin");
    const third = attempt(checkout, "third");

    const error = await refusal(delivery("api").push(checkout, BRANCH, third, base(checkout)));

    expect(remoteHead("api", BRANCH)).toBe(second);
    expect(onRemote("api", theirs, BRANCH)).toBe(true);
    expect(remoteHead("api", `${BRANCH}-2`)).toBe(third);
    expect(error.why).toContain("not in the base this run started from, by Jan");
  });

  it("holds its own side branch to the same rule", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    const older = base(checkout);
    personPushes("api", "person", "Jan");
    moveBase();
    git(checkout, "Worker", "fetch", "--quiet", "origin");
    const second = attempt(checkout, "second");
    expect((await refusal(delivery("api").push(checkout, BRANCH, second, base(checkout)))).savedTo).toBe(`${BRANCH}-2`);
    setBase(older);
    git(checkout, "Worker", "fetch", "--quiet", "origin");

    const error = await refusal(delivery("api").push(checkout, BRANCH, attempt(checkout, "third"), base(checkout)));

    expect(error.savedTo).toBe(`${BRANCH}-3`);
    expect(remoteHead("api", `${BRANCH}-2`)).toBe(second);
  });

  it.each([
    ["no base", ""],
    ["a base the clone does not have", "d".repeat(40)],
  ])("counts a commit recorded with %s as not its own", async (_, recorded) => {
    const checkout = clone("api", "checkout");
    const first = attempt(checkout, "first");
    await delivery("api").push(checkout, BRANCH, first, base(checkout));
    createPushedCommits(file)("acme/api").pushed(BRANCH, { commit: first, base: recorded });

    const error = await refusal(delivery("api").push(checkout, BRANCH, attempt(checkout, "second"), base(checkout)));

    expect(remoteHead("api", BRANCH)).toBe(first);
    expect(error.why).toContain("commits that it could not find in the base this run started from, so it was left");
  });

  it("reads the branch where the push goes when the checkout pushes to another address than it fetches", async () => {
    const checkout = clone("api", "checkout");
    git(checkout, "Worker", "remote", "set-url", "--push", "origin", served.url("web.git"));
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    const second = attempt(checkout, "second");
    await delivery("api").push(checkout, BRANCH, second, base(checkout));
    expect(remoteHead("web", BRANCH)).toBe(second);
    expect(remoteHead("api", BRANCH)).toBe("");

    const theirs = personPushes("web", "person", "Jan");
    const error = await refusal(delivery("api").push(checkout, BRANCH, attempt(checkout, "third"), base(checkout)));

    expect(error.why).toContain("by Jan,");
    expect(remoteHead("web", BRANCH)).toBe(theirs);
  });

  it("tries the next name only when the remote refuses the first, and gives up after three", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    personPushes("api", "person", "Jan");
    const real = createRunner();
    const refusing = (refused: RegExp, tried: string[], said = " ! [remote rejected] x (protected branch hook declined)") =>
      createDelivery(
        {
          run: async (command, args, options) => {
            const ref = args[0] === "push" ? (args.at(-1) ?? "") : "";
            if (ref) tried.push(ref.split("refs/heads/")[1]);
            return refused.test(ref)
              ? { code: 1, stdout: "", stderr: said, timedOut: false }
              : real.run(command, args, options);
          },
        },
        gitPath,
        GH_PATH,
        "main",
        undefined,
        createPushedCommits(file)("acme/api"),
      );
    const second = attempt(checkout, "second");

    const tried: string[] = [];
    const lost = await refusal(refusing(/./, tried).push(checkout, BRANCH, second, base(checkout)));
    expect(lost.savedTo).toBe("");
    expect(lost.message).toContain("[remote rejected]");
    expect(lost.declined).toBe(true);
    expect(tried).toEqual([`${BRANCH}-2`, `${BRANCH}-3`, `${BRANCH}-4`]);

    const cut: string[] = [];
    const unreachable = await refusal(refusing(/./, cut, "fatal: the remote end hung up").push(checkout, BRANCH, second, base(checkout)));
    expect(cut).toEqual([`${BRANCH}-2`]);
    expect(unreachable.message).toContain("hung up");
    expect(unreachable.declined).toBe(false);
    expect(unreachable.message).not.toContain("Delete either branch");

    const saved = await refusal(refusing(/worker-2$/, []).push(checkout, BRANCH, second, base(checkout)));
    expect(saved.savedTo).toBe(`${BRANCH}-3`);
    expect(remoteHead("api", `${BRANCH}-3`)).toBe(second);
  });

  it("passes a side branch somebody took after the names were read", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    const theirs = personPushes("api", "person", "Jan");
    const real = createRunner();
    const pushes: { said: string; locale?: string }[] = [];
    const racing: Runner = {
      run: async (command, args, options) => {
        if (args[0] !== "push") return real.run(command, args, options);
        if (pushes.length === 0) git(join(dir, "api.git"), "x", "update-ref", `refs/heads/${BRANCH}-2`, theirs);
        const result = await real.run(command, args, options);
        pushes.push({ said: result.stderr, locale: options?.env?.LC_ALL });
        return result;
      },
    };
    const late = createDelivery(racing, gitPath, GH_PATH, "main", undefined, createPushedCommits(file)("acme/api"));

    const error = await refusal(late.push(checkout, BRANCH, attempt(checkout, "second"), base(checkout)));

    expect(error.savedTo).toBe(`${BRANCH}-3`);
    expect(remoteHead("api", `${BRANCH}-2`)).toBe(theirs);
    expect(pushes.map((each) => each.locale)).toEqual(["C", "C"]);
    expect(pushes[0].said).toContain("! [rejected]");
  });

  // A settlement the board did not take is retried whole, and somebody may have built on it by then
  it("does not rewind a commit somebody added on top of the very one being pushed again", async () => {
    const checkout = clone("api", "checkout");
    const first = attempt(checkout, "first");
    await delivery("api").push(checkout, BRANCH, first, base(checkout));
    const theirs = personPushes("api", "person", "Jan");

    await delivery("api").push(checkout, BRANCH, first, base(checkout));

    expect(remoteHead("api", BRANCH)).toBe(theirs);
    expect(onRemote("api", first, BRANCH)).toBe(true);
    expect(remoteHead("api", `${BRANCH}-2`)).toBe("");
  });

  it("writes an author's name on the task as text and nothing else", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"), base(checkout));
    personPushes("api", "person", "Żaneta `x` [go](https://evil.example) @rafal");

    const error = await refusal(delivery("api").push(checkout, BRANCH, attempt(checkout, "second"), base(checkout)));

    expect(error.why).toContain("by Żaneta x go https evil.example rafal,");
  });

  /** BP-1293. The branch is at `first`; the run goes on from it, and somebody replaced it with `theirs` meanwhile. */
  describe("when the run continued from a commit on the branch", () => {
    let checkout: string;
    let first: string;
    let second: string;

    beforeEach(async () => {
      checkout = clone("api", "checkout");
      first = attempt(checkout, "first");
      await delivery("api").push(checkout, BRANCH, first, base(checkout));
      writeFileSync(join(checkout, "more.txt"), "more\n");
      git(checkout, "Worker", "add", ".");
      git(checkout, "Worker", "commit", "--quiet", "-m", "second");
      second = git(checkout, "Worker", "rev-parse", "HEAD");
    });
    function personRewrites(): string {
      const theirs = clone("api", "person");
      git(theirs, "Jan", "checkout", "--quiet", BRANCH);
      git(theirs, "Jan", "commit", "--quiet", "--amend", "-m", "rewritten");
      git(theirs, "Jan", "push", "--quiet", "--force", "origin", BRANCH);
      return git(theirs, "Jan", "rev-parse", "HEAD");
    }

    it("adds to the branch, and a second push of the same commit changes nothing", async () => {
      await delivery("api").continuing(first).push(checkout, BRANCH, second, base(checkout));
      await delivery("api").continuing(first).push(checkout, BRANCH, second, base(checkout));

      expect(remoteHead("api", BRANCH)).toBe(second);
      expect(remoteHead("api", `${BRANCH}-2`)).toBe("");
    });

    // Git decides what a fast-forward is from the clone's parents, and the remote would take the push
    it.each(["a graft", "a commit-graph"])("does not take the word of %s for the push being a fast-forward", async (lie) => {
      const theirs = personRewrites();
      git(checkout, "Worker", "fetch", "--quiet", "origin");
      if (lie === "a graft") {
        mkdirSync(join(checkout, ".git", "info"), { recursive: true });
        writeFileSync(join(checkout, ".git", "info", "grafts"), `${second} ${theirs}\n`);
      } else {
        git(checkout, "x", "-c", "commitGraph.generationVersion=1", "commit-graph", "write", "--reachable");
        reparentInGraph(join(checkout, ".git", "objects", "info", "commit-graph"), second, theirs);
      }
      expect(git(checkout, "x", "merge-base", theirs, second)).toBe(theirs);

      await refusal(delivery("api").continuing(first).push(checkout, BRANCH, second, base(checkout)));

      expect(remoteHead("api", BRANCH)).toBe(theirs);
      expect(remoteHead("api", `${BRANCH}-2`)).toBe(second);
    });

    it.each(["ls-remote", "fetch"])("pushes nothing and keeps no branch when the remote cannot be asked for somebody's commit by %s", async (refused) => {
      const theirs = personPushes("api", "person", "Jan");
      git(checkout, "Worker", "fetch", "--quiet", "origin");
      git(checkout, "Worker", "checkout", "--quiet", theirs);
      writeFileSync(join(checkout, "last.txt"), "last\n");
      git(checkout, "Worker", "add", ".");
      git(checkout, "Worker", "commit", "--quiet", "-m", "last");
      const last = git(checkout, "Worker", "rev-parse", "HEAD");
      git(join(dir, "api.git"), "x", "update-ref", `refs/heads/${BRANCH}`, first);
      const real = createRunner();
      const silent: Runner = {
        run: (command, args, options) =>
          args[0] === refused && (refused === "fetch" || args.includes("refs/heads/main"))
            ? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: unable to connect", timedOut: false })
            : real.run(command, args, options),
      };
      const unheard = createDelivery(silent, gitPath, GH_PATH, "main", undefined, createPushedCommits(file)("acme/api")).continuing(theirs);

      await expect(unheard.push(checkout, BRANCH, last, base(checkout))).rejects.toThrow(/unable to connect/);
      await expect(unheard.pushAside(checkout, BRANCH, last, base(checkout))).rejects.toThrow(/unable to connect/);

      expect(remoteHead("api", BRANCH)).toBe(first);
      expect(remoteHead("api", `${BRANCH}-2`)).toBe("");
      expect(git(checkout, "x", "for-each-ref", "refs/heads/bp-1/kept-*")).toBe("");
    });

    it("is refused when somebody rewrites the branch after it was read", async () => {
      const real = createRunner();
      let theirs = "";
      const racing: Runner = {
        run: (command, args, options) => {
          if (args[0] === "push" && !theirs) theirs = personRewrites();
          return real.run(command, args, options);
        },
      };
      const late = createDelivery(racing, gitPath, GH_PATH, "main", undefined, createPushedCommits(file)("acme/api"));

      await expect(late.continuing(first).push(checkout, BRANCH, second, base(checkout))).rejects.toThrow(/rejected/);

      expect(remoteHead("api", BRANCH)).toBe(theirs);
    });

    it("knows whether the branch already holds a commit, somebody's commits on top of it included", async () => {
      expect(await delivery("api").onRemote(checkout, BRANCH, second)).toBe(false);
      expect(await delivery("api").onRemote(checkout, BRANCH, first)).toBe(true);
      expect(await delivery("api").onRemote(checkout, "bp-9/worker", first)).toBe(false);
      personPushes("api", "person", "Jan");
      expect(await delivery("api").onRemote(checkout, BRANCH, first)).toBe(true);
    });
  });
});
