import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createRunner } from "../exec.js";
import { installedToolPath } from "../__fixtures__/tool-paths.js";
import { recordDir } from "../sandbox.js";
import { runConfinedNpm, runConfinedProgram } from "./confined-npm.js";

const onMac = process.platform === "darwin";

function findJava(): string | null {
  try {
    return realpathSync(join(execFileSync("/usr/libexec/java_home", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(), "bin/java"));
  } catch {
    return null;
  }
}
const java = onMac ? findJava() : null;

// As Mockito's default mock maker does it: a child process attaches to the JVM that started it
const SELF_ATTACH = `
import com.sun.tools.attach.VirtualMachine;
import java.nio.file.*;

public class SelfAttach {
  public static void main(String[] args) throws Exception {
    if (args.length == 1) {
      VirtualMachine.attach(args[0]).detach();
      return;
    }
    String java = Path.of(System.getProperty("java.home"), "bin", "java").toString();
    String self = Long.toString(ProcessHandle.current().pid());
    int code = new ProcessBuilder(java, "SelfAttach.java", self).inheritIO().start().waitFor();
    try (var files = Files.list(Path.of(System.getenv("TMPDIR")))) {
      System.out.println("temp=" + System.getenv("TMPDIR"));
      System.out.println("attached=" + (code == 0) + " inOwnTemp=" + files.anyMatch(f -> f.endsWith(".java_pid" + self)));
    }
    System.exit(code);
  }
}
`;

const IF_THIS_FAILS = "macOS may have stopped honouring DIRHELPER_USER_DIR_SUFFIX (macUserDirs in confined-npm.ts); Mockito then needs -javaagent";

const ASKS_MACOS = `
#include <stdio.h>
#include <limits.h>
#include <stdlib.h>
#include <unistd.h>
static void writeIn(const char *what, int name) {
  char dir[PATH_MAX], file[PATH_MAX + 8];
  confstr(name, dir, sizeof dir);
  snprintf(file, sizeof file, "%s/probe", dir);
  FILE *opened = fopen(file, "w");
  printf("%s=%s\\n", what, opened ? "written" : "refused");
}
int main(void) { writeIn("temp", _CS_DARWIN_USER_TEMP_DIR); writeIn("cache", _CS_DARWIN_USER_CACHE_DIR); writeIn("user", _CS_DARWIN_USER_DIR); printf("gate=%s\\n", getenv("TMPDIR")); }
`;

describe.skipIf(!onMac)("a program that asks macOS for the user's temp and cache folders", { timeout: 60_000 }, () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bp1345-"));
    for (const folder of ["worktree", "home"]) mkdirSync(join(dir, folder));
    writeFileSync(join(dir, "asks.c"), ASKS_MACOS);
    execFileSync("/usr/bin/cc", ["-o", join(dir, "worktree/asks"), join(dir, "asks.c")]);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("is given two it may write in, and none of them is left behind", async () => {
    const worktree = join(dir, "worktree");
    const result = await runConfinedProgram(createRunner(), join(worktree, "asks"), [], {
      cwd: worktree, worktree: recordDir(worktree), timeoutMs: 30_000, home: recordDir(join(dir, "home")), readable: [],
    });
    if ("refusal" in result) throw new Error(result.refusal);

    const [answers, gate] = result.stdout.trim().split("\ngate=");
    expect(answers, IF_THIS_FAILS).toBe("temp=written\ncache=written\nuser=refused");
    const left = ["T", "C", "0"].filter((folder) => existsSync(join(dirname(dirname(gate)), folder, basename(gate))));
    expect(left).toEqual([]);
  });
});

// A runner without a JDK must not pass for one where this works
describe.skipIf(!onMac || (!java && !process.env.CI))("a JVM that attaches to itself in a gate", { timeout: 120_000 }, () => {
  let dir = "";
  let worktree = "";
  const runner = createRunner();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bp1345-"));
    worktree = join(dir, "worktree");
    mkdirSync(worktree);
    mkdirSync(join(dir, "home"));
    writeFileSync(join(worktree, "SelfAttach.java"), SELF_ATTACH);
    writeFileSync(join(worktree, "package.json"), JSON.stringify({ name: "wt", version: "1.0.0", scripts: { test: `"${java}" SelfAttach.java` } }));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("has a JDK to ask", () => {
    expect(java, "no JDK on this machine").not.toBeNull();
  });

  it("does so under the npm gates", async () => {
    const result = await runConfinedNpm(runner, installedToolPath("npm"), ["test"], {
      cwd: worktree, worktree: recordDir(worktree), timeoutMs: 90_000, network: "loopback", env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
    });
    if ("refusal" in result) throw new Error(result.refusal);

    expect(result.stdout, `${IF_THIS_FAILS}\n${result.stderr}`).toContain("attached=true inOwnTemp=true");
  });

  it("does so under a project's own commands", async () => {
    const result = await runConfinedProgram(runner, java!, ["SelfAttach.java"], {
      cwd: worktree, worktree: recordDir(worktree), timeoutMs: 90_000, home: recordDir(join(dir, "home")), readable: [join(java!, "../..")],
    });
    if ("refusal" in result) throw new Error(result.refusal);

    expect(result.stdout, `${IF_THIS_FAILS}\n${result.stderr}`).toContain("attached=true inOwnTemp=true");
    expect(existsSync(/^temp=(.+)$/m.exec(result.stdout)![1])).toBe(false);
  });
});
