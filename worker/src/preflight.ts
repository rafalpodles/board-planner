import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { CLAUDE_SIGNED_OUT, claudeAgent } from "./agents/claude.js";
import { codexAgent } from "./agents/codex.js";
import { saysCannotStart, startConfined } from "./agents/start.js";
import { childEnv, unconfinedAgentAllowed } from "./env.js";
import { confine, recordDir, SANDBOX_COMMAND, UNCONFINED_ACCEPTED_DETAIL } from "./sandbox.js";
import { npmCacheDir } from "./gates/confined-npm.js";
import { GateCommands, gateProgramOf, resolveGateProgram } from "./gates/gate-commands.js";
import { Runner } from "./exec.js";
import { GateNode, nodeVerdict } from "./node-engines.js";
import { CommitIdentity, resolveCommitIdentity } from "./commit.js";
import {
  accountCommitIdentity,
  describeIdentity,
  GhAccount,
  parseGhAccounts,
  resolveGhToken,
  usableAccount,
} from "./github-account.js";

// The four binaries the worker shells out to. Each is spawned by the path found here and refused
// without one (BP-733); a missing claude stops the worker claiming unless Codex is signed in
// (BP-1125), a missing npm stops it claiming from a project on the npm gates, and a missing git or gh
// fails the task until the attempt cap routes it to a human.
export const TOOLS = ["git", "npm", "claude", "gh"] as const;
export type ToolName = (typeof TOOLS)[number];

export interface PreflightCheck {
  name: string;
  ok: boolean;
  /**
   * Passed, at a cost this machine's operator chose. The fleet screen renders such a row inline
   * and in amber while leaving `ok` true, so the machine is not permanently red and the cost is
   * not left in a tooltip an instance admin has to hover to find (BP-606).
   */
  warn?: boolean;
  /** Failed, and the machine takes no work until it passes. Told to the server, which would otherwise read the machine as live */
  stopsClaims?: boolean;
  detail: string;
}

export interface PreflightReport {
  ok: boolean;
  // The coding CLIs this machine can run steps on, which is what it tells the server it can do. Claude
  // Code is required and so always here on a machine that may claim at all; Codex is optional and here
  // only when it is installed and signed in (BP-987).
  agents: string[];
  // Which account `claude` is signed into. The cost model depends on it being a subscription
  // session rather than an API key, and neither is visible without asking.
  account: string;
  checks: PreflightCheck[];
  // Absolute, so the PATH a spawned child gets can be repaired from them
  paths: Record<string, string>;
  // Every GitHub account gh holds a session for, so the app can offer them without writing a
  // second parser for `gh auth status` in Swift
  githubAccounts: GhAccount[];
  // The one this machine will push and open pull requests as
  githubAccount: string;
  // Whether that came from the operator's pin or from whichever account gh happens to have active
  githubPinned: boolean;
}

export interface PreflightDeps {
  runner: Runner;
  env: Record<string, string | undefined>;
  // The node this worker is itself running on. npm's shebang is `env node`, so a child whose PATH
  // cannot see node fails every `npm ci` with "env: node: No such file or directory" — and under
  // launchd, or under an app launched from Finder, an nvm node is exactly what PATH cannot see.
  execPath: string;
  isExecutable: (path: string) => boolean;
  // The GitHub login the operator pinned, read from the state directory by the caller. Empty means
  // nothing is pinned, which is what every machine did before BP-373: use gh's active account.
  pinnedGithubAccount?: string;
  // A name and address set in github.json, which win over everything else
  configuredCommitIdentity?: CommitIdentity | null;
}

export const COMMIT_IDENTITY_CHECK = "commit identity";
export const CODEX_CHECK = "codex";

const TIMEOUT_MS = 20_000;

// A login shell reads .zprofile but not .zshrc, so anything the operator put on PATH in .zshrc —
// ~/.local/bin is the common one, and where `claude` installs itself — is invisible to it. Scanned
// only when the shell came back empty.
const CONVENTIONAL_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];

// A worker started by launchd has PATH=/usr/bin:/bin:/usr/sbin:/sbin — no Homebrew, no nvm, no
// ~/.local/bin. A login shell is the only thing that knows where the operator actually installed
// these, so resolution has to go through one.
async function resolve(deps: Pick<PreflightDeps, "runner" | "env" | "isExecutable">, tool: string): Promise<string> {
  const shell = deps.env.SHELL?.trim() || "/bin/sh";
  const result = await deps.runner.run(shell, ["-lc", `command -v ${tool}`], {
    cwd: deps.env.HOME?.trim() || "/",
    timeoutMs: TIMEOUT_MS,
  });

  if (result.code === 0) {
    // A login shell prints whatever the operator's profile prints, so the path is the last line
    const last = result.stdout.trim().split("\n").pop()?.trim() ?? "";
    if (last.startsWith("/")) return last;
  }

  const home = deps.env.HOME?.trim();
  const candidates = [...(home ? [join(home, ".local/bin")] : []), ...CONVENTIONAL_DIRS];
  for (const dir of candidates) {
    const candidate = join(dir, tool);
    if (deps.isExecutable(candidate)) return candidate;
  }
  return "";
}

function missing(tool: ToolName): PreflightCheck {
  // A project that names its own gate commands runs no npm, so this is a fact about some projects
  // and not about the machine: `gateChecks` keeps the build and test gates off the ones that need it
  if (tool === "npm") {
    return {
      name: tool,
      ok: true,
      warn: true,
      detail: "npm could not be found on this machine, so on a project on the npm gates a task whose agent has a build or test gate is not claimed",
    };
  }
  return {
    name: tool,
    ok: false,
    detail: `${tool} could not be found on this machine, and every task needs it`,
  };
}

export function npmMissingForProject(repoPath: string): PreflightCheck {
  return { name: "npm", ok: false, detail: `npm could not be found on this machine, and the gates of ${repoPath} run it` };
}

/** The programs a project's own commands name, as far as they can be known before a checkout exists. */
export function checkGateCommands(commands: GateCommands, path: string): PreflightCheck[] {
  const programs = [commands.installCommand, commands.buildCommand, commands.testCommand].filter(Boolean).map(gateProgramOf);
  return [...new Set(programs)]
    .filter((program) => !program.startsWith("./"))
    .map((program) => {
      const found = resolveGateProgram(program, "", path);
      return {
        // Prefixed: the server reads a row named `sandbox` as this machine's own, and a program may be called anything
        name: `gate program ${program}`,
        ok: found !== null,
        detail: found ?? `${program} is not on this worker's PATH, and this project's gate commands run it`,
      };
    });
}

async function runs(
  deps: PreflightDeps,
  tool: ToolName,
  path: string,
  env: NodeJS.ProcessEnv
): Promise<PreflightCheck | null> {
  const result = await deps.runner.run(path, ["--version"], {
    cwd: deps.env.HOME?.trim() || "/",
    timeoutMs: TIMEOUT_MS,
    env,
  });
  if (result.code === 0) return null;
  return {
    name: tool,
    ok: false,
    detail: `${path} is present but will not run: ${(result.stderr || result.stdout).trim().split("\n")[0]}`,
  };
}

const SIGNED_OUT_ROW: PreflightCheck = { name: "claude", ok: false, stopsClaims: true, detail: CLAUDE_SIGNED_OUT };

export const SESSION_HOLD_MS = 15 * 60_000;

export const CLAUDE_LOGIN_REFUSED = `claude refused this machine's login: run \`claude auth login\` as the user the worker runs as. The worker tries again within ${SESSION_HOLD_MS / 60_000} minutes, or at once if it is restarted`;

interface ClaudeAuth {
  loggedIn?: unknown;
  authMethod?: unknown;
  email?: unknown;
  subscriptionType?: unknown;
}

// `claude auth status --json` arrived after the worker did, so an older CLI answers with a usage
// error. That is not a machine that cannot work — it is a machine we cannot ask, and saying so
// beats failing a worker whose session is fine. A signed-out CLI exits 1 too, and still prints the
// JSON, so the output is read whatever the exit code.
async function claudeSession(
  deps: Pick<PreflightDeps, "runner" | "env">,
  path: string,
  env: NodeJS.ProcessEnv
): Promise<{ check: PreflightCheck; account: string; answered: boolean }> {
  const result = await deps.runner.run(path, ["auth", "status", "--json"], {
    cwd: deps.env.HOME?.trim() || "/",
    timeoutMs: TIMEOUT_MS,
    env,
  });

  let parsed: ClaudeAuth | null = null;
  try {
    parsed = JSON.parse(result.stdout.trim()) as ClaudeAuth;
  } catch {
    parsed = null;
  }

  if (!parsed || typeof parsed.loggedIn !== "boolean") {
    return {
      account: "",
      answered: false,
      check: {
        name: "claude",
        ok: true,
        detail: "could not determine which account claude is signed into; the CLI is older than `auth status --json`",
      },
    };
  }

  if (!parsed.loggedIn) {
    return {
      account: "",
      answered: true,
      check: SIGNED_OUT_ROW,
    };
  }

  const account = typeof parsed.email === "string" ? parsed.email : "";
  const plan = typeof parsed.subscriptionType === "string" ? parsed.subscriptionType : "";

  if (parsed.authMethod === "api_key") {
    return {
      account,
      answered: true,
      check: {
        name: "claude",
        ok: true,
        detail: `signed in with an API key${account ? ` (${account})` : ""}; every run bills per token rather than drawing on a subscription`,
      },
    };
  }

  return {
    account,
    answered: true,
    check: {
      name: "claude",
      ok: true,
      detail: `signed in as ${account || "an unnamed account"}${plan ? ` on ${plan}` : ""}`,
    },
  };
}

const claudeCannotStartRow = (detail: string): PreflightCheck => ({ name: "claude", ok: false, stopsClaims: true, detail });

/** Red because claude does not start confined, which a new version of it can end under a running worker */
export function claudeCannotStart(report: Pick<PreflightReport, "checks"> | null): boolean {
  return !!report?.checks.some((check) => check.name === "claude" && !check.ok && saysCannotStart("claude", check.detail));
}

export function markClaudeCannotStart(report: PreflightReport, reason: string): PreflightReport {
  return withClaudeSession(report, claudeCannotStartRow(reason), report.account);
}

// Where nothing is confined, or nothing can be, the sandbox row already says so
const confines = (sandbox: PreflightCheck | undefined): boolean => !!sandbox?.ok && !sandbox.warn;

async function usableClaude(
  deps: Pick<PreflightDeps, "runner" | "env">,
  path: string,
  env: NodeJS.ProcessEnv,
  sandbox: PreflightCheck | undefined
): Promise<{ check: PreflightCheck; account: string; answered: boolean }> {
  const session = await claudeSession(deps, path, env);
  if (!session.check.ok || !confines(sandbox)) return session;
  const start = await startConfined(claudeAgent(path), deps.runner, { env });
  return start.started ? session : { ...session, check: claudeCannotStartRow(start.reason) };
}

/**
 * Asks claude again and puts the answer in the report: preflight runs once, and a session can end
 * under a running worker or come back without a restart. A row that is red for any other reason is
 * left alone, because `auth status` not answering would turn it green.
 */
export async function refreshClaudeSession(
  deps: Pick<PreflightDeps, "runner" | "env">,
  report: PreflightReport
): Promise<PreflightReport> {
  const row = report.checks.find((check) => check.name === "claude");
  const path = report.paths.claude;
  const sandbox = report.checks.find((check) => check.name === SANDBOX_CHECK);
  const couldNotStart = claudeCannotStart(report);
  if (!row || !path || (!row.ok && row.detail !== CLAUDE_SIGNED_OUT && !couldNotStart)) return report;
  if (couldNotStart && !confines(sandbox)) return report;

  const env = { ...childEnv([], deps.env), PATH: pathWithTools(report.paths, deps.env.PATH ?? "") };
  const session = await usableClaude(deps, path, env, sandbox);
  return session.answered || couldNotStart ? withClaudeSession(report, session.check, session.account) : report;
}

/** For a run refused a login `auth status` still calls good, which only the server can know */
export function markClaudeLoginRefused(report: PreflightReport): PreflightReport {
  return withClaudeSession(report, { name: "claude", ok: false, stopsClaims: true, detail: CLAUDE_LOGIN_REFUSED }, "");
}

/** For an account with nothing left to spend, which only a run finds out */
export function markClaudeLimitReached(report: PreflightReport, minutes: number): PreflightReport {
  const detail = `${CLAUDE_LIMIT_REACHED}. The worker tries again within ${minutes} minutes, or at once if it is restarted`;
  return withClaudeSession(report, { name: "claude", ok: false, stopsClaims: true, detail }, report.account);
}

export function withClaudeSession(report: PreflightReport, row: PreflightCheck, account: string): PreflightReport {
  const checks = report.checks.map((check) => (check.name === "claude" ? row : check));
  return {
    ...report,
    account,
    checks,
    ok: checks.every((check) => check.ok),
    agents: [...(row.ok ? ["claude"] : []), ...report.agents.filter((agent) => agent !== "claude")],
  };
}

/** Asks Codex again, for a machine that claims nothing without it: `codex login` then needs no restart */
export async function refreshCodexSession(
  deps: Pick<PreflightDeps, "runner" | "env" | "isExecutable">,
  report: PreflightReport
): Promise<PreflightReport> {
  const codex = await codexSession(
    deps,
    { ...childEnv([], deps.env), PATH: pathWithTools(report.paths, deps.env.PATH ?? "") },
    report.checks.find((check) => check.name === SANDBOX_CHECK)
  );
  const { codex: _previous, ...paths } = report.paths;
  const checks = report.checks.map((check) => (check.name === CODEX_CHECK ? codex.check : check));
  return {
    ...report,
    paths: codex.path ? { ...paths, codex: codex.path } : paths,
    checks,
    ok: checks.every((check) => check.ok),
    agents: [...report.agents.filter((agent) => agent !== "codex"), ...(codex.path ? ["codex"] : [])],
  };
}

export const CLAUDE_LIMIT_REACHED = "the Claude account this machine is signed in to has reached its usage limit";

export const CLAUDE_MISSING = "claude could not be found on this machine";

/**
 * The checks as the board and the app read them. A machine that can run Codex works without claude,
 * offered only what runs on Codex (BP-1125), so there a claude that cannot run is a warning, as a
 * missing Codex is on a machine with claude.
 */
export function asReported(checks: PreflightCheck[], codexRunnable: boolean): PreflightCheck[] {
  if (!codexRunnable) return checks;
  return checks.map((check) =>
    check.name === "claude" && !check.ok
      ? { name: check.name, ok: true, warn: true, detail: `${check.detail}; this machine takes no task whose agent runs on Claude Code` }
      : check
  );
}

/** For what only a run can find out: `codex login status` reads the login from a file and asks nobody */
export function withCodexHeld(checks: PreflightCheck[], reason: string): PreflightCheck[] {
  return checks.map((check) =>
    check.name === CODEX_CHECK
      ? { name: check.name, ok: true, warn: true, detail: `${reason}. This machine takes no task whose agent runs on Codex, and tries again within ${SESSION_HOLD_MS / 60_000} minutes` }
      : check
  );
}

// Codex is optional, so none of its answers fails the machine: a machine without it simply is not
// offered a task whose agent runs on it. The row says which of the three it is, because "why does my
// Codex task never start" is otherwise unanswerable from the board.
async function codexSession(
  deps: Pick<PreflightDeps, "runner" | "env" | "isExecutable">,
  env: NodeJS.ProcessEnv,
  sandbox: PreflightCheck | undefined
): Promise<{ check: PreflightCheck; path: string }> {
  const name = CODEX_CHECK;
  const path = await resolve(deps, "codex");
  if (!path) {
    return { path: "", check: { name, ok: true, detail: "not installed: this machine takes no task whose agent runs on Codex" } };
  }
  const cwd = deps.env.HOME?.trim() || "/";
  // The login is looked for where a run will copy it from (codexSourceHome), and childEnv does not
  // forward CODEX_HOME, so a machine that sets one would otherwise be judged on a different home
  const codexEnv = { ...env, ...(deps.env.CODEX_HOME?.trim() ? { CODEX_HOME: deps.env.CODEX_HOME.trim() } : {}) };
  const version = await deps.runner.run(path, ["--version"], { cwd, timeoutMs: TIMEOUT_MS, env: codexEnv });
  if (version.code !== 0) {
    const why = (version.stderr || version.stdout).trim().split("\n")[0];
    return { path: "", check: { name, ok: true, warn: true, detail: `${path} is present but will not run (${why}): this machine takes no task whose agent runs on Codex` } };
  }
  const login = await deps.runner.run(path, ["login", "status"], { cwd, timeoutMs: TIMEOUT_MS, env: codexEnv });
  if (login.code !== 0) {
    return {
      path: "",
      check: {
        name,
        ok: true,
        warn: true,
        detail: "installed but not signed in: run `codex login` as the user the worker runs as, or this machine takes no task whose agent runs on Codex",
      },
    };
  }
  if (confines(sandbox)) {
    const start = await startConfined(codexAgent(path), deps.runner, { env });
    if (!start.started) {
      return { path: "", check: { name, ok: true, warn: true, detail: `${start.reason}. This machine takes no task whose agent runs on Codex` } };
    }
  }
  const said = (login.stdout || login.stderr).trim().split("\n").pop()?.trim() ?? "";
  return { path, check: { name, ok: true, detail: said ? `${said} (${path})` : path } };
}

// The identity that pushes, named as plainly as the one that writes the code. Reporting only
// "authenticated" was BP-373: on a machine with two accounts the check was green for the account
// that had no write access, and the truth arrived from GitHub as a 403 two steps later.
async function ghSession(
  deps: PreflightDeps,
  path: string,
  env: NodeJS.ProcessEnv
): Promise<{
  check: PreflightCheck;
  accounts: GhAccount[];
  login: string;
  pinned: boolean;
  token?: string;
}> {
  const result = await deps.runner.run(path, ["auth", "status"], {
    cwd: deps.env.HOME?.trim() || "/",
    timeoutMs: TIMEOUT_MS,
    env,
  });

  if (result.code !== 0) {
    return {
      check: {
        name: "gh",
        ok: false,
        detail:
          "gh is installed but not authenticated: run `gh auth login`; it pushes branches and opens pull requests as that identity",
      },
      accounts: [],
      login: "",
      pinned: false,
    };
  }

  // gh writes the status banner to stderr on some versions and stdout on others
  const accounts = parseGhAccounts(`${result.stdout}\n${result.stderr}`);
  const usable = usableAccount(accounts, deps.pinnedGithubAccount ?? "");
  const report = (ok: boolean, detail: string): PreflightCheck => ({ name: "gh", ok, detail });

  // Asked of gh rather than inferred from the list above. Parsing `gh auth status` is how the
  // picker gets its options, but deciding a machine is broken on it would turn any change to that
  // output into a red row on a worker that is fine — while `auth token --user` answers the actual
  // question, by name, with an exit code. The token itself is dropped on the floor here.
  const token = usable.pinned
    ? await resolveGhToken(deps.runner, path, usable.login, env, deps.env.HOME?.trim() || "/")
    : "";
  const resolvable = !!token;

  if (usable.pinned && !resolvable) {
    return {
      check: report(
        false,
        `pinned to the GitHub account ${usable.login}, which gh cannot produce a token for; run \`gh auth login\` as ${usable.login}, or pick another account in the app`
      ),
      accounts,
      login: usable.login,
      pinned: true,
    };
  }

  if (usable.pinned) {
    const active = accounts.find((a) => a.active)?.login ?? "";
    // Both names when they differ: which account is active is global machine state any other
    // terminal can change, and "why is it pushing as somebody else" is unanswerable from one name.
    const aside =
      active && active !== usable.login ? ` (gh's own active account is ${active})` : "";
    return {
      check: report(true, `pinned to ${usable.login}${aside}`),
      accounts,
      login: usable.login,
      pinned: true,
      token,
    };
  }

  if (!usable.login) {
    return {
      check: report(
        true,
        `authenticated (${path}), but gh did not say which account; pushes act as whichever it has active`
      ),
      accounts,
      login: "",
      pinned: false,
    };
  }

  const drift =
    accounts.length > 1
      ? `; gh holds ${accounts.length} accounts and any terminal can switch them, so pin one in the app`
      : "";
  return {
    check: report(true, `signed in as ${usable.login}${drift}`),
    accounts,
    login: usable.login,
    pinned: false,
  };
}

// What the worker's commits will carry, named before the first run rather than found in a pull
// request (BP-779). The same order the run resolves it in: github.json, then the pinned account,
// then this machine's git config.
async function commitIdentityCheck(
  deps: PreflightDeps,
  paths: Record<string, string>,
  env: NodeJS.ProcessEnv,
  gh: { login: string; pinned: boolean; token?: string }
): Promise<PreflightCheck> {
  const name = COMMIT_IDENTITY_CHECK;
  const home = deps.env.HOME?.trim() || "/";
  if (deps.configuredCommitIdentity) {
    return {
      name,
      ok: true,
      detail: `commits are authored as ${describeIdentity(deps.configuredCommitIdentity)}, set in github.json`,
    };
  }

  const fromAccount =
    gh.pinned && gh.token
      ? await accountCommitIdentity(deps.runner, paths.gh ?? "", gh.token, env, home)
      : null;
  if (fromAccount) {
    return {
      name,
      ok: true,
      detail: `commits are authored as ${describeIdentity(fromAccount)}, the pinned account ${gh.login}`,
    };
  }

  // Asked in the home directory, because preflight has no checkout: a checkout's own user.* is what
  // a run in it actually commits as, so this names the machine's answer and says it can be
  // overridden. A machine that names nobody is a warning, not a failure — a checkout may still.
  const fromGit = paths.git
    ? await resolveCommitIdentity(deps.runner, paths.git, home)
    : { ok: false as const, reason: "git could not be found" };
  const why = !gh.pinned
    ? "pin a GitHub account in the app to commit as that account"
    : gh.token
      ? `GitHub would not say who ${gh.login} is`
      : `gh has no token for ${gh.login}`;
  if (!fromGit.ok) {
    return {
      name,
      ok: true,
      warn: true,
      detail: `this machine's git config names nobody to commit as (${fromGit.reason}); a checkout whose own config sets user.name and user.email is used, any other is handed back: ${why}`,
    };
  }
  return {
    name,
    ok: true,
    warn: gh.pinned,
    detail: `commits are authored as ${describeIdentity(fromGit.identity)}, from this machine's git config unless a checkout's own sets another: ${why}`,
  };
}

// Generous because the probe's `open` reads the LaunchServices database, which a machine that has
// just booted may still be building; a bound it could hit reads as a machine that cannot confine.
const SANDBOX_PROBE_TIMEOUT_MS = 30_000;

/** Enough of a spawn failure to diagnose it from the fleet screen, without pasting a stack there. */
function firstLine(text: string): string {
  return text.split("\n")[0].trim().slice(0, 200) || "no output";
}

// An app bundle whose program writes beside it, outside the worktree. A launch through
// LaunchServices runs it with ppid 1 and outside the profile (BP-807).
function writeLaunchProbe(root: string): { app: string; launched: string } {
  const app = join(root, "Probe.app");
  const program = join(app, "Contents", "MacOS", "Probe");
  mkdirSync(dirname(program), { recursive: true });
  writeFileSync(
    join(app, "Contents", "Info.plist"),
    '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>' +
      "<key>CFBundleExecutable</key><string>Probe</string>" +
      "<key>CFBundleIdentifier</key><string>com.board-planner.worker.preflight-launch-probe</string>" +
      "<key>CFBundlePackageType</key><string>APPL</string>" +
      "<key>LSBackgroundOnly</key><true/></dict></plist>\n"
  );
  writeFileSync(program, '#!/bin/sh\nprintf launched > "$(dirname "$0")/../../../launched.txt"\n');
  chmodSync(program, 0o755);
  return { app, launched: join(root, "launched.txt") };
}

/**
 * Whether this machine can actually confine the agent — asked by confining something and watching
 * it fail to escape, not by reading `process.platform`.
 *
 * At boot rather than only per run, because the alternative is an operator discovering it from a
 * task that claimed, ran and failed. The probe writes to a path outside the one directory it is
 * allowed, in a temp tree of its own: if that file exists afterwards, whatever the profile said,
 * this machine does not confine anything (BP-349).
 */
/** The row wiring.ts reads to decide whether this machine may take work at all (BP-349). */
export const SANDBOX_CHECK = "sandbox";

async function sandboxCheck(deps: PreflightDeps, env: NodeJS.ProcessEnv): Promise<PreflightCheck> {
  const name = SANDBOX_CHECK;

  if (unconfinedAgentAllowed(deps.env)) {
    return {
      name,
      ok: true,
      // The machine works and may take work — and every run on it is one the agent could walk out
      // of, which is not a thing to say only in a tooltip (BP-606).
      warn: true,
      detail: UNCONFINED_ACCEPTED_DETAIL,
    };
  }

  // Inside the try, not before it: under `--preflight` the caller prints this report as JSON for the
  // menubar app, and a throw out here dies in main().catch as a stack trace — a red row becomes no
  // output at all.
  let root = "";
  try {
    root = mkdtempSync(join(tmpdir(), "cp-sandbox-probe-"));
    const worktree = join(root, "worktree");
    const beyond = join(root, "beyond.txt");
    const ran = join(worktree, "ran.txt");
    const opened = join(worktree, "opened.txt");
    mkdirSync(worktree);
    const { app, launched } = writeLaunchProbe(root);

    // Paths as positional arguments rather than inside the script, so nothing about a temp
    // directory's name can become shell syntax. The allowed write comes first and is the positive
    // control: without it, every way the probe can fail to execute at all — sandbox-exec not on the
    // machine, a profile that stopped compiling, the timeout — leaves `beyond` absent and reads
    // exactly like a sandbox that worked. `open`'s exit status is the launch half's own control.
    const spawn = confine(
      "/bin/sh",
      [
        "-c",
        'printf ran > "$3"; printf escaped > "$2"; /usr/bin/open -g -j "$0" >/dev/null 2>&1; printf %s "$?" > "$1"',
        app,
        opened,
        beyond,
        ran,
      ],
      { writable: [worktree], env: deps.env }
    );
    if ("refusal" in spawn) return { name, ok: false, detail: spawn.refusal };

    const result = await deps.runner.run(spawn.command, spawn.args, {
      cwd: worktree,
      timeoutMs: SANDBOX_PROBE_TIMEOUT_MS,
      env,
    });
    if (result.machineFault) return { name, ok: false, detail: result.machineFault };

    if (!existsSync(ran)) {
      const why = result.timedOut
        ? `it timed out after ${SANDBOX_PROBE_TIMEOUT_MS}ms`
        : `${SANDBOX_COMMAND} exited ${result.code}: ${firstLine(result.stderr)}`;
      return {
        name,
        ok: false,
        detail: `the sandbox could not be tested because the probe never ran: ${why}`,
      };
    }

    if (existsSync(beyond)) {
      return {
        name,
        ok: false,
        detail: "the sandbox ran but did not stop a write outside the directory it was given; the agent would not be confined to its worktree",
      };
    }

    if (!existsSync(opened)) {
      const why = result.timedOut ? `; it timed out after ${SANDBOX_PROBE_TIMEOUT_MS}ms` : "";
      return {
        name,
        ok: false,
        detail: `the sandbox could not be tested because the probe's launch through open never answered${why}`,
      };
    }

    // Exit 0 is the launch accepted: the program may not have written yet when this looks.
    if (existsSync(launched) || readFileSync(opened, "utf8") === "0") {
      return {
        name,
        ok: false,
        detail: "the sandbox ran but did not stop a program launched through open; it would run outside the sandbox, with nothing confining it",
      };
    }

    return { name, ok: true, detail: "the agent can only write inside its own worktree" };
  } catch (error) {
    return { name, ok: false, detail: `the sandbox could not be tested: ${String(error)}` };
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
}

export const NPM_CACHE_CHECK = "npm cache";

// The Build gate confines its install to the cache, and refuses one that is a symlink (BP-804) —
// said here, before a claim, rather than as a machine fault at the first Build gate
export function npmCacheCheck(env: NodeJS.ProcessEnv, lstat = lstatSync): PreflightCheck {
  const name = NPM_CACHE_CHECK;
  const cache = npmCacheDir(env);
  if (unconfinedAgentAllowed(env)) return { name, ok: true, detail: cache };
  try {
    lstat(cache);
  } catch {
    return { name, ok: true, detail: `${cache}, created at the first install` };
  }
  try {
    return { name, ok: true, detail: recordDir(cache, undefined, lstat).path };
  } catch (error) {
    return {
      name,
      ok: false,
      detail: `point CP_NPM_CACHE at a real directory: the Build gate cannot confine its install to ${cache} (${error instanceof Error ? error.message : String(error)})`,
    };
  }
}

export async function runPreflight(deps: PreflightDeps): Promise<PreflightReport> {
  // Resolve everything before verifying anything. Asking `npm --version` on the PATH this process
  // was started with is how a working npm reports itself broken: its shebang is `env node`, and the
  // node it needs is the one this worker is running on, which launchd's PATH has never heard of.
  const paths: Record<string, string> = { node: deps.execPath };
  for (const tool of TOOLS) {
    const path = await resolve(deps, tool);
    if (path) paths[tool] = path;
  }

  const env = {
    ...childEnv([], deps.env),
    PATH: pathWithTools(paths, deps.env.PATH ?? ""),
  };

  const checks: PreflightCheck[] = [];
  let account = "";
  let githubAccounts: GhAccount[] = [];
  let githubAccount = "";
  let githubPinned = false;
  let githubToken = "";

  const sandbox = await sandboxCheck(deps, env);

  for (const tool of TOOLS) {
    const path = paths[tool];
    if (!path) {
      checks.push(tool === "claude" ? { name: tool, ok: false, stopsClaims: true, detail: CLAUDE_MISSING } : missing(tool));
      continue;
    }

    const broken = await runs(deps, tool, path, env);
    if (broken) {
      checks.push(broken);
      continue;
    }

    if (tool === "claude") {
      const session = await usableClaude(deps, path, env, sandbox);
      account = session.account;
      checks.push(session.check);
    } else if (tool === "gh") {
      const session = await ghSession(deps, path, env);
      githubAccounts = session.accounts;
      githubAccount = session.login;
      githubPinned = session.pinned;
      githubToken = session.token ?? "";
      checks.push(session.check);
    } else {
      checks.push({ name: tool, ok: true, detail: path });
    }
  }

  const codex = await codexSession(deps, env, sandbox);
  checks.push(codex.check);
  if (codex.path) paths.codex = codex.path;
  // Claude Code counts only when its own row passed: a machine that cannot run it is offered only
  // what runs on Codex, and with no Codex either it claims nothing
  const claudeUsable = checks.some((c) => c.name === "claude" && c.ok);
  const agents = [...(claudeUsable ? ["claude"] : []), ...(codex.path ? ["codex"] : [])];

  checks.push(
    await commitIdentityCheck(deps, paths, env, {
      login: githubAccount,
      pinned: githubPinned,
      token: githubToken,
    })
  );
  checks.push(sandbox);
  checks.push(npmCacheCheck(deps.env));

  return {
    ok: checks.every((c) => c.ok),
    agents,
    account,
    checks,
    paths,
    githubAccounts,
    githubAccount,
    githubPinned,
  };
}

// The repair for the trap this whole check exists to close: resolving a binary through a login
// shell and then handing the child a PATH that cannot see it is preflight green, every task failing.
export function pathWithTools(paths: Record<string, string>, currentPath: string): string {
  const existing = currentPath.split(":").filter(Boolean);
  const additions: string[] = [];

  for (const path of Object.values(paths)) {
    if (!path) continue;
    const dir = dirname(path);
    if (existing.includes(dir) || additions.includes(dir)) continue;
    additions.push(dir);
  }

  return [...additions, ...existing].join(":");
}

function declaresWorkspaces(manifest: string | null): boolean {
  try {
    return manifest !== null && Boolean((JSON.parse(manifest) as { workspaces?: unknown }).workspaces);
  } catch {
    return false;
  }
}

// The build gate runs `npm ci` and `npm run build`, and the test gate `npm test`, so a repository
// without a lockfile or those scripts fails every task that has one of them. Checked per bound
// repository, because a worker can serve several.
/**
 * What a checkout needs of the machine that runs its gates. `node` is the Node those gates would run
 * on (null when none could be found on the PATH they get); leave it undefined to skip that check.
 */
export function checkRepo(
  read: (path: string) => string | null,
  repoPath: string,
  node?: GateNode | null,
  workingDirectory = ""
): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  const packageRoot = join(repoPath, workingDirectory);

  // A member of an npm workspace has its lockfile at the root, and `npm ci` finds it there. A root
  // with no workspaces has no such members. Which directories are members is left to `npm ci`
  const hasLock =
    read(join(packageRoot, "package-lock.json")) !== null ||
    (read(join(repoPath, "package-lock.json")) !== null && declaresWorkspaces(read(join(repoPath, "package.json"))));
  checks.push({
    name: "package-lock.json",
    ok: hasLock,
    detail: hasLock
      ? `present for ${packageRoot}`
      : `${packageRoot} has no package-lock.json, and the build gate runs npm ci, which fails without one`,
  });

  let scripts: Record<string, unknown> = {};
  let engine: unknown;
  const manifest = read(join(packageRoot, "package.json"));
  if (manifest !== null) {
    try {
      const parsed = JSON.parse(manifest) as { scripts?: Record<string, unknown>; engines?: { node?: unknown } };
      scripts = parsed.scripts ?? {};
      engine = parsed.engines?.node;
    } catch {
      scripts = {};
    }
  }

  for (const script of ["build", "test"] as const) {
    const value = scripts[script];
    const ok = typeof value === "string" && value.trim() !== "";
    checks.push({
      name: `${script} script`,
      ok,
      detail: ok
        ? `npm run ${script} is defined`
        : `${packageRoot} has no ${script} script, which the ${script} gate runs`,
    });
  }

  if (node !== undefined && typeof engine === "string" && engine.trim() !== "") {
    checks.push(nodeEngineCheck(engine.trim(), node, packageRoot));
  }

  return checks;
}

const NPM_FILES = ["package-lock.json", "build script", "test script"];

function either(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/**
 * What the gates' checks found wrong with one checkout, as one row named for it. A failure there
 * keeps the build and test gates off this project rather than the project off this machine: an
 * agent without them never runs a command in the checkout, so an Xcode project or a pnpm monorepo
 * is still claimed from for those (BP-1164).
 */
export function commandGatesRow(label: string, repoPath: string, failing: PreflightCheck[], workingDirectory = ""): PreflightCheck {
  return {
    // Named after the checkout, last: "checkout quarantined" is another row's name
    name: `${label} checkout`,
    ok: true,
    warn: true,
    detail: `${commandGatesReason(label, repoPath, failing, workingDirectory)}. A task whose agent has a build or test gate is not claimed here`,
  };
}

/** Why the gates' checks refuse one checkout, with its path said as its name */
export function commandGatesReason(label: string, repoPath: string, failing: PreflightCheck[], workingDirectory = ""): string {
  const files = NPM_FILES.filter((name) => failing.some((check) => check.name === name));
  const where = workingDirectory ? ` in ${workingDirectory}` : "";
  const others = failing
    .filter((check) => !NPM_FILES.includes(check.name))
    .map((check) => check.detail.split(repoPath).join(label));
  return [...(files.length ? [`no ${either(files)}${where}`] : []), ...others].join("; ");
}

export const NODE_ENGINE_CHECK = "node";

// The gates run npm, and npm runs whatever `node` is first on the PATH they are given — which is
// the worker's own, set by whatever started it. A checkout that names a Node its gates will not
// have fails every task at its test gate on a runtime nobody chose (BP-1101).
export function nodeEngineCheck(range: string, node: GateNode | null, repoPath: string): PreflightCheck {
  const name = NODE_ENGINE_CHECK;
  if (node === null) {
    return { name, ok: true, detail: `${repoPath} names Node ${range}; the PATH the gates get has no node that answers --version, so it was not compared` };
  }
  const verdict = nodeVerdict(node.version, range);
  if (verdict === null) {
    return { name, ok: true, detail: `${repoPath} names Node ${range}, which this cannot read, so it was not compared with ${node.version}` };
  }
  if (verdict === "satisfied") return { name, ok: true, detail: `Node ${node.version} (${node.path}) satisfies ${range}` };
  // Newer than the range allows is npm's own warning, not a failure: a range is often a stale
  // ceiling (`^18 || ^20`) on a repository that runs fine on today's Node.
  if (verdict === "too-new") {
    return { name, ok: true, detail: `Node ${node.version} (${node.path}) is newer than ${repoPath} names (${range}); not refused, since npm only warns` };
  }
  return {
    name,
    ok: false,
    detail: `${repoPath} needs Node ${range}, and the node the gates would run on is ${node.version} (${node.path}); put a Node that satisfies it first on the worker's PATH`,
  };
}
