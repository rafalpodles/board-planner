import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import { besideRefusal, holdsAgent, RedOnBase, redOnBaseComment, redOnBaseDetail } from "./red-on-base.js";

const red = (over: Partial<RedOnBase> = {}): RedOnBase => ({
  kind: "red-on-base", remote: "git@github.com:acme/api.git", baseSha: "0123456789abcdef", tests: ["a.test.ts > adds"], lastLines: [], sincePassed: 1, entries: [], ...over,
});
const WHERE = "The work is kept: it is pushed to `bp-1/worker`.";

describe("what a task whose tests were red on base says", () => {
  it("names the tests, the commit, where the work is and that no attempt was spent", () => {
    const body = redOnBaseComment(red({ tests: ["a.test.ts > adds", "b.test.ts > takes"] }), "main", WHERE);
    expect(body).toContain("did not spend an attempt");
    expect(body).toContain("These 2 tests fail on `main` at `0123456789`, without this change");
    expect(body).toContain("- `a.test.ts > adds`\n- `b.test.ts > takes`");
    expect(body).toContain("With it the suite names no other, ends with the same exit code and prints nothing else but what passed");
    expect(body).toContain(WHERE);
    expect(body).not.toContain("in the last day or so");
  });

  it("says, once it holds the agent, what lets it go and how to do so by hand", () => {
    const body = redOnBaseComment(red({ sincePassed: 2 }), "main", WHERE);
    expect(body).toContain("This worker already saw them fail on `main` in the last day or so, and has not seen them pass there since");
    expect(body).toMatch(/runs the tests on `main` again, when that moves and otherwise at growing intervals of up to an hour/);
    expect(body).toMatch(/once the tests pass there, once the project's commands or the agent's gates change, after a day at most, or when the worker is restarted/);
  });

  it("shows the last lines of a suite that names no test", () => {
    expect(redOnBaseComment(red({ tests: [], lastLines: ["checking", "3 checks failed"] }), "main", WHERE)).toContain("It names no test; its last lines:\n\n- `checking`\n- `3 checks failed`");
  });

  it("fits a board comment with the most to say, where the work is included", () => {
    const tests = Array.from({ length: 5000 }, (_, n) => `${"long/path/".repeat(30)}${n}.test.ts > ${"x".repeat(200)}`);
    for (const most of [red({ tests, sincePassed: 9 }), red({ tests: [], lastLines: tests.slice(0, 8), sincePassed: 9 })]) {
      const body = redOnBaseComment(most, "main", `In the worktree at \`/Users/someone/${"w".repeat(200)}\`.`);
      expect(body.length).toBeLessThan(2000);
      expect(body).toContain("in the last day or so");
    }
    expect(redOnBaseComment(red({ tests }), "main", WHERE)).toMatch(/- and 49\d\d more/);
  });

  it("says what holds the agent and names a test, however long the list of worktrees is", () => {
    const worktrees = (count: number) => Array.from({ length: count }, (_, n) => `\`/Users/someone/Library/Application Support/${"w".repeat(60)}/BP-1295.repository-${n}\``).join(", ");
    for (const count of [1, 3, 5]) {
      const where = `This is the api repository. Nothing was pushed, in any repository, on purpose: a run that spans several delivers all of them or none. The work is in the worktrees on the worker host, until the next attempt rebuilds them: ${worktrees(count)}`;
      const body = redOnBaseComment(red({ tests: Array.from({ length: 40 }, (_, n) => `some/long/path/${"x".repeat(100)}${n}.test.ts > adds`), sincePassed: 2 }), "main", where);
      expect(body.length).toBeLessThan(2000);
      expect(body).toMatch(/Another agent, or a person, can take the repair\.\n[^]*- `some\/long\/path/);
      expect(body.endsWith(where)).toBe(true);
    }
    const endless = redOnBaseComment(red({ sincePassed: 2 }), "main", worktrees(40));
    expect(endless.slice(0, 2000)).toMatch(/Another agent, or a person, can take the repair\.[^]*- `a\.test\.ts > adds`/);
  });

  it("prints no secret, no path of this machine and nothing that closes the code span", () => {
    const body = redOnBaseComment(
      red({ tests: [`a > \`x\`\n# heading ${homedir()}/repo/a.ts`, "b > ghp_0123456789abcdefghijABCDEFGHIJ012345", "c > /private/var/folders/ab/T/x.sock and /Users/list"] }),
      "main",
      WHERE,
    );
    expect(body).toContain("- `a > x # heading ~/repo/a.ts`");
    expect(body).toContain("- `b > [redacted]`");
    expect(body).toContain("- `c > [tmp] and /Users/list`");
  });

  it("says in one sentence for the run's record how many and which", () => {
    expect(redOnBaseDetail(red({ tests: ["a", "b"] }))).toBe("the tests were already failing on base 0123456789: 2 tests, a first");
    expect(redOnBaseDetail(red({ tests: [] }))).toBe("the tests were already failing on base 0123456789: the suite names none");
  });
});

describe("what is said beside a refusal", () => {
  it("is which tests fail only with the change, where others fail on base too", () => {
    const text = besideRefusal({ kind: "only-with-change", newlyRed: ["new"], alreadyRed: ["old"] });
    expect(text).toBe("1 of these tests fails on the base branch too. Only with this change:\n\n- `new`");
  });

  it("is why base could not be asked, in one line", () => {
    expect(besideRefusal({ kind: "undecided", reason: "base-does-not-build", why: "Builds did not pass on base", output: `a \`b\`:\n${"x\n".repeat(900)}` })).toMatch(/^Whether .* could not be told: Builds did not pass on base: `a b : x x [^`]{1,300}…`$/);
    expect(besideRefusal({ kind: "undecided", reason: "no-time", why: "the run had no time left" })).toMatch(/could not be told: the run had no time left$/);
  });

  it("is nothing where base is green or was not asked", () => {
    expect(besideRefusal(null)).toBe("");
    expect(besideRefusal({ kind: "only-with-change", newlyRed: ["new"], alreadyRed: [] })).toBe("");
  });
});

describe("an agent held for a red base", () => {
  it("is not held the first time, when the next task may be the one that repairs it", () => {
    expect([1, 2, 3].map((sincePassed) => holdsAgent(red({ sincePassed })))).toEqual([false, true, true]);
  });
});
