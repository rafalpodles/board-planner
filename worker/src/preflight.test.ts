import { describe, it, expect, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CommandResult, createRunner, Runner } from "./exec.js";
import { SANDBOX_COMMAND, UNCONFINED_REASON } from "./sandbox.js";
import { UNCONFINED_ESCAPE_HATCH } from "./env.js";
import { answerSandboxProbe, isSandboxProbe, isStartProbe } from "./__fixtures__/agent-spawn.js";
import { CLAUDE_SIGNED_OUT } from "./agents/claude.js";
import {
  asReported,
  CLAUDE_MISSING,
  checkGateCommands,
  checkRepo,
  commandGatesRow,
  npmCacheCheck,
  pathWithTools,
  PreflightReport,
  CLAUDE_LOGIN_REFUSED,
  markClaudeLoginRefused,
  refreshClaudeSession,
  runPreflight,
  SANDBOX_CHECK,
} from "./preflight.js";

const LOGGED_IN = JSON.stringify({
  loggedIn: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  email: "someone@example.com",
  subscriptionType: "max",
});

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "", timedOut: false });
const fail = (stderr = ""): CommandResult => ({ code: 1, stdout: "", stderr, timedOut: false });

// Resolution goes through a login shell, so every stub keys on what that shell was asked to run
interface Machine {
  has?: string[];
  claudeAuth?: CommandResult;
  // `codex login status`
  codexLogin?: CommandResult;
  ghAuth?: CommandResult;
  // `gh auth token --user <login>` — the authoritative answer to "does gh hold this account", and
  // a different call from `gh auth status`
  ghToken?: CommandResult;
  // `gh api user`, asked with the pinned account's token
  ghUser?: CommandResult;
  // `git var GIT_AUTHOR_IDENT` in the home directory
  gitIdent?: CommandResult;
  versions?: Record<string, CommandResult>;
  shellNoise?: string;
  // Present on disk but not on the login shell's PATH — ~/.local/bin, which .zshrc adds and a
  // login shell never reads
  onDiskOnly?: Record<string, string>;
  // What PATH each verification actually ran with, keyed by the binary
  ranWith?: Record<string, string | undefined>;
}

const NODE = "/Users/someone/.nvm/versions/node/v22.22.1/bin/node";

function machine(spec: Machine = {}): {
  runner: Runner;
  calls: string[][];
  ranWith: Record<string, string | undefined>;
  envs: Record<string, NodeJS.ProcessEnv | undefined>;
  isExecutable: (path: string) => boolean;
} {
  const has = spec.has ?? ["git", "npm", "claude", "gh"];
  const onDisk = spec.onDiskOnly ?? {};
  const calls: string[][] = [];
  const ranWith: Record<string, string | undefined> = {};
  const envs: Record<string, NodeJS.ProcessEnv | undefined> = {};

  const runner: Runner = {
    run: vi.fn(async (command: string, args: string[], opts) => {
      calls.push([command, ...args]);

      if (isSandboxProbe(command, args)) {
        answerSandboxProbe(args);
        return ok();
      }

      const lookup = /^command -v (\S+)$/.exec(args[args.length - 1] ?? "");
      if (lookup) {
        const tool = lookup[1];
        if (!has.includes(tool)) return fail();
        return ok(`${spec.shellNoise ?? ""}/opt/homebrew/bin/${tool}\n`);
      }

      const tool = command.split("/").pop() ?? command;
      ranWith[tool] = opts.env?.PATH;
      envs[tool] = opts.env;

      if (command.endsWith("/claude") && args[0] === "auth") return spec.claudeAuth ?? ok(LOGGED_IN);
      if (command.endsWith("/codex") && args[0] === "login") return spec.codexLogin ?? ok("Logged in using ChatGPT\n");
      if (command.endsWith("/gh") && args[0] === "auth" && args[1] === "token") {
        return spec.ghToken ?? ok("gho_a_token\n");
      }
      if (command.endsWith("/gh") && args[0] === "api" && args[1] === "user") {
        return spec.ghUser ?? ok(JSON.stringify({ login: "someone", id: 42, name: "Some One" }));
      }
      if (command.endsWith("/git") && args.includes("var")) {
        return spec.gitIdent ?? ok("Machine Person <machine@example.com> 1700000000 +0000\n");
      }
      if (command.endsWith("/git") && args.includes("--get") && args.includes("user.email")) {
        return ok("machine@example.com\n");
      }
      if (command.endsWith("/gh") && args[0] === "auth") {
        return spec.ghAuth ?? ok("Logged in to github.com account someone");
      }
      return spec.versions?.[tool] ?? ok(`${tool} 1.0.0`);
    }),
  };

  return {
    runner,
    calls,
    ranWith,
    envs,
    isExecutable: (path: string) => Object.values(onDisk).includes(path),
  };
}

const env = { SHELL: "/bin/zsh", HOME: "/Users/someone", PATH: "/usr/bin:/bin" };

function depsFor(
  m: ReturnType<typeof machine>,
  override: Partial<{
    env: Record<string, string | undefined>;
    pinnedGithubAccount: string;
    configuredCommitIdentity: { name: string; email: string };
  }> = {}
) {
  return {
    runner: m.runner,
    env: override.env ?? env,
    execPath: NODE,
    isExecutable: m.isExecutable,
    pinnedGithubAccount: override.pinnedGithubAccount,
    configuredCommitIdentity: override.configuredCommitIdentity,
  };
}

const TWO_GH_ACCOUNTS = `github.com
  ✓ Logged in to github.com account other-account (keyring)
  - Active account: true
  - Git operations protocol: ssh

  ✓ Logged in to github.com account owner (keyring)
  - Active account: false
  - Git operations protocol: ssh
`;

// `warn` on the shape as well: it is optional on a check and the fleet screen's amber line is
// built on it, so a helper that dropped it made every assertion about it a type error
function check(
  report: { checks: { name: string; ok: boolean; warn?: boolean; detail: string }[] },
  name: string
) {
  const found = report.checks.find((c) => c.name === name);
  if (!found) throw new Error(`no check named ${name} in ${report.checks.map((c) => c.name).join(", ")}`);
  return found;
}

describe("runPreflight", () => {
  it("passes on a machine that has everything, and names the claude account", async () => {
    const m = machine();

    const report = await runPreflight(depsFor(m));

    expect(report.ok).toBe(true);
    expect(report.account).toBe("someone@example.com");
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
  });

  it("probes the tools without handing them the worker's own credentials", async () => {
    const m = machine();
    const withSecrets = { ...env, CP_API_TOKEN: "cp_operator_credential" } as typeof env;

    await runPreflight(depsFor(m, { env: withSecrets }));

    expect(m.envs.claude?.CP_API_TOKEN).toBeUndefined();
    expect(m.envs.gh?.CP_API_TOKEN).toBeUndefined();
    expect(m.envs.claude?.HOME).toBe("/Users/someone");
  });

  it("resolves absolute paths rather than only reporting that a tool exists", async () => {
    const m = machine();

    const report = await runPreflight(depsFor(m));

    expect(report.paths).toMatchObject({
      git: "/opt/homebrew/bin/git",
      npm: "/opt/homebrew/bin/npm",
      claude: "/opt/homebrew/bin/claude",
      gh: "/opt/homebrew/bin/gh",
    });
  });

  it("looks tools up through a login shell, since launchd's PATH has no Homebrew or nvm", async () => {
    const m = machine();

    await runPreflight(depsFor(m));

    expect(m.calls).toContainEqual(["/bin/zsh", "-lc", "command -v git"]);
  });

  it("ignores profile chatter a login shell prints before the path", async () => {
    const m = machine({ shellNoise: "Welcome to your shell!\nnvm: loaded\n" });

    const report = await runPreflight(depsFor(m));

    expect(report.paths.git).toBe("/opt/homebrew/bin/git");
  });

  it("fails, and says which one, when a binary is missing", async () => {
    const m = machine({ has: ["git", "npm", "claude"] });

    const report = await runPreflight(depsFor(m));

    expect(report.ok).toBe(false);
    expect(check(report, "gh").ok).toBe(false);
    expect(check(report, "gh").detail).toMatch(/not installed|could not be found/i);
    expect(check(report, "git").ok).toBe(true);
  });

  it("passes without npm, in amber, since a project on its own gate commands needs none", async () => {
    const m = machine({ has: ["git", "claude", "gh"] });

    const report = await runPreflight(depsFor(m));

    expect(check(report, "npm")).toMatchObject({ ok: true, warn: true });
    expect(check(report, "npm").detail).toMatch(/a task whose agent has a build or test gate is not claimed/);
    expect(report.paths.npm).toBeUndefined();
  });

  it("fails when a resolved binary will not run", async () => {
    const m = machine({ versions: { git: fail("bad interpreter") } });

    const report = await runPreflight(depsFor(m));

    expect(report.ok).toBe(false);
    expect(check(report, "git").ok).toBe(false);
  });

  // Measured on 2.1.314: signed out it exits 1 and prints the JSON all the same (BP-1077)
  it("fails when claude is installed but not logged in", async () => {
    const m = machine({ claudeAuth: { ...fail(), stdout: JSON.stringify({ loggedIn: false, authMethod: "none" }) } });

    const report = await runPreflight(depsFor(m));

    expect(report.ok).toBe(false);
    expect(report.agents).not.toContain("claude");
    expect(check(report, "claude")).toMatchObject({ ok: false, stopsClaims: true });
    expect(check(report, "claude").detail).toMatch(/claude auth login/);
  });

  describe("asking claude again under a running worker", () => {
    const REPORT: PreflightReport = {
      ok: true,
      agents: ["claude", "codex"],
      account: "someone@example.com",
      checks: [
        { name: "claude", ok: true, detail: "signed in as someone@example.com on max" },
        { name: "gh", ok: true, detail: "signed in as someone" },
      ],
      paths: { claude: "/opt/bin/claude" },
      githubAccounts: [],
      githubAccount: "someone",
      githubPinned: false,
    };
    const SIGNED_OUT: PreflightReport = {
      ...REPORT,
      ok: false,
      agents: ["codex"],
      account: "",
      checks: [{ name: "claude", ok: false, stopsClaims: true, detail: CLAUDE_SIGNED_OUT }, REPORT.checks[1]],
    };
    const answering = (result: CommandResult) => {
      const run = vi.fn<Runner["run"]>().mockResolvedValue(result);
      return { run, deps: { runner: { run }, env: {} } };
    };

    it("takes claude off the report when its session has ended", async () => {
      const { deps } = answering({ ...fail(), stdout: JSON.stringify({ loggedIn: false }) });

      expect(await refreshClaudeSession(deps, REPORT)).toEqual(SIGNED_OUT);
    });

    it("says otherwise when a run is what found out, and promises no fix `auth status` could see", () => {
      const held = markClaudeLoginRefused(REPORT);

      expect(held).toEqual({
        ...SIGNED_OUT,
        checks: [{ name: "claude", ok: false, stopsClaims: true, detail: CLAUDE_LOGIN_REFUSED }, REPORT.checks[1]],
      });
      expect(CLAUDE_LOGIN_REFUSED).toMatch(/within 15 minutes.*restarted/);
    });

    it("puts it back once it is signed in", async () => {
      const { deps } = answering(ok(LOGGED_IN));

      expect(await refreshClaudeSession(deps, SIGNED_OUT)).toEqual(REPORT);
    });

    it("keeps the row it had when claude gives no answer, rather than clearing a signed-out machine", async () => {
      const { deps } = answering(fail("timed out"));

      expect(await refreshClaudeSession(deps, SIGNED_OUT)).toBe(SIGNED_OUT);
    });

    it("does not ask a claude that is red for another reason, which no answer here could clear", async () => {
      const { deps, run } = answering(ok(LOGGED_IN));
      const broken = {
        ...REPORT,
        ok: false,
        checks: [{ name: "claude", ok: false, detail: "/opt/bin/claude is present but will not run: killed" }],
      };

      expect(await refreshClaudeSession(deps, broken)).toBe(broken);
      expect(run).not.toHaveBeenCalled();
    });
  });

  // An API key can do the work — it just bills per token instead of drawing on the subscription,
  // which is a thing to say out loud, not a thing to refuse
  it("passes but reports the billing when claude is authenticated with an API key", async () => {
    const m = machine({
      claudeAuth: ok(JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" })),
    });

    const report = await runPreflight(depsFor(m));

    expect(report.ok).toBe(true);
    expect(check(report, "claude").ok).toBe(true);
    expect(check(report, "claude").detail).toMatch(/API key/i);
    expect(check(report, "claude").detail).toMatch(/bills per token/);
  });

  it("tells the server a missing claude stops the machine's claims, and a missing gh does not", async () => {
    const claudeless = await runPreflight(depsFor(machine({ has: ["git", "npm", "gh"] })));
    const ghless = await runPreflight(depsFor(machine({ has: ["git", "npm", "claude"] })));

    expect(check(claudeless, "claude")).toMatchObject({ ok: false, stopsClaims: true });
    expect(check(ghless, "gh")).toMatchObject({ ok: false });
    expect(check(ghless, "gh")).not.toHaveProperty("stopsClaims");
  });

  it("does not fail a worker whose claude is too old to answer auth status", async () => {
    const m = machine({ claudeAuth: fail("unknown command: auth") });

    const report = await runPreflight(depsFor(m));

    expect(check(report, "claude").ok).toBe(true);
    expect(check(report, "claude").detail).toMatch(/could not/i);
  });

  it("fails when gh is installed but not authenticated", async () => {
    const m = machine({ ghAuth: fail("You are not logged into any GitHub hosts") });

    const report = await runPreflight(depsFor(m));

    expect(report.ok).toBe(false);
    expect(check(report, "gh").ok).toBe(false);
    expect(check(report, "gh").detail).toMatch(/gh auth login/);
  });

  // BP-373. The check said `authenticated (/opt/homebrew/bin/gh)` while gh's active account was one
  // with no write access to the repository, so the panel was green and the clone step failed with
  // GitHub's own 403 two steps later. The identity that pushes is worth as much as the identity
  // that writes the code, and the claude check has always named that one.
  it("names the github account it is authenticated as", async () => {
    const m = machine({ ghAuth: ok(TWO_GH_ACCOUNTS) });

    const report = await runPreflight(depsFor(m));

    expect(check(report, "gh").ok).toBe(true);
    expect(check(report, "gh").detail).toContain("other-account");
    expect(report.githubAccount).toBe("other-account");
    expect(report.githubPinned).toBe(false);
  });

  it("lists every account gh knows, so the app can offer them without parsing this itself", async () => {
    const m = machine({ ghAuth: ok(TWO_GH_ACCOUNTS) });

    const report = await runPreflight(depsFor(m));

    expect(report.githubAccounts).toEqual([
      { login: "other-account", active: true },
      { login: "owner", active: false },
    ]);
  });

  it("says a machine with several accounts uses whichever is active until one is pinned", async () => {
    const m = machine({ ghAuth: ok(TWO_GH_ACCOUNTS) });

    const report = await runPreflight(depsFor(m));

    expect(check(report, "gh").detail).toMatch(/pin/i);
  });

  it("reports the pinned account rather than gh's active one", async () => {
    const m = machine({ ghAuth: ok(TWO_GH_ACCOUNTS) });

    const report = await runPreflight(depsFor(m, { pinnedGithubAccount: "owner" }));

    expect(check(report, "gh").ok).toBe(true);
    expect(report.githubAccount).toBe("owner");
    expect(report.githubPinned).toBe(true);
    // Both names, because the difference between them is the whole answer to "why is it pushing as
    // somebody else" — and it is invisible from either name alone
    expect(check(report, "gh").detail).toContain("owner");
    expect(check(report, "gh").detail).toContain("other-account");
  });

  // Deciding a machine is broken on a text parse would turn any change to gh's status output into a
  // red row on a worker that is perfectly fine. `auth token --user` answers the actual question by
  // name, with an exit code, so the pin survives an output shape this parser has never seen.
  it("verifies the pin against gh itself, not against the status text it parsed", async () => {
    const m = machine({ ghAuth: ok("some future format nobody has parsed") });

    const report = await runPreflight(depsFor(m, { pinnedGithubAccount: "owner" }));

    expect(check(report, "gh").ok).toBe(true);
    expect(report.githubAccount).toBe("owner");
    expect(m.calls).toContainEqual([
      "/opt/homebrew/bin/gh",
      "auth",
      "token",
      "--user",
      "owner",
    ]);
  });

  // The token is the means, never the message: a preflight report travels to the server on the
  // heartbeat and is rendered in the fleet console.
  it("puts no token in the report it hands back", async () => {
    const m = machine({ ghAuth: ok(TWO_GH_ACCOUNTS), ghToken: ok("gho_a_real_looking_token") });

    const report = await runPreflight(depsFor(m, { pinnedGithubAccount: "owner" }));

    expect(JSON.stringify(report)).not.toContain("gho_");
  });

  // Refused here, where the fix is one click away, rather than at push time — which is 30 minutes
  // of agent work later, and reads as a repository permission problem.
  it("fails when the pinned account is one gh has no session for", async () => {
    const m = machine({ ghAuth: ok(TWO_GH_ACCOUNTS), ghToken: fail("no such user") });

    const report = await runPreflight(depsFor(m, { pinnedGithubAccount: "someone-else" }));

    expect(report.ok).toBe(false);
    expect(check(report, "gh").ok).toBe(false);
    expect(check(report, "gh").detail).toContain("someone-else");
    expect(check(report, "gh").detail).toMatch(/gh auth login/);
  });

  // Both found by running this against a real machine under a launchd-shaped PATH, and neither was
  // visible to the stubs before that.
  it("verifies each binary on the repaired PATH, not the one the worker was started with", async () => {
    // npm's shebang is `env node`, so asking it for its version on launchd's PATH reports a
    // perfectly good npm as broken
    const m = machine();

    await runPreflight(depsFor(m));

    expect(m.ranWith.npm).toContain("/Users/someone/.nvm/versions/node/v22.22.1/bin");
  });

  it("carries the worker's own node, since npm cannot start without it", async () => {
    const m = machine();

    const report = await runPreflight(depsFor(m));

    expect(report.paths.node).toBe(NODE);
  });

  // zsh reads .zprofile on login but .zshrc only when interactive, so a PATH entry added there —
  // ~/.local/bin, where claude installs itself — is invisible to `zsh -lc`
  it("finds a tool the login shell cannot see but which is on disk anyway", async () => {
    const m = machine({
      has: ["git", "npm", "gh"],
      onDiskOnly: { claude: "/Users/someone/.local/bin/claude" },
    });

    const report = await runPreflight(depsFor(m));

    expect(report.paths.claude).toBe("/Users/someone/.local/bin/claude");
    expect(check(report, "claude").ok).toBe(true);
  });

  it("still fails a tool that is neither on the shell's PATH nor anywhere conventional", async () => {
    const m = machine({ has: ["git", "npm", "claude"] });

    const report = await runPreflight(depsFor(m));

    expect(check(report, "gh").ok).toBe(false);
  });

  it("falls back to a shell that exists when the environment names none", async () => {
    const m = machine();

    await runPreflight(depsFor(m, { env: { PATH: "/usr/bin" } as typeof env }));

    expect(m.calls[0][0]).toBe("/bin/sh");
  });
});

describe("pathWithTools", () => {
  it("prepends the directories the tools were actually found in", () => {
    const result = pathWithTools({ git: "/opt/homebrew/bin/git", claude: "/Users/me/.local/bin/claude" }, "/usr/bin:/bin");

    expect(result).toBe("/opt/homebrew/bin:/Users/me/.local/bin:/usr/bin:/bin");
  });

  it("does not duplicate a directory the PATH already has", () => {
    const result = pathWithTools({ git: "/usr/bin/git" }, "/usr/bin:/bin");

    expect(result).toBe("/usr/bin:/bin");
  });

  it("lists each directory once even when several tools share it", () => {
    const result = pathWithTools(
      { git: "/opt/homebrew/bin/git", npm: "/opt/homebrew/bin/npm" },
      "/usr/bin"
    );

    expect(result).toBe("/opt/homebrew/bin:/usr/bin");
  });

  it("ignores tools that were never resolved", () => {
    const result = pathWithTools({ git: "" }, "/usr/bin");

    expect(result).toBe("/usr/bin");
  });
});

describe("checkRepo", () => {
  const pkg = (scripts: Record<string, string>) => JSON.stringify({ scripts });

  it("passes a repository with a lockfile and both scripts", () => {
    const checks = checkRepo(
      (path) => (path.endsWith("package-lock.json") ? "{}" : pkg({ build: "next build", test: "vitest run" })),
      "/repo"
    );

    expect(checks.filter((c) => !c.ok)).toEqual([]);
  });

  it("fails without a lockfile, because the build gate runs npm ci unconditionally", () => {
    const checks = checkRepo(
      (path) => (path.endsWith("package-lock.json") ? null : pkg({ build: "x", test: "y" })),
      "/repo"
    );

    const lock = checks.find((c) => c.name.includes("package-lock"));
    expect(lock?.ok).toBe(false);
    expect(lock?.detail).toMatch(/npm ci/);
  });

  it("fails a repository with no build or test script", () => {
    const checks = checkRepo((path) => (path.endsWith("package-lock.json") ? "{}" : pkg({})), "/repo");

    expect(checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(["build script", "test script"]);
  });

  it("does not throw on a package.json that is not valid JSON", () => {
    const checks = checkRepo((path) => (path.endsWith("package-lock.json") ? "{}" : "not json {"), "/repo");

    expect(checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(["build script", "test script"]);
  });

  describe("the Node the gates would run on", () => {
    const withEngines = (node?: unknown) => (path: string) =>
      path.endsWith("package-lock.json") ? "{}" : JSON.stringify({ scripts: { build: "x", test: "y" }, ...(node === undefined ? {} : { engines: { node } }) });
    const gates22 = { version: "22.22.1", path: "/nvm/22/bin/node" };

    it("fails a checkout that needs a newer Node than the gates would have, naming both and the path", () => {
      const check = checkRepo(withEngines(">=26"), "/repo", gates22).find((c) => c.name === "node");

      expect(check?.ok).toBe(false);
      expect(check?.detail).toBe(
        "/repo needs Node >=26, and the node the gates would run on is 22.22.1 (/nvm/22/bin/node); put a Node that satisfies it first on the worker's PATH"
      );
    });

    it("passes when the gates' node satisfies the range", () => {
      const check = checkRepo(withEngines(">=26"), "/repo", { version: "26.8.1", path: "/opt/homebrew/bin/node" }).find((c) => c.name === "node");

      expect(check?.ok).toBe(true);
    });

    it("adds no check when the checkout names no Node, or when the gates' node was not looked up", () => {
      expect(checkRepo(withEngines(), "/repo", gates22).map((c) => c.name)).not.toContain("node");
      expect(checkRepo(withEngines(">=26"), "/repo").map((c) => c.name)).not.toContain("node");
      expect(checkRepo(withEngines(42), "/repo", gates22).map((c) => c.name)).not.toContain("node");
    });

    it("does not refuse a node newer than the range names, and says so", () => {
      const check = checkRepo(withEngines("^18 || ^20"), "/repo", { version: "26.8.1", path: "/opt/homebrew/bin/node" }).find((c) => c.name === "node");

      expect(check?.ok).toBe(true);
      expect(check?.detail).toMatch(/newer than/);
    });

    it("does not block on a range it cannot read, and says so", () => {
      const check = checkRepo(withEngines("1.2.3 - 2.3.4"), "/repo", gates22).find((c) => c.name === "node");

      expect(check?.ok).toBe(true);
      expect(check?.detail).toMatch(/cannot read/);
    });

    it("does not block when no node was found on the gates' PATH, and says so", () => {
      const check = checkRepo(withEngines(">=26"), "/repo", null).find((c) => c.name === "node");

      expect(check?.ok).toBe(true);
      expect(check?.detail).toMatch(/no node that answers --version/);
    });
  });

  it("names the repository in the failure, since a worker can serve several", () => {
    const checks = checkRepo(() => null, "/Users/me/checkouts/thing");

    expect(checks.every((c) => c.detail.includes("/Users/me/checkouts/thing"))).toBe(true);
  });
});

/**
 * BP-349. The sandbox check is the one preflight row that cannot be answered by asking a binary its
 * version: it is only true if a write outside the allowed directory actually fails. So the stubbed
 * runner is not enough on its own here — one of these runs the real thing.
 */
describe("the sandbox check", () => {
  it("passes on this machine, driving the real sandbox rather than a stub", async () => {
    const m = machine();
    // The probe is the only call that must not be stubbed; everything else still is.
    const real = createRunner();
    const runner: Runner = {
      run: (command, args, opts) =>
        command === SANDBOX_COMMAND ? real.run(command, args, opts) : m.runner.run(command, args, opts),
    };

    const report = await runPreflight({ ...depsFor(m), runner });

    expect(check(report, "sandbox")).toMatchObject({ ok: true });
  }, 45_000);

  // A runner that lets the probe's write through is what a machine with no working sandbox looks
  // like from here — whatever the profile said, and whatever the platform claims.
  it("fails when the probe's write outside lands anyway", async () => {
    const m = machine();
    const runner: Runner = {
      run: async (command, args, opts) => {
        if (!isSandboxProbe(command, args)) return m.runner.run(command, args, opts);
        // Both writes land: the probe really ran — so this is not the "never ran" row below — and
        // the sandbox let it out.
        writeFileSync(args[args.length - 1], "ran");
        writeFileSync(args[args.length - 2], "escaped");
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      },
    };

    const report = await runPreflight({ ...depsFor(m), runner });

    const row = check(report, "sandbox");
    expect(row.ok).toBe(false);
    expect(row.detail).toMatch(/did not stop a write outside/);
    expect(report.ok).toBe(false);
  });

  // BP-807: a launch through LaunchServices runs outside the profile, so an `open` the sandbox let
  // through is a machine that does not confine, whatever the write half said.
  it("fails when the probe's open was accepted", async () => {
    const m = machine();
    const runner: Runner = {
      run: async (command, args, opts) => {
        if (!isSandboxProbe(command, args)) return m.runner.run(command, args, opts);
        writeFileSync(args[args.length - 1], "ran");
        writeFileSync(args[args.length - 3], "0");
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      },
    };

    const report = await runPreflight({ ...depsFor(m), runner });

    const row = check(report, "sandbox");
    expect(row.ok).toBe(false);
    expect(row.detail).toMatch(/did not stop a program launched through open/);
    expect(report.ok).toBe(false);
  });

  it("fails when the launched program wrote outside, even if open said it failed", async () => {
    const m = machine();
    const runner: Runner = {
      run: async (command, args, opts) => {
        if (!isSandboxProbe(command, args)) return m.runner.run(command, args, opts);
        writeFileSync(args[args.length - 1], "ran");
        writeFileSync(args[args.length - 3], "1");
        writeFileSync(join(dirname(args[args.length - 4]), "launched.txt"), "launched");
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      },
    };

    const report = await runPreflight({ ...depsFor(m), runner });

    const row = check(report, "sandbox");
    expect(row.ok).toBe(false);
    expect(row.detail).toMatch(/did not stop a program launched through open/);
  });

  it("fails when the probe's open never answered, rather than reading as confined", async () => {
    const m = machine();
    const runner: Runner = {
      run: async (command, args, opts) => {
        if (!isSandboxProbe(command, args)) return m.runner.run(command, args, opts);
        writeFileSync(args[args.length - 1], "ran");
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      },
    };

    const report = await runPreflight({ ...depsFor(m), runner });

    const row = check(report, "sandbox");
    expect(row.ok).toBe(false);
    expect(row.detail).toMatch(/launch through open never answered/);
  });

  it("says the probe's open timed out when that is why it never answered", async () => {
    const m = machine();
    const runner: Runner = {
      run: async (command, args, opts) => {
        if (!isSandboxProbe(command, args)) return m.runner.run(command, args, opts);
        writeFileSync(args[args.length - 1], "ran");
        return { code: -1, stdout: "", stderr: "", timedOut: true };
      },
    };

    const report = await runPreflight({ ...depsFor(m), runner });

    expect(check(report, "sandbox").detail).toMatch(/never answered; it timed out after \d+ms/);
  });

  // The hole this row was opened with: `createRunner` settles a spawn that never happened as
  // `{code:-1}` rather than throwing, so every way the probe can fail to execute leaves the file it
  // was told not to write absent — which read exactly like a sandbox that worked.
  it("fails when the probe never ran at all, rather than reading as confined", async () => {
    const m = machine();
    const runner: Runner = {
      run: async (command, args, opts) =>
        command === SANDBOX_COMMAND
          ? { code: -1, stdout: "", stderr: "Error: spawn sandbox-exec ENOENT", timedOut: false }
          : m.runner.run(command, args, opts),
    };

    const report = await runPreflight({ ...depsFor(m), runner });

    const row = check(report, "sandbox");
    expect(row.ok).toBe(false);
    expect(row.detail).toMatch(/never ran/);
    // and enough to diagnose it without opening a terminal on that machine
    expect(row.detail).toContain("ENOENT");
    expect(report.ok).toBe(false);
  });

  it("fails when the probe was confined but what it started could not be reaped", async () => {
    const m = machine();
    const runner: Runner = {
      run: async (command, args, opts) => {
        if (!isSandboxProbe(command, args)) return m.runner.run(command, args, opts);
        writeFileSync(args[args.length - 1], "ran");
        return { code: 0, stdout: "", stderr: "", timedOut: false, machineFault: "a process a confined step started may still be running: cannot kill process 42" };
      },
    };

    const report = await runPreflight({ ...depsFor(m), runner });

    expect(check(report, "sandbox")).toMatchObject({ ok: false, detail: "a process a confined step started may still be running: cannot kill process 42" });
    expect(report.ok).toBe(false);
  });

  it("fails when the probe times out, and says that is what happened", async () => {
    const m = machine();
    const runner: Runner = {
      run: async (command, args, opts) =>
        command === SANDBOX_COMMAND
          ? { code: -1, stdout: "", stderr: "", timedOut: true }
          : m.runner.run(command, args, opts),
    };

    const report = await runPreflight({ ...depsFor(m), runner });

    const row = check(report, "sandbox");
    expect(row.ok).toBe(false);
    expect(row.detail).toMatch(/timed out/);
  });

  it("fails on a machine there is no sandbox for, rather than reporting nothing", async () => {
    const m = machine();
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });

    try {
      const report = await runPreflight(depsFor(m));

      expect(check(report, "sandbox")).toMatchObject({ ok: false, detail: UNCONFINED_REASON });
      expect(report.ok).toBe(false);
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  });

  // The operator's risk acceptance is a green row that says what was accepted, not a hidden one:
  // it is the only place a machine running the agent unconfined announces itself.
  it("says so, and stays green, once the operator has accepted the risk", async () => {
    const m = machine();

    const report = await runPreflight(
      depsFor(m, { env: { ...env, [UNCONFINED_ESCAPE_HATCH]: "1" } })
    );

    const row = check(report, "sandbox");
    expect(row.ok).toBe(true);
    // The field the fleet screen hangs the whole amber line on: green without it is a row that
    // says "ready" and nothing else (BP-606 review)
    expect(row.warn).toBe(true);
    expect(row.detail).toContain(UNCONFINED_ESCAPE_HATCH);
    expect(row.detail).toMatch(/nothing confining its writes/);
  });

  // The control for the line above: an ordinary pass must not carry it, or every machine on the
  // fleet screen wears the warning and it stops meaning anything.
  it("leaves warn off on a machine that really does confine the agent", async () => {
    const m = machine();

    const report = await runPreflight(depsFor(m, { env }));

    const row = check(report, "sandbox");
    expect(row.ok).toBe(true);
    expect(row.warn).toBeFalsy();
  });

  // A throw building the probe used to escape sandboxCheck entirely, and under `--preflight` that
  // is a stack trace on stdout where the menubar app expects a JSON report — a red row becoming no
  // output. mkdtemp into a directory that cannot be made is the reachable form of it.
  it("reports a red row rather than throwing when it cannot even set the probe up", async () => {
    const m = machine();
    const tmp = process.env.TMPDIR;
    process.env.TMPDIR = "/cp-349-no-such-directory";

    try {
      const report = await runPreflight(depsFor(m));

      const row = check(report, "sandbox");
      expect(row.ok).toBe(false);
      expect(row.detail).toMatch(/could not be tested/);
    } finally {
      if (tmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmp;
    }
  });

  // Nothing is left behind on a machine that boots a hundred times
  it("removes the directory it probed in", async () => {
    const m = machine();
    const probed: string[] = [];
    const real = createRunner();
    const runner: Runner = {
      run: (command, args, opts) => {
        if (command === SANDBOX_COMMAND) probed.push(opts.cwd);
        return command === SANDBOX_COMMAND
          ? real.run(command, args, opts)
          : m.runner.run(command, args, opts);
      },
    };

    await runPreflight({ ...depsFor(m), runner });

    expect(probed.length).toBeGreaterThan(0);
    expect(probed.filter((dir) => existsSync(dir))).toEqual([]);
  }, 45_000);
});

// BP-1309. What a CLI answers outside the sandbox says nothing of whether a step can start it
describe.skipIf(process.platform !== "darwin")("whether each CLI starts inside the sandbox", () => {
  const asked = (m: ReturnType<typeof machine>) => m.calls.filter(([command, ...args]) => isStartProbe(command, args)).map((argv) => argv[argv.length - 2]);
  const HAS = ["git", "npm", "claude", "gh", "codex"];

  it("asks it of both", async () => {
    const m = machine({ has: HAS });

    await runPreflight(depsFor(m));

    expect(asked(m).map((path) => path.split("/").pop())).toEqual(["claude", "codex"]);
  });

  // A claude found off the PATH puts its folder there for every step, and may need it to start
  it("asks it with the PATH a step will have", async () => {
    const m = machine({ has: ["git", "npm", "gh"], onDiskOnly: { claude: "/Users/someone/.local/bin/claude" } });
    const paths: (string | undefined)[] = [];
    const runner: Runner = { run: (command, args, opts) => (isStartProbe(command, args) && paths.push(opts.env?.PATH), m.runner.run(command, args, opts)) };

    await runPreflight({ ...depsFor(m), runner });

    expect(paths).toEqual([expect.stringContaining("/Users/someone/.local/bin")]);
  });

  it("asks a signed-out claude to sign in first", async () => {
    const m = machine({ claudeAuth: ok(JSON.stringify({ loggedIn: false })) });

    await runPreflight(depsFor(m));

    expect(asked(m)).toEqual([]);
  });

  it("asks nothing where the operator accepted running unconfined", async () => {
    const m = machine({ has: HAS });

    await runPreflight(depsFor(m, { env: { ...env, [UNCONFINED_ESCAPE_HATCH]: "1" } }));

    expect(asked(m)).toEqual([]);
  });
});

// BP-779. A run on a pinned machine used to commit as whatever the global git config named — a
// work identity in a personal repository — and nothing said so before the pull request did.
describe("the identity commits are authored as", () => {
  it("names the pinned account and its noreply address", async () => {
    const m = machine({ ghAuth: ok(TWO_GH_ACCOUNTS) });
    const report = await runPreflight(depsFor(m, { pinnedGithubAccount: "owner" }));

    const row = check(report, "commit identity");
    expect(row.ok).toBe(true);
    expect(row.warn).toBeFalsy();
    expect(row.detail).toBe(
      "commits are authored as Some One <42+someone@users.noreply.github.com>, the pinned account owner"
    );
    const asked = m.envs.gh;
    expect(asked?.GH_TOKEN).toBe("gho_a_token");
  });

  it("prefers a name and address set in github.json", async () => {
    const m = machine({ ghAuth: ok(TWO_GH_ACCOUNTS) });
    const report = await runPreflight(
      depsFor(m, {
        pinnedGithubAccount: "owner",
        configuredCommitIdentity: { name: "Owner", email: "owner@example.org" },
      })
    );

    expect(check(report, "commit identity").detail).toBe(
      "commits are authored as Owner <owner@example.org>, set in github.json"
    );
  });

  it("says a machine with no pin commits as its own git config", async () => {
    const report = await runPreflight(depsFor(machine()));

    const row = check(report, "commit identity");
    expect(row.ok).toBe(true);
    expect(row.detail).toMatch(/^commits are authored as Machine Person <machine@example\.com>, from this machine's git config unless a checkout's own sets another/);
  });

  it("warns when GitHub will not say who the pinned account is", async () => {
    const m = machine({ ghAuth: ok(TWO_GH_ACCOUNTS), ghUser: fail("HTTP 401") });
    const report = await runPreflight(depsFor(m, { pinnedGithubAccount: "owner" }));

    const row = check(report, "commit identity");
    expect(row.ok).toBe(true);
    expect(row.warn).toBe(true);
    expect(row.detail).toMatch(/Machine Person <machine@example\.com>, .* GitHub would not say who owner is$/);
  });

  it("says a pinned account gh holds no token for, rather than blaming GitHub", async () => {
    const m = machine({ ghAuth: ok(TWO_GH_ACCOUNTS), ghToken: fail("no token") });
    const report = await runPreflight(depsFor(m, { pinnedGithubAccount: "owner" }));

    expect(check(report, "commit identity").detail).toMatch(/gh has no token for owner$/);
  });

  // Review of BP-779: a failure here held Connect back in the app for a machine whose checkouts
  // name their own identity, which is exactly what a run commits as
  it("warns, and does not fail, a machine whose own git config names nobody", async () => {
    const m = machine({ gitIdent: fail("Author identity unknown") });
    const report = await runPreflight(depsFor(m));

    expect(check(report, "commit identity")).toMatchObject({ ok: true, warn: true });
    expect(check(report, "commit identity").detail).toContain("names nobody to commit as (Author identity unknown)");
    expect(report.ok).toBe(true);
  });
});

// BP-804: the Build gate refuses a cache that is a symlink, which reads as a machine fault at the
// first Build gate unless it is said here first
// BP-1164
describe("commandGatesRow", () => {
  const REPO = "/Users/someone/Projects/FNV";
  const failed = (name: string, detail = `${REPO} has no ${name}`) => ({ name, ok: false, detail });

  it("says once, by the checkout's name, which npm files are missing", () => {
    const row = commandGatesRow("FNV", REPO, [failed("package-lock.json"), failed("build script"), failed("test script")]);

    expect(row).toEqual({
      name: "FNV checkout",
      ok: true,
      warn: true,
      detail: "no package-lock.json, build script or test script. A task whose agent has a build or test gate is not claimed here",
    });
  });

  it("names the working directory the npm files were looked for in", () => {
    expect(commandGatesRow("MP", "/w/MP", [failed("build script")], "apps/web").detail).toMatch(/^no build script in apps\/web\. /);
  });

  it("keeps any other reason whole, with the checkout's name in place of its path", () => {
    const row = commandGatesRow("FNV", REPO, [
      failed("test script"),
      failed("node", `${REPO}/apps/web needs Node >=26, and the node the gates would run on is 22.22.1 (/nvm/22/bin/node)`),
    ]);

    expect(row.detail).toBe(
      "no test script; FNV/apps/web needs Node >=26, and the node the gates would run on is 22.22.1 (/nvm/22/bin/node). A task whose agent has a build or test gate is not claimed here"
    );
    expect(row.detail).not.toContain("/Users/someone");
  });
});

describe("checkRepo with a working directory", () => {
  const files = (present: Record<string, string>) => (path: string) => present[path] ?? null;
  const manifest = JSON.stringify({ scripts: { build: "tsc", test: "vitest" } });

  it("reads the scripts there and takes the root's lockfile, as `npm ci` does for a workspace member", () => {
    const root = JSON.stringify({ workspaces: ["apps/*"] });
    const checks = checkRepo(files({ "/r/package-lock.json": "{}", "/r/package.json": root, "/r/apps/web/package.json": manifest }), "/r", undefined, "apps/web");

    expect(checks.every((check) => check.ok)).toBe(true);
  });

  it("does not take the root's lockfile for a directory that is no workspace member, where `npm ci` fails", () => {
    const plain = checkRepo(files({ "/r/package-lock.json": "{}", "/r/package.json": "{}", "/r/frontend/package.json": manifest }), "/r", undefined, "frontend");
    const member = checkRepo(
      files({ "/r/package-lock.json": "{}", "/r/package.json": JSON.stringify({ workspaces: ["frontend"] }), "/r/frontend/package.json": manifest }),
      "/r",
      undefined,
      "frontend"
    );

    expect(plain.find((check) => check.name === "package-lock.json")).toMatchObject({ ok: false, detail: expect.stringContaining("/r/frontend has no package-lock.json") });
    expect(member.find((check) => check.name === "package-lock.json")?.ok).toBe(true);
  });

  it("still fails when neither place has a lockfile, or the scripts are only at the root", () => {
    const noLock = checkRepo(files({ "/r/apps/web/package.json": manifest }), "/r", undefined, "apps/web");
    const rootOnly = checkRepo(files({ "/r/package-lock.json": "{}", "/r/package.json": manifest }), "/r", undefined, "apps/web");

    expect(noLock.find((check) => check.name === "package-lock.json")?.ok).toBe(false);
    expect(rootOnly.find((check) => check.name === "build script")?.ok).toBe(false);
  });
});

describe("what a project's own gate commands need of the machine", () => {
  const onThisMachine = process.env.PATH ?? "";

  it("names each program once and resolves it on the worker's PATH", () => {
    const checks = checkGateCommands({ installCommand: "sh a", buildCommand: "sh b", testCommand: "no-such-tool-bp985 c", workingDirectory: "" }, onThisMachine);

    expect(checks.map((check) => [check.name, check.ok])).toEqual([
      ["gate program sh", true],
      ["gate program no-such-tool-bp985", false],
    ]);
  });

  it("cannot name a row after anything the server reads as the machine's own", () => {
    const [row] = checkGateCommands({ installCommand: "", buildCommand: "", testCommand: "sandbox run", workingDirectory: "" }, "");

    expect(row.name).not.toBe(SANDBOX_CHECK);
    expect(row.ok).toBe(false);
  });

  it("leaves a program in the checkout to the gate, since no checkout exists yet", () => {
    expect(checkGateCommands({ installCommand: "", buildCommand: "./gradlew build", testCommand: "", workingDirectory: "" }, "")).toEqual([]);
  });
});

describe("npmCacheCheck", () => {
  function inScratch(test: (dir: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), "bp804-cache-"));
    try {
      test(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("refuses a CP_NPM_CACHE that is a symlink", () =>
    inScratch((dir) => {
      mkdirSync(join(dir, "real"));
      symlinkSync(join(dir, "real"), join(dir, "cache"));

      const check = npmCacheCheck({ CP_NPM_CACHE: join(dir, "cache") });

      expect(check.ok).toBe(false);
      expect(check.detail).toMatch(/^point CP_NPM_CACHE at a real directory/);
      expect(check.detail).toContain("is a symlink");
    }));

  it("passes a real directory, and one not created yet", () =>
    inScratch((dir) => {
      mkdirSync(join(dir, "cache"));

      expect(npmCacheCheck({ CP_NPM_CACHE: join(dir, "cache") }).ok).toBe(true);
      expect(npmCacheCheck({ CP_NPM_CACHE: join(dir, "later") }).ok).toBe(true);
    }));

  it("says nothing against it where the operator runs unconfined", () =>
    inScratch((dir) => {
      symlinkSync(dir, join(dir, "cache"));

      expect(npmCacheCheck({ CP_NPM_CACHE: join(dir, "cache"), [UNCONFINED_ESCAPE_HATCH]: "1" }).ok).toBe(true);
    }));
});

// BP-987. Codex is optional: nothing about it fails a machine, and what it says decides which tasks
// the machine is offered
describe("preflight and the Codex CLI", () => {
  const check = (report: Awaited<ReturnType<typeof runPreflight>>) => report.checks.find((c) => c.name === "codex")!;
  const HAS = ["git", "npm", "claude", "gh", "codex"];

  it("says a machine without it takes no task that runs on it, and stays green", async () => {
    const report = await runPreflight(depsFor(machine()));

    expect(check(report)).toMatchObject({ ok: true, detail: expect.stringMatching(/not installed.*no task whose agent runs on Codex/) });
    expect(report.ok).toBe(true);
    expect(report.agents).toEqual(["claude"]);
    expect(report.paths.codex).toBeUndefined();
  });

  it("offers Codex when it is installed and signed in, with the path it will be spawned by", async () => {
    const report = await runPreflight(depsFor(machine({ has: HAS })));

    expect(check(report)).toMatchObject({ ok: true, detail: expect.stringContaining("Logged in using ChatGPT") });
    expect(report.agents).toEqual(["claude", "codex"]);
    expect(report.paths.codex).toBe("/opt/homebrew/bin/codex");
  });

  it("does not offer it when it is installed but not signed in, and says how to fix that, without failing the machine", async () => {
    const report = await runPreflight(depsFor(machine({ has: HAS, codexLogin: fail("Not logged in") })));

    expect(check(report)).toMatchObject({ ok: true, warn: true, detail: expect.stringMatching(/not signed in.*codex login/) });
    expect(report.ok).toBe(true);
    expect(report.agents).toEqual(["claude"]);
    expect(report.paths.codex).toBeUndefined();
  });

  it("does not offer it when it will not run at all", async () => {
    const report = await runPreflight(depsFor(machine({ has: HAS, versions: { codex: fail("dyld: Library not loaded") } })));

    expect(check(report)).toMatchObject({ ok: true, warn: true, detail: expect.stringContaining("will not run") });
    expect(report.agents).toEqual(["claude"]);
  });

  it("names Codex alone when Claude Code cannot be used, which is a machine that claims nothing anyway", async () => {
    const report = await runPreflight(depsFor(machine({ has: HAS, claudeAuth: ok(JSON.stringify({ loggedIn: false })) })));

    expect(report.ok).toBe(false);
    expect(report.agents).toEqual(["codex"]);
  });

  it("looks for the login where a run will copy it from, so a CODEX_HOME the worker is started with counts", async () => {
    const m = machine({ has: HAS });

    await runPreflight(depsFor(m, { env: { ...env, CODEX_HOME: "/Users/someone/.codex-work" } }));

    expect(m.envs.codex?.CODEX_HOME).toBe("/Users/someone/.codex-work");
  });

  it("does not name a Codex home when the worker was started with none", async () => {
    const m = machine({ has: HAS });

    await runPreflight(depsFor(m));

    expect(m.envs.codex).not.toHaveProperty("CODEX_HOME");
  });
});

// BP-1125. What a machine with Codex says about a claude it cannot run: it still works, on Codex alone
describe("asReported", () => {
  const signedOut = { name: "claude", ok: false, stopsClaims: true, detail: CLAUDE_SIGNED_OUT };
  const sandbox = { name: SANDBOX_CHECK, ok: false, detail: "no seatbelt" };

  it("turns a failing claude row into a warning naming what the machine will not take, while Codex can run", () => {
    expect(asReported([signedOut, sandbox], true)).toEqual([
      { name: "claude", ok: true, warn: true, detail: `${CLAUDE_SIGNED_OUT}; this machine takes no task whose agent runs on Claude Code` },
      sandbox,
    ]);
  });

  it("leaves every row as it is while Codex cannot run, and a passing claude row either way", () => {
    const missing = { name: "claude", ok: false, stopsClaims: true, detail: CLAUDE_MISSING };
    const signedIn = { name: "claude", ok: true, detail: "signed in as someone@example.com" };
    expect(asReported([missing, sandbox], false)).toEqual([missing, sandbox]);
    expect(asReported([signedIn], true)).toEqual([signedIn]);
  });
});
