import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BranchTakenError, createDelivery } from "./delivery.js";
import { createRunner, Runner } from "./exec.js";
import { Store } from "./outbox.js";
import { createPushedCommits } from "./pushed-commits.js";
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
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"));
    const theirs = personPushes("api", "person", "Jan Kowalski");
    if (fetched) git(checkout, "Worker", "fetch", "--quiet", "origin");
    const second = attempt(checkout, "second");

    const error = await refusal(delivery("api").push(checkout, BRANCH, second));

    expect(remoteHead("api", BRANCH)).toBe(theirs);
    expect(error.savedTo).toBe(`${BRANCH}-2`);
    expect(remoteHead("api", `${BRANCH}-2`)).toBe(second);
    expect(error.message).toContain(`\`${BRANCH}\` on the remote is at \`${theirs.slice(0, 10)}\``);
    expect(error.message).toContain("by Jan Kowalski,");
    expect(error.message).toContain(`on \`${BRANCH}-2\``);
  });

  it("does not move the person's own tracking ref while reading whose commits they are", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"));
    git(checkout, "Worker", "fetch", "--quiet", "origin");
    const before = git(checkout, "Worker", "rev-parse", `refs/remotes/origin/${BRANCH}`);
    personPushes("api", "person", "Jan");

    await refusal(delivery("api").push(checkout, BRANCH, attempt(checkout, "second")));

    expect(git(checkout, "Worker", "rev-parse", `refs/remotes/origin/${BRANCH}`)).toBe(before);
  });

  it("replaces its own earlier push, by a worker restarted in between and from another checkout", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"));
    const second = attempt(checkout, "second");
    await delivery("api").push(checkout, BRANCH, second);
    expect(remoteHead("api", BRANCH)).toBe(second);

    const other = clone("api", "other-checkout");
    const third = attempt(other, "third");
    await delivery("api").push(other, BRANCH, third);

    expect(remoteHead("api", BRANCH)).toBe(third);
    expect(remoteHead("api", `${BRANCH}-2`)).toBe("");
  });

  it("keeps what it pushed to each repository apart, though the branch has one name in both", async () => {
    const api = clone("api", "api");
    const web = clone("web", "web");
    await delivery("api").push(api, BRANCH, attempt(api, "first"));
    await delivery("web").push(web, BRANCH, attempt(web, "first web"));
    const theirs = personPushes("web", "person", "Jan");
    const [secondApi, secondWeb] = [attempt(api, "second"), attempt(web, "second web")];

    expect(await delivery("api").takenBy(api, BRANCH, secondApi)).toBeNull();
    expect(await delivery("web").takenBy(web, BRANCH, secondWeb)).toContain("by Jan");
    expect(await delivery("web").pushAside(web, BRANCH, secondWeb)).toBe(`${BRANCH}-2`);

    expect(remoteHead("web", BRANCH)).toBe(theirs);
    expect(remoteHead("web", `${BRANCH}-2`)).toBe(secondWeb);
  });

  // The first run after the worker is updated, and a task another machine delivered before
  it("leaves a branch alone that it has no record of pushing", async () => {
    const checkout = clone("api", "checkout");
    const unrecorded = attempt(checkout, "before the record existed");
    git(checkout, "Worker", "push", "--quiet", "origin", BRANCH);

    const error = await refusal(delivery("api").push(checkout, BRANCH, attempt(checkout, "second")));

    expect(remoteHead("api", BRANCH)).toBe(unrecorded);
    expect(error.savedTo).toBe(`${BRANCH}-2`);
  });

  it("uses the branch again once somebody deleted it", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"));
    git(join(dir, "api.git"), "x", "update-ref", "-d", `refs/heads/${BRANCH}`);
    const second = attempt(checkout, "second");

    await delivery("api").push(checkout, BRANCH, second);

    expect(remoteHead("api", BRANCH)).toBe(second);
  });

  it("replaces its own side branch, and passes one a person pushed to as well", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"));
    personPushes("api", "person", "Jan");
    await refusal(delivery("api").push(checkout, BRANCH, attempt(checkout, "second")));
    const third = attempt(checkout, "third");
    expect((await refusal(delivery("api").push(checkout, BRANCH, third))).savedTo).toBe(`${BRANCH}-2`);
    expect(remoteHead("api", `${BRANCH}-2`)).toBe(third);

    const theirs = personPushes("api", "person-2", "Anna", `${BRANCH}-2`);
    const fourth = attempt(checkout, "fourth");

    expect((await refusal(delivery("api").push(checkout, BRANCH, fourth))).savedTo).toBe(`${BRANCH}-3`);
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
    await delivery("api", failsAfterThePush).push(checkout, BRANCH, attempt(checkout, "first"));
    expect(writes).toBe(2);
    const second = attempt(checkout, "second");

    await delivery("api").push(checkout, BRANCH, second);

    expect(remoteHead("api", BRANCH)).toBe(second);
  });

  it("still knows its earlier push after one that was recorded and never landed", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"));
    createPushedCommits(file)("acme/api").pushing(BRANCH, attempt(checkout, "never landed"));
    const third = attempt(checkout, "third");

    await delivery("api").push(checkout, BRANCH, third);

    expect(remoteHead("api", BRANCH)).toBe(third);
  });

  it("is refused by the remote when somebody pushes after the branch was read", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"));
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

    await expect(late.push(checkout, BRANCH, second)).rejects.toThrow(/stale info/);

    expect(remoteHead("api", BRANCH)).toBe(theirs);
  });

  // A settlement the board did not take is retried whole, and somebody may have built on it by then
  it("does not rewind a commit somebody added on top of the very one being pushed again", async () => {
    const checkout = clone("api", "checkout");
    const first = attempt(checkout, "first");
    await delivery("api").push(checkout, BRANCH, first);
    const theirs = personPushes("api", "person", "Jan");

    await delivery("api").push(checkout, BRANCH, first);

    expect(remoteHead("api", BRANCH)).toBe(theirs);
    expect(onRemote("api", first, BRANCH)).toBe(true);
    expect(remoteHead("api", `${BRANCH}-2`)).toBe("");
  });

  it("writes an author's name on the task as text and nothing else", async () => {
    const checkout = clone("api", "checkout");
    await delivery("api").push(checkout, BRANCH, attempt(checkout, "first"));
    personPushes("api", "person", "Żaneta `x` [go](https://evil.example) @rafal");

    const error = await refusal(delivery("api").push(checkout, BRANCH, attempt(checkout, "second")));

    expect(error.why).toContain("by Żaneta x go https evil.example rafal,");
  });
});
