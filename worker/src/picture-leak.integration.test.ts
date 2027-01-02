import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitAll } from "./commit.js";
import { CommandResult, createRunner, Runner } from "./exec.js";
import { markOf, PictureInChangeError } from "./picture-leak.js";
import { installedToolPath } from "./__fixtures__/tool-paths.js";

/** BP-1287. Real git: whether a picture is recognised is a question of what git stores for it. */
const gitPath = installedToolPath("git");
const IDENTITY = { name: "worker", email: "worker@example.com" };
const SHOT = Buffer.from("\x89PNG\r\n\x1a\nwhat the person saw\r\n\r\r\n\x00end", "latin1");
const OTHER = Buffer.from("\x89PNG\r\n\x1a\nanother\x00", "latin1");
const given = { fileId: "6a9d0f0b5d781bded2cb9901", mark: markOf(SHOT) };

describe.each(["sha1", "sha256"])("what the worker commits after a step that was given a picture (%s)", (format) => {
  let repo: string;
  let base: string;
  const git = (...args: string[]) =>
    execFileSync(gitPath, ["-c", "user.name=w", "-c", "user.email=w@example.com", ...args], { cwd: repo, stdio: "pipe" }).toString().trim();
  const put = (path: string, bytes: Buffer | string) => writeFileSync(join(repo, path), bytes);
  const rebase = () => {
    git("add", "--all");
    git("commit", "-qm", "base");
    base = git("rev-parse", "HEAD");
  };
  const commit = (pictures = [given], runner = createRunner()) => commitAll(runner, gitPath, repo, "BP-1: work", IDENTITY, base, undefined, pictures);

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "bp1287-leak-")));
    execFileSync(gitPath, ["init", "-q", "-b", "main", `--object-format=${format}`, repo], { stdio: "pipe" });
    put("README.md", "# t\n");
    rebase();
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("never holds that picture, whatever it is called, and the refusal names every place", async () => {
    mkdirSync(join(repo, "docs"));
    put("docs/a b.txt", SHOT);
    put("żółć.png", SHOT);
    put("code.ts", "export {};\n");

    const refused = await commit().catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(PictureInChangeError);
    expect((refused as PictureInChangeError).files.map(({ path }) => path).sort()).toEqual(["docs/a b.txt", "żółć.png"]);
    expect((refused as Error).message).toContain('"docs/a b.txt" (/api/uploads/6a9d0f0b5d781bded2cb9901)');
    expect(git("rev-parse", "HEAD")).toBe(base);
    expect(readFileSync(join(repo, "docs/a b.txt"))).toEqual(SHOT);
  });

  it("never holds it over a file that was there, nor with the line endings a text attribute gives it", async () => {
    put("logo.png", OTHER);
    rebase();
    put("logo.png", SHOT);
    await expect(commit()).rejects.toThrow('"logo.png"');

    git("reset", "-q");
    put(".gitattributes", "*.png text\n");
    await expect(commit()).rejects.toThrow('"logo.png"');
    expect(git("cat-file", "-s", ":logo.png")).not.toBe(String(SHOT.length));
  });

  it("never holds it where an encoding attribute makes git store other bytes, which a checkout turns back", async () => {
    put(".gitattributes", "*.png working-tree-encoding=ISO-8859-1\n");
    put("shot.png", SHOT);
    await expect(commit()).rejects.toThrow('"shot.png"');

    expect(given.mark.raw).not.toContain(git("rev-parse", ":shot.png"));
    rmSync(join(repo, "shot.png"));
    git("checkout", "--", "shot.png");
    expect(readFileSync(join(repo, "shot.png"))).toEqual(SHOT);
  });

  it("looks at no file that is not in the change", async () => {
    put(".gitignore", "ignored.png\n");
    put("gone.png", OTHER);
    rebase();
    put("ignored.png", SHOT);
    rmSync(join(repo, "gone.png"));
    symlinkSync("ignored.png", join(repo, "link.png"));

    expect(await commit()).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it("may hold bytes the repository has, though git stores them differently here", async () => {
    put("old.png", SHOT);
    rebase();
    put(".gitattributes", "encoded.png working-tree-encoding=ISO-8859-1\ntext.png text\n");
    put("encoded.png", SHOT);
    put("text.png", SHOT);
    expect(await commit()).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it("may move a picture the repository holds only encoded, or change a file back to it", async () => {
    put(".gitattributes", "*.png working-tree-encoding=ISO-8859-1\n");
    put("old.png", SHOT);
    rebase();
    renameSync(join(repo, "old.png"), join(repo, "moved.png"));
    expect(await commit()).toMatch(/^[0-9a-f]{40,64}$/);

    put("moved.png", OTHER);
    rebase();
    put("moved.png", SHOT);
    expect(await commit()).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it("may bring back earlier bytes, though git stores them differently here", async () => {
    put("old.png", SHOT);
    rebase();
    rmSync(join(repo, "old.png"));
    rebase();
    put(".gitattributes", "*.png working-tree-encoding=ISO-8859-1\n");
    put("encoded.png", SHOT);

    expect(await commit()).toMatch(/^[0-9a-f]{40,64}$/);
  });

  describe("when it has to ask the history", () => {
    const countingLogs = (answer?: CommandResult) => {
      const inner = createRunner();
      const logs: string[][] = [];
      const runner: Runner = {
        run: async (command, args, options) => {
          if (!args.includes("log")) return inner.run(command, args, options);
          logs.push(args);
          return answer ?? inner.run(command, args, options);
        },
      };
      return { runner, logs };
    };

    it("asks once for a picture, however many files hold it", async () => {
      for (const n of [1, 2, 3]) put(`shot-${n}.png`, SHOT);
      const { runner, logs } = countingLogs();

      await expect(commit([given], runner)).rejects.toThrow('"shot-3.png"');
      expect(logs).toHaveLength(1);
    });

    it("refuses what it could not look up, says why, and does not ask again", async () => {
      put("shot.png", SHOT);
      put("other.png", OTHER);
      const pictures = [given, { fileId: "6a9d0f0b5d781bded2cb9902", mark: markOf(OTHER) }];
      const { runner, logs } = countingLogs({ code: -1, stdout: "", stderr: "", timedOut: true });

      const refused = await commit(pictures, runner).catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(PictureInChangeError);
      expect((refused as Error).message).toContain("Whether the repository's history already holds it could not be told: reading it took too long.");
      expect((refused as PictureInChangeError).files).toHaveLength(2);
      expect(logs).toHaveLength(1);
    });
  });

  it("may hold bytes the repository has at the base, moved or copied", async () => {
    put("old.png", SHOT);
    rebase();
    put("copy.png", SHOT);
    expect(await commit()).toMatch(/^[0-9a-f]{40,64}$/);

    renameSync(join(repo, "old.png"), join(repo, "new.png"));
    expect(await commit()).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it("may bring back bytes the repository had before the base", async () => {
    put("old.png", SHOT);
    rebase();
    rmSync(join(repo, "old.png"));
    rebase();
    put("restored.png", SHOT);

    expect(await commit()).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it("may hold bytes that came to the base in a merge, which the log shows no change for", async () => {
    git("checkout", "-qb", "side");
    put("side.ts", "export {};\n");
    rebase();
    git("checkout", "-q", "main");
    put("main.ts", "export {};\n");
    rebase();
    git("merge", "-q", "--no-commit", "--no-ff", "side");
    put("merged.png", SHOT);
    rebase();
    put("copy.png", SHOT);

    expect(await commit()).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it("is not excused by a branch the base does not hold", async () => {
    git("checkout", "-qb", "elsewhere");
    put("shot.png", SHOT);
    git("add", "--all");
    git("commit", "-qm", "elsewhere");
    git("checkout", "-q", "main");
    put("shot.png", SHOT);

    await expect(commit()).rejects.toBeInstanceOf(PictureInChangeError);
  });

  it("is otherwise committed: a picture nobody was given, and a given one that was changed, which is not recognised", async () => {
    put("mine.png", OTHER);
    expect(await commit()).toMatch(/^[0-9a-f]{40,64}$/);

    put("converted.png", SHOT);
    appendFileSync(join(repo, "converted.png"), "x");
    expect(await commit()).toMatch(/^[0-9a-f]{40,64}$/);

    put("shot.png", SHOT);
    expect(await commit([])).toMatch(/^[0-9a-f]{40,64}$/);
  });
});
