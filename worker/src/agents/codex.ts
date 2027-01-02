import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv, codexSourceHome } from "../env.js";
import { CommandResult, Runner } from "../exec.js";
import { runDirectoryPrefix, sweepRunDirectories } from "../run-directories.js";
import { parseStream, StreamEvent } from "../stream.js";
import { ExecutionResult, RunOutcome } from "../types.js";
import { AgentRun, CodingAgent, EditCall, ReviewCall, Verdict } from "./agent.js";
import { everySkillOff } from "./codex-skills.js";
import { isExecutionResult, isRecord, isVerdict } from "./shapes.js";

/**
 * Codex CLI (`codex exec`), measured on 0.162.1 with a real ChatGPT login, under this worker's own
 * sandbox profile (BP-987). What those runs showed, and what this adapter does about it:
 *
 * - Its own `--sandbox` modes are not the boundary: `workspace-write` let a write to a temp
 *   directory through, and no second seatbelt profile stacks inside ours, so under our confinement
 *   it runs with `--dangerously-bypass-approvals-and-sandbox` and the kernel profile is the only
 *   wall. A write outside the worktree, to `~/.codex` and to `~` was refused by it.
 * - It writes all over its own home (sessions, sqlite, logs). So a run gets a home of its own, with a
 *   copy of `auth.json` and nothing else, and the profile lets it write there and in the worktree.
 *   The operator's `~/.codex/config.toml`, where a hook or an MCP server would run on the next
 *   invocation, is refused to the kernel. The copy is readable by the run, as the original is:
 *   the profile confines writes and leaves reads alone.
 * - It reads and edits through a shell (`zsh -lc`), and that shell has the network. A Codex step is
 *   therefore not the Claude step with another name: Claude is given no shell and no network at
 *   all. The operator accepted that for Codex (BP-987); the docs say it in these words.
 * - Its default tool set reaches past the sandbox: `web__run` runs on OpenAI's side, and there are
 *   plugins, a browser, computer use, sub-agents and image generation. Switched off below.
 * - A read-only step, and the reviewer, have no tool list to leave the write tools out of, so they
 *   are made read-only by confinement: the worktree is not writable to them (worktreeWritable).
 * - `AGENTS.override.md` and `AGENTS.md` are loaded as instructions from the checkout; the reviewer
 *   is told to load none (`project_doc_max_bytes=0`).
 * - Skills in `.agents/skills` and `.codex/skills` are listed in the prompt, and a `$name` anywhere in
 *   it, a diff included, loads that skill's whole text. `skills.include_instructions=false` takes away
 *   the list and not the second, so the reviewer's checkout loses both folders as well (BP-1297,
 *   measured on 0.167.0). A setting the CLI does not know is ignored, and the run goes on.
 * - A step keeps the folders, which its task may be about, and every skill Codex would find there is
 *   switched off by its path: it loads only one it found and that is on, whatever in a prompt names it.
 *   The worker hands the base commit's skills over itself (BP-1261, measured on 0.167.0).
 * - A refresh token works once. A run that renewed its copy of the login would leave the operator's
 *   own dead, so the copy carries none and the worker renews the login before the run, outside the
 *   sandbox (BP-1095, measured on 0.167.0 with a made-up login against a local stand-in server).
 * - The wording of a usage limit is 0.167.0's, seen with that same stand-in and read in its source,
 *   not yet with a real limit.
 */

const NO_SKILLS_LISTED = ["skills.include_instructions=false", "skills.bundled.enabled=false"];
const REVIEWER_TAKES_NO_INSTRUCTIONS = ["project_doc_max_bytes=0", ...NO_SKILLS_LISTED];

const settings = (values: string[]): string[] => values.flatMap((value) => ["-c", value]);

// Every feature `codex features list` reports as stable and on that is a capability beyond a shell,
// the patch tool and image viewing
const OFF_FEATURES = [
  "apps",
  "browser_use",
  "computer_use",
  "hooks",
  "image_generation",
  "in_app_browser",
  "multi_agent",
  "plugins",
  "skill_search",
  "remote_plugin",
  "plugin_sharing",
  "tool_suggest",
  "sleep_tool",
  "memories",
];

const MAX_ERROR_CHARS = 500;

// What an account or workspace with nothing left to spend is told; a plain 429 is worded otherwise
const USAGE_LIMIT = /^(?:You[’']ve hit your usage limit\b|Your workspace is out of credits\b|You hit your spend cap\b|Quota exceeded\b)/;

const LOGIN_NOT_RENEWED = /^(?:Your access token could not be refreshed\b|Failed to refresh token:)/;

export const CODEX_LOGIN_NOT_RENEWED =
  "codex could not renew its login on this machine: if that goes on, run `codex login` as the user the worker runs as";

export const CODEX_LIMIT_REACHED = "the Codex account this machine is signed in to has reached its usage limit";

export const CODEX_LOGIN_RAN_OUT =
  "codex's login ran out during the run: it is renewed before the next one, and nobody has to sign in";

export const CODEX_LOGIN_BEING_RENEWED = "codex is still renewing its login on this machine: the next run starts once it has";

// Under the 10 s the menubar app gives a stopping worker, which has to hand its task back in them
const RENEWAL_WAIT_MS = 8_000;

// Over the two requests of 45 s each the CLI allows itself: one killed after the server has answered
// loses the new refresh token, and the old one is spent
const RENEWAL_TIMEOUT_MS = 100_000;

// Asks no model, and the CLI first renews a token that has expired or does within five minutes. It runs
// outside the sandbox, so every argument is fixed and nothing of the task reaches it.
export const CODEX_RENEWAL_ARGS: readonly string[] = ["debug", "models"];

interface CodexItem {
  type?: unknown;
  text?: unknown;
  command?: unknown;
  id?: unknown;
  status?: unknown;
  changes?: unknown;
}

function itemOf(event: StreamEvent): CodexItem | undefined {
  const item = (event as { item?: unknown }).item;
  return isRecord(item) ? (item as CodexItem) : undefined;
}

// The shell wrapper Codex puts around every command is the same for all of them
function innerCommand(command: string): string {
  const wrapped = /^\S*sh -lc (['"])([\s\S]*)\1$/.exec(command.trim());
  return wrapped ? wrapped[2] : command;
}

/** The files of an applied patch, as the calls and answers Claude Code would have written them with. */
function writtenFiles({ id, status, changes }: CodexItem): StreamEvent[] {
  if (status !== "completed" || !Array.isArray(changes)) return [];
  const paths = changes.flatMap((change) => (isRecord(change) && typeof change.path === "string" ? [change.path] : []));
  const ids = paths.map((_path, index) => `${String(id)}-${index}`);
  return [
    { type: "assistant", message: { role: "assistant", content: paths.map((path, index) => ({ type: "tool_use", id: ids[index], name: "Write", input: { file_path: path } })) } },
    { type: "user", message: { role: "user", content: ids.map((tool_use_id) => ({ type: "tool_result", tool_use_id })) } },
  ];
}

function toTelemetry(event: StreamEvent): StreamEvent[] {
  if (event.type === "turn.completed") return [{ type: "result" }];
  if (event.type === "item.completed") {
    const done = itemOf(event);
    return done?.type === "file_change" ? writtenFiles(done) : [];
  }
  if (event.type !== "item.started") return [];
  const item = itemOf(event);
  if (!item || typeof item.type !== "string" || item.type === "agent_message" || item.type === "error") return [];
  const input = item.type === "command_execution" && typeof item.command === "string" ? { command: innerCommand(item.command) } : {};
  return [{ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: item.type === "command_execution" ? "Bash" : item.type, input }] } }];
}

function finalMessage(events: StreamEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event.type !== "item.completed") continue;
    const item = itemOf(event);
    if (item?.type === "agent_message" && typeof item.text === "string") return item.text;
  }
  return undefined;
}

function failureOf(events: StreamEvent[]): string | undefined {
  const failed = events.find((event) => event.type === "turn.failed");
  if (!failed) return undefined;
  const error = (failed as { error?: unknown }).error;
  const message = isRecord(error) && typeof error.message === "string" ? error.message : "the turn failed";
  return message.slice(0, MAX_ERROR_CHARS);
}

// Any item but an error is the model's work: the login was good when the run began
function modelWorked(events: StreamEvent[]): boolean {
  return events.some((event) => {
    const type = itemOf(event)?.type;
    return typeof type === "string" && type !== "error";
  });
}

function loginWithoutRefreshToken(source: string): string {
  const raw = readFileSync(source, "utf8");
  let login: unknown;
  try {
    login = JSON.parse(raw);
  } catch {
    // The parser's own message quotes the file
    throw new Error(`${source} is not valid JSON`);
  }
  // Blank rather than gone: the CLI does not read a login without the field
  if (isRecord(login) && isRecord(login.tokens) && "refresh_token" in login.tokens) login.tokens.refresh_token = "";
  return JSON.stringify(login);
}

// Two at once would spend the same refresh token. One nobody waited out stays for the next run, or a
// machine where every renewal is slow would never start one
const renewals = new Map<string, Promise<unknown>>();

/** Whether the CLI has answered; one that has not goes on by itself */
async function renewLogin(runner: Runner, path: string, home: string): Promise<boolean> {
  const renewal = renewals.get(home) ?? startRenewal(runner, path, home);
  renewals.set(home, renewal);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), RENEWAL_WAIT_MS);
  });
  const answered = await Promise.race([renewal.then(() => true), late]);
  clearTimeout(timer);
  if (answered) renewals.delete(home);
  return answered;
}

async function startRenewal(runner: Runner, path: string, home: string): Promise<void> {
  const env: NodeJS.ProcessEnv = { ...childEnv(), CODEX_HOME: home };
  // What it answers is not read: a login that could not be renewed is reported by the run that needs it
  await runner.run(path, [...CODEX_RENEWAL_ARGS], { cwd: env.HOME?.trim() || "/", timeoutMs: RENEWAL_TIMEOUT_MS, env }).catch(() => {});
}

function parsePayload(text: string | undefined): unknown {
  if (text === undefined) throw new Error("no final message");
  return JSON.parse(text);
}

// OpenAI's structured output is strict: every object says `additionalProperties: false` and lists
// every property as required, or the request is refused with a 400 before the model runs. The
// schemas the worker owns are written for Claude, which does not insist, so they are tightened here.
export function strictSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(strictSchema);
  if (!isRecord(schema)) return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) out[key] = strictSchema(value);
  if (out.type === "object" && isRecord(out.properties)) {
    out.additionalProperties = false;
    out.required = Object.keys(out.properties);
  }
  return out;
}

const RUN_HOME_PREFIX = "cp-codex-";

/** Whether Codex is still there to run: the program, and the login a run copies. Cheap, so it is asked per request. */
export function codexUsable(path: string | undefined, sourceHome: string, exists: (path: string) => boolean = existsSync): boolean {
  return !!path && exists(path) && exists(join(sourceHome, "auth.json"));
}

/** Changes when somebody signs in again, or the CLI renews the login */
export function codexLoginStamp(sourceHome: string): number {
  return statSync(join(sourceHome, "auth.json"), { throwIfNoEntry: false })?.mtimeMs ?? 0;
}

// The run is allowed to write its own home, and `chmod 000` on it is a write: an agent that can be
// told to may leave a directory its own uid cannot delete. The worker is that uid, so it makes the
// tree writable again first (never following a link out of it) and then removes it.
function makeWritable(path: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  try {
    // Follows a link swapped in between the lstat and here, which takes a process that outlived its
    // reap; lchmod would close that and cannot open the `chmod 000` directory this exists for
    chmodSync(path, stat.isDirectory() ? 0o700 : 0o600);
    if (stat.isDirectory()) for (const name of readdirSync(path)) makeWritable(join(path, name));
  } catch {
    // whatever is left is reported below
  }
}

// `file-write*` includes setting file flags, so a run can `chflags uchg` its own home or the login
// copy in it, which `chmod` does not undo and `rm` refuses (measured under this profile). Not
// following links: `chflags -R` leaves them alone unless told otherwise.
function clearFlags(dir: string): void {
  if (process.platform !== "darwin") return;
  try {
    execFileSync("/usr/bin/chflags", ["-R", "nouchg,nouappnd", dir], { stdio: "ignore", timeout: 10_000 });
  } catch {
    // reported below if the home is still there
  }
}

/** Removes a run's home, the login copy in it included. Never throws; says so when something stays. */
export function removeRunHome(dir: string, logError: (message: string) => void = console.error): void {
  const attempt = () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // checked below
    }
  };
  attempt();
  // Each undoes what the other cannot reach: a directory that is both `chmod 000` and immutable
  // cannot be listed until its flag is cleared and cannot have its flag cleared recursively until it
  // is listable, so it takes a round for every layer the run stacked
  for (let round = 0; round < 3 && existsSync(dir); round += 1) {
    makeWritable(dir);
    clearFlags(dir);
    makeWritable(dir);
    clearFlags(dir);
    attempt();
  }
  if (existsSync(dir)) logError(`could not remove ${dir}, which holds a copy of the Codex login: delete it by hand`);
}

/** Homes a worker that was killed never got to remove. Meant for the boot of the worker that offers Codex. */
export function sweepRunHomes(tmp?: string, logError?: (message: string) => void, alive?: (pid: number) => boolean): void {
  sweepRunDirectories(RUN_HOME_PREFIX, (path) => removeRunHome(path, logError), tmp, alive);
}

export interface CodexOptions {
  /** Where the login is copied from; defaults to the operator's own Codex home */
  sourceHome?: string;
  /** Where each run's home is made; defaults to the temp directory */
  tmp?: string;
  logError?: (message: string) => void;
  /** Given one, the login is renewed before each run; a run can only use the one it finds */
  runner?: Runner;
  /** Asked when a login ran out on the way; a run it does not forgive failed like any other */
  forgive?: () => boolean;
  /** Told when nothing will run on Codex here for now, with the stamp of the login that run used */
  hold?: (reason: string, login: number) => void;
}

function runDir(run: AgentRun): string {
  if (!run.dir) throw new Error("a codex run has no home: prepare() was not called for it");
  return run.dir;
}

const runIn = (home: string): Pick<AgentRun, "env" | "writable"> => ({ env: { CODEX_HOME: home }, writable: [home] });

export function codexAgent(path: string, options: CodexOptions = {}): CodingAgent {
  const base = (model: string, run: AgentRun, extra: string[]) => [
    "exec",
    "--json",
    "--dangerously-bypass-approvals-and-sandbox",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "-c",
    'web_search="disabled"',
    ...OFF_FEATURES.flatMap((feature) => ["--disable", feature]),
    ...extra,
    "-m",
    model,
    "--output-schema",
    join(runDir(run), "schema.json"),
  ];

  let login = 0;
  const loginFault = (events: StreamEvent[]): string | null => {
    if (!LOGIN_NOT_RENEWED.test(failureOf(events) ?? "")) return null;
    if (!modelWorked(events)) {
      options.hold?.(CODEX_LOGIN_NOT_RENEWED, login);
      return CODEX_LOGIN_NOT_RENEWED;
    }
    return (options.forgive?.() ?? true) ? CODEX_LOGIN_RAN_OUT : null;
  };

  const limitReached = (events: StreamEvent[]): boolean => {
    if (!USAGE_LIMIT.test(failureOf(events) ?? "")) return false;
    options.hold?.(CODEX_LIMIT_REACHED, login);
    return true;
  };

  return {
    id: "codex",
    tool: "codex",
    path,
    worktreeWritable: (capability) => capability === "edit",
    reviewerWritesCheckout: false,
    reviewCheckoutWithout: [".agents", ".codex"],
    hasShell: true,
    opensPicturesWith: "the view_image tool",
    cannotStart: (reason) => options.hold?.(reason, login),
    // Its session is the copy of auth.json in the run's own home, which the confinement already lets it reach
    sessionReadable: () => [],
    runIn,

    async prepare(schema: object, cwd: string) {
      const skillsOff = everySkillOff(cwd, childEnv().HOME);
      const sourceHome = options.sourceHome ?? codexSourceHome();
      if ("refusal" in skillsOff) {
        if (!skillsOff.ofTheCheckout) options.hold?.(skillsOff.refusal, codexLoginStamp(sourceHome));
        return skillsOff;
      }
      const source = join(sourceHome, "auth.json");
      if (!existsSync(source)) {
        return { refusal: `codex is not signed in as this user: there is no ${source} (run \`codex login\` as the user the worker runs as)` };
      }
      if (options.runner && !(await renewLogin(options.runner, path, sourceHome))) return { refusal: CODEX_LOGIN_BEING_RENEWED };
      login = codexLoginStamp(sourceHome);
      const made = mkdtempSync(join(options.tmp ?? tmpdir(), runDirectoryPrefix(RUN_HOME_PREFIX)));
      let dir = made;
      try {
        // Resolved, because the profile matches the resolved path and the CLI is told this one
        dir = realpathSync(made);
        chmodSync(dir, 0o700);
        writeFileSync(join(dir, "auth.json"), loginWithoutRefreshToken(source), { mode: 0o600 });
        writeFileSync(join(dir, "schema.json"), JSON.stringify(strictSchema(schema)), { mode: 0o600 });
      } catch (error) {
        removeRunHome(made, options.logError);
        return { refusal: `could not make a home for the codex run: ${String(error)}` };
      }
      return {
        ...runIn(dir),
        dir,
        settings: [skillsOff.setting],
        cleanup: async () => removeRunHome(dir, options.logError),
      };
    },

    editArgs(call: EditCall) {
      // No system-prompt flag: the rules go first in the one prompt. `--` so a prompt can never read as a flag
      const prompt = `${call.systemPrompt}\n\n---\n\n${call.prompt}`;
      return [...base(call.model, call.run, settings([...NO_SKILLS_LISTED, ...(call.run.settings ?? [])])), "--", prompt];
    },

    reviewArgs(call: ReviewCall) {
      return [...base(call.model, call.run, settings([...REVIEWER_TAKES_NO_INSTRUCTIONS, ...(call.run.settings ?? [])])), "--", `${call.systemPrompt}\n\n---\n\n${call.prompt}`];
    },

    parseEvents: (text) => parseStream(text).flatMap(toTelemetry),

    interpretEdit(result: CommandResult): RunOutcome {
      const events = parseStream(result.stdout);
      const completed = events.some((event) => event.type === "turn.completed");

      if (completed) {
        try {
          const payload = parsePayload(finalMessage(events));
          if (isExecutionResult(payload)) return { kind: "result", result: payload as ExecutionResult };
          return { kind: "error", message: "codex output did not match the result schema" };
        } catch {
          return { kind: "error", message: "could not parse codex output" };
        }
      }

      if (limitReached(events)) return { kind: "usage_limit" };
      const fault = loginFault(events);
      if (fault) return { kind: "machine_fault", message: fault };

      const failure = failureOf(events);
      if (failure) return { kind: "error", message: `codex reported: ${failure}` };
      if (result.code === 0) return { kind: "error", message: "could not parse codex output" };
      return {
        kind: "error",
        message: `the agent exited ${result.code}${result.stderr ? `\n${result.stderr}` : ""}`,
      };
    },

    sessionFault: (result: CommandResult) => loginFault(parseStream(result.stdout)),

    hitUsageLimit: (result: CommandResult) => limitReached(parseStream(result.stdout)),

    // It counts tokens and names no price
    costOf: () => undefined,

    parseVerdict(stdout: string): Verdict | null {
      try {
        const events = parseStream(stdout);
        if (!events.some((event) => event.type === "turn.completed")) return null;
        const payload = parsePayload(finalMessage(events));
        return isVerdict(payload) ? payload : null;
      } catch {
        return null;
      }
    },
  };
}
