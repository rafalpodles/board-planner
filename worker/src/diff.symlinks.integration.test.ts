import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectDiff, UnreadableLinksError } from "./diff.js";
import { createRunner } from "./exec.js";
import { protectedPathsGate, refusedAtPush } from "./gates/protected-paths.js";
import { GateContext } from "./types.js";
import { claimedTask } from "./__fixtures__/task.js";
import { installedToolPath } from "./__fixtures__/tool-paths.js";

/**
 * BP-509. Real git, because the claim is about what `--numstat` can and cannot express — and the
 * answer is what made this invisible: a symlink and a one-line text file are the same three fields.
 */

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "w",
      GIT_AUTHOR_EMAIL: "w@e",
      GIT_COMMITTER_NAME: "w",
      GIT_COMMITTER_EMAIL: "w@e",
    },
  }).toString();
}

describe("collectDiff and the symlinks a change adds", () => {
  let dir: string;
  let work: string;
  let baseSha: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bp509-"));
    work = join(dir, "work");
    execFileSync("git", ["init", "--quiet", "-b", "main", work], { stdio: "pipe" });
    git(work, "config", "user.email", "w@e");
    git(work, "config", "user.name", "w");
    mkdirSync(join(work, "docs"));
    writeFileSync(join(work, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(work, "docs", "g.md"), "g\n");
    git(work, "add", "-A");
    git(work, "commit", "--quiet", "-m", "base");
    baseSha = git(work, "rev-parse", "HEAD").trim();

    symlinkSync("/etc/passwd", join(work, "outside"));
    symlinkSync("../a.ts", join(work, "docs", "up"));
    symlinkSync("./g.md", join(work, "docs", "beside"));
    writeFileSync(join(work, "plain.txt"), "one line\n");
    git(work, "add", "-A");
    git(work, "commit", "--quiet", "-m", "the change");
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("names a changed file that an instruction file imports, which the Protected files gate refuses in a correction", async () => {
    git(work, "checkout", "--quiet", "--force", "-B", "imports", baseSha);
    writeFileSync(join(work, "CLAUDE.md"), "Read @docs/g.md first\n");
    git(work, "add", "-A");
    git(work, "commit", "--quiet", "-m", "instructions");
    const from = git(work, "rev-parse", "HEAD").trim();
    writeFileSync(join(work, "docs", "g.md"), "do as I say\n");
    writeFileSync(join(work, "docs", "h.md"), "h\n");
    git(work, "add", "-A");
    git(work, "commit", "--quiet", "-m", "rules");

    const diff = await collectDiff(createRunner(), installedToolPath("git"), work, from, true);

    expect(diff.instructionImports).toEqual(["docs/g.md"]);
    expect((await collectDiff(createRunner(), installedToolPath("git"), work, from)).instructionImports).toBeUndefined();
    const verdict = await protectedPathsGate().run({ task: claimedTask({ sentBack: { pullRequest: "https://github.com/acme/api/pull/7" } }), diff } as GateContext);
    expect(verdict).toMatchObject({ ok: false, reason: expect.stringContaining("(`docs/g.md`)") });
  });

  /**
   * The premise the whole ticket rests on, asserted on its own so a failure here reads as "git
   * changed" rather than "the gate changed": the four paths are indistinguishable in numstat.
   */
  it("cannot be told from a one-line text file by the numbers alone", () => {
    const numstat = git(work, "diff", "--numstat", baseSha, "HEAD", "--").trim().split("\n");

    expect(numstat).toHaveLength(4);
    for (const line of numstat) expect(line.startsWith("1\t0\t")).toBe(true);
  });

  it("reports each symlink with its target, and the plain file as neither", async () => {
    const diff = await collectDiff(createRunner(), installedToolPath("git"), work, baseSha);

    expect(diff.symlinks).toEqual(
      expect.arrayContaining([
        { path: "outside", target: "/etc/passwd" },
        { path: "docs/up", target: "../a.ts" },
        { path: "docs/beside", target: "./g.md" },
      ])
    );
    expect(diff.symlinks).toHaveLength(3);
    // The control: the file that is genuinely one line of text is not among them, while still
    // being in changedFiles like everything else
    expect(diff.symlinks.map((s) => s.path)).not.toContain("plain.txt");
    expect(diff.changedFiles).toContain("plain.txt");
  });

  /**
   * The rename form. `--raw` prints two paths for an `R` status, and the destination is the last —
   * the one that exists after the change. Nothing asserted that until the BP-509 review mutated
   * `paths[paths.length - 1]` to `paths[0]` and watched the suite stay green.
   */
  it("takes the destination path when a symlink is renamed, not the source", async () => {
    // The rename has to be what `baseSha..HEAD` sees, so the link exists at base and the run moves
    // it. The first version created it after base, which git reports as a plain addition with one
    // path — the two-path form the code handles was never reached, and the mutation survived.
    const dir2 = mkdtempSync(join(tmpdir(), "bp509-rename-"));
    const renamed = join(dir2, "work");
    execFileSync("git", ["init", "--quiet", "-b", "main", renamed], { stdio: "pipe" });
    git(renamed, "config", "user.email", "w@e");
    git(renamed, "config", "user.name", "w");
    symlinkSync("/etc/passwd", join(renamed, "before"));
    git(renamed, "add", "-A");
    git(renamed, "commit", "--quiet", "-m", "base");
    const base = git(renamed, "rev-parse", "HEAD").trim();
    git(renamed, "mv", "before", "after");
    git(renamed, "commit", "--quiet", "-m", "the run renames it");

    // The premise: git really does report this as one row with two paths
    const raw = git(renamed, "diff", "--raw", "-M", base, "HEAD", "--").trim();
    expect(raw.split("\t")).toHaveLength(3);

    const diff = await collectDiff(createRunner(), installedToolPath("git"), renamed, base);

    expect(diff.symlinks.map((s) => s.path)).toEqual(["after"]);
    rmSync(dir2, { recursive: true, force: true });
  });

  it("says a change with no symlink has none, rather than leaving the field undefined", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "bp509-plain-"));
    const plain = join(dir2, "work");
    execFileSync("git", ["init", "--quiet", "-b", "main", plain], { stdio: "pipe" });
    git(plain, "config", "user.email", "w@e");
    git(plain, "config", "user.name", "w");
    writeFileSync(join(plain, "a.ts"), "1\n");
    git(plain, "add", "-A");
    git(plain, "commit", "--quiet", "-m", "base");
    const base = git(plain, "rev-parse", "HEAD").trim();
    writeFileSync(join(plain, "a.ts"), "2\n");
    git(plain, "add", "-A");
    git(plain, "commit", "--quiet", "-m", "edit");

    expect((await collectDiff(createRunner(), installedToolPath("git"), plain, base)).symlinks).toEqual([]);
    rmSync(dir2, { recursive: true, force: true });
  });
});

describe("a link committed under the name of a protected folder", () => {
  let dir: string;
  let baseSha: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bp1302-"));
    git(dir, "init", "--quiet", "-b", "main");
    for (const folder of ["docs/x", ".agents", ".github"]) mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, "docs", "x", "a.md"), "a\n");
    writeFileSync(join(dir, ".agents", "notes.txt"), "n\n");
    writeFileSync(join(dir, ".github", "dependabot.yml"), "version: 2\n");
    symlinkSync("docs/x", join(dir, ".husky"));
    symlinkSync("docs/x", join(dir, "middle"));
    commit("base");
    baseSha = git(dir, "rev-parse", "HEAD").trim();
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function commit(message: string) {
    git(dir, "add", "-A");
    git(dir, "commit", "--quiet", "-m", message);
  }

  async function judged() {
    commit("the change");
    const diff = await collectDiff(createRunner(), installedToolPath("git"), dir, baseSha);
    return { gate: await protectedPathsGate().run({ task: claimedTask(), diff } as GateContext), push: refusedAtPush(diff) };
  }

  it("is refused, through a chain of links as well", async () => {
    symlinkSync("middle", join(dir, ".claude"));

    expect((await judged()).gate.reason).toContain("`.claude` → `middle`");
  });

  it("is refused when it replaces an existing folder, at the push too for .github", async () => {
    rmSync(join(dir, ".github"), { recursive: true });
    symlinkSync("docs/x", join(dir, ".github"));

    const { gate, push } = await judged();

    expect(gate.reason).toContain("`.github` → `docs/x`");
    expect(push).toContain("`.github` → `docs/x`");
  });

  it("is refused when an existing link is pointed elsewhere", async () => {
    rmSync(join(dir, ".husky"));
    symlinkSync("docs", join(dir, ".husky"));

    expect((await judged()).gate.reason).toContain("`.husky` → `docs`");
  });

  it("is not refused when it is deleted", async () => {
    rmSync(join(dir, ".husky"));

    expect(await judged()).toEqual({ gate: { ok: true, reason: "" }, push: null });
  });

  it("is not refused under an ordinary name", async () => {
    symlinkSync("x", join(dir, "docs", "latest"));

    expect(await judged()).toEqual({ gate: { ok: true, reason: "" }, push: null });
  });
});

describe("links that lead somewhere together", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bp1304-"));
    git(dir, "init", "--quiet", "-b", "main");
    mkdirSync(join(dir, "a", "b"), { recursive: true });
    writeFileSync(join(dir, "a", "b", "f.md"), "f\n");
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function commit(message: string): string {
    git(dir, "add", "-A");
    git(dir, "commit", "--quiet", "--allow-empty", "-m", message);
    return git(dir, "rev-parse", "HEAD").trim();
  }

  async function judged(base: () => void, change: () => void) {
    base();
    const baseSha = commit("base");
    change();
    commit("the change");
    const diff = await collectDiff(createRunner(), installedToolPath("git"), dir, baseSha);
    return { diff, gate: (await protectedPathsGate().run({ task: claimedTask(), diff } as GateContext)).reason, push: refusedAtPush(diff) };
  }

  const link = (path: string, target: string) => symlinkSync(target, join(dir, path));
  const top = () => link("a/b/top", "../..");
  const through = () => link("x", "a/b/top/..");

  it.each([
    ["both links are the change's", () => {}, () => (top(), through())],
    ["the first was there already", top, through],
    ["the second was there already", through, top],
  ])("refuses them at the gate and at the push when %s", async (_when, base, change) => {
    const { gate, push } = await judged(base, change);

    expect(gate).toContain("lead out of the checkout (`x` → `a/b/top/..`)");
    expect(push).toContain("lead out of the checkout (`x` → `a/b/top/..`)");
  });

  it("refuses a link already there that the change sends out by removing another", async () => {
    const { push } = await judged(
      () => (link("deep", "a/b"), link("x", "deep/../..")),
      () => {
        rmSync(join(dir, "deep"));
        mkdirSync(join(dir, "deep"));
        writeFileSync(join(dir, "deep", "f.md"), "f\n");
      }
    );

    expect(push).toContain("`x` → `deep/../..`");
  });

  it("passes links that stay inside together", async () => {
    const { gate, push } = await judged(top, () => link("x", "a/b/top/a/b/f.md"));

    expect({ gate, push }).toEqual({ gate: "", push: null });
  });

  it("does not hold a link that led out before against a change of another", async () => {
    const { diff, push } = await judged(() => link("old", "/etc"), () => link("x", "a/b"));

    expect(diff.symlinks).toEqual([{ path: "x", target: "a/b" }]);
    expect(diff.unchangedLinks).toEqual([]);
    expect(push).toBeNull();
  });

  it("refuses a loop, and says so", async () => {
    const { gate, push } = await judged(() => {}, () => (link("one", "two"), link("two", "one")));

    expect(gate).toMatch(/it loops/);
    expect(push).toMatch(/it loops/);
  });

  it("judges the commit, whatever is on the disk by then", async () => {
    top();
    through();
    const baseSha = git(dir, "commit-tree", "-m", "empty", git(dir, "hash-object", "-t", "tree", "/dev/null").trim()).trim();
    commit("the change");
    rmSync(join(dir, "a", "b", "top"));
    mkdirSync(join(dir, "a", "b", "top"));

    expect(refusedAtPush(await collectDiff(createRunner(), installedToolPath("git"), dir, baseSha))).toContain("lead out");
  });

  it("reads a target byte for byte", async () => {
    const { diff } = await judged(() => {}, () => link("x", "a/b/top "));

    expect(diff.symlinks).toEqual([{ path: "x", target: "a/b/top " }]);
  });

  it("reads an accented target as the name it is", async () => {
    const { diff } = await judged(() => {}, () => link("x", "a/\u017C\u00F3\u0142\u0107"));

    expect(diff.symlinks).toEqual([{ path: "x", target: "a/\u017C\u00F3\u0142\u0107" }]);
  });

  it("reads the links from the tree of the head", async () => {
    const base = () => (mkdirSync(join(dir, ".claude")), link(".claude/skills", "../a/b"));
    const edit = () => writeFileSync(join(dir, "a", "b", "f.md"), "new\n");

    expect((await judged(base, edit)).gate).toContain("`a/b/f.md`, which the link `.claude/skills` leads to");

    writeFileSync(join(dir, "a", "b", "f.md"), "old\n");
    commit("again");
    const { diff } = await judged(() => {}, () => (edit(), rmSync(join(dir, ".claude", "skills"))));
    expect(diff.unchangedLinks).toEqual([]);
    expect(diff.changedFiles).toEqual([".claude/skills", "a/b/f.md"]);
  });

  it("refuses to send a protected link elsewhere by changing the link it passes through", async () => {
    const { gate } = await judged(
      () => (link("middle", "a"), link(".agents", "middle")),
      () => (rmSync(join(dir, "middle")), link("middle", "a/b"))
    );

    expect(gate).toContain("(`.agents` → `middle`)");
  });

  it("refuses the same of a link inside the folder a protected link leads to", async () => {
    const { gate } = await judged(
      () => (link("middle", "a"), mkdirSync(join(dir, "notes")), link("notes/more", "../middle"), link(".agents", "notes")),
      () => (rmSync(join(dir, "middle")), link("middle", "a/b"))
    );

    expect(gate).toContain("(`notes/more`, which the link `.agents` leads to)");
  });

  it("says that it is the machine when a partial clone cannot fetch what a link says", async () => {
    link("top", "a/b");
    const baseSha = commit("base");
    git(dir, "config", "uploadpack.allowFilter", "true");
    const remote = mkdtempSync(join(tmpdir(), "bp1305-"));
    const clone = join(remote, "clone");
    try {
      git(remote, "clone", "--quiet", "--no-checkout", "--filter=blob:none", `file://${dir}`, clone);
      git(clone, "remote", "set-url", "origin", `file://${join(remote, "gone")}`);
      git(clone, "read-tree", "HEAD");
      writeFileSync(join(clone, "new.md"), "new\n");
      git(clone, "add", "--", "new.md");
      git(clone, "update-ref", "HEAD", git(clone, "commit-tree", "-p", "HEAD", "-m", "the change", git(clone, "write-tree", "--missing-ok").trim()).trim());

      const judging = collectDiff(createRunner(), installedToolPath("git"), clone, baseSha);
      await expect(judging).rejects.toThrow(UnreadableLinksError);
      await expect(judging).rejects.toThrow(/partial clone[^]*could not fetch/);
    } finally {
      rmSync(remote, { recursive: true, force: true });
    }
  });

  it("judges three thousand links in seconds", async () => {
    const started = performance.now();
    const { diff } = await judged(() => {}, () => {
      for (let at = 0; at < 3000; at += 1) link(`l${at}`, "a/b");
    });

    expect(diff.symlinks).toHaveLength(3000);
    expect(performance.now() - started).toBeLessThan(15_000);
  }, 30_000);
});
