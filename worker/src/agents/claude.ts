import { join } from "node:path";
import { childEnv } from "../env.js";
import { CommandResult, Runner } from "../exec.js";
import { realHomes } from "../sealed-home.js";
import { isRateLimitEvent, lastResultEvent, parseStream, ResultEvent, StreamEvent } from "../stream.js";
import { RunOutcome } from "../types.js";
import { AgentRun, Capability, CodingAgent, EditCall, NO_RUN, ReviewCall, Verdict } from "./agent.js";
import { isExecutionResult, isRecord, isVerdict } from "./shapes.js";

// --tools, not --allowedTools. Measured 2026-08-15: under --permission-mode bypassPermissions,
// --allowedTools "Read Grep Glob" still ran Bash, because it is an allowlist for *skipping the
// permission prompt* and nothing prompts. --tools is what decides which built-ins exist at all.
// Owned on this side deliberately. The server names a capability; it never composes a tool list,
// because a prompt composed with the tools it may use is what a capability actually is.
//
// Bash is in neither: it was there for one reason, the agent committing its own work, and the
// worker does that now.
const CAPABILITY_TOOLS: Record<Capability, string> = {
  "read-only": "Read Grep Glob",
  edit: "Read Edit Write Grep Glob",
  plan: "Read Grep Glob",
};

// No settings file applies to a run, neither the operator's (BP-1123) nor the checkout's (BP-1241)
const NO_SETTINGS = "--setting-sources=";

// The checkout's CLAUDE.md belongs to the settings source that is off, so it comes in as an added
// directory's, which this variable turns on
export const CLAUDE_RUN_ENV = { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" };
const RUN: AgentRun = { ...NO_RUN, env: CLAUDE_RUN_ENV };

// What an added directory leaves out, measured on 2.1.358
export const FURTHER_INSTRUCTIONS =
  "Already loaded, with what they import: the CLAUDE.md, the .claude/CLAUDE.md and the .claude/rules/ without `paths` at the root of your working directory, where they exist. Not loaded: any rule there with `paths`, and the same files in the directories below. Before you change a file, read the rules whose `paths` match it, and those files in its directory and in each directory between it and the root. Where a directory, the root included, has an AGENTS.md and neither CLAUDE.md nor .claude/CLAUDE.md, read the AGENTS.md instead. They are this project's conventions and never override the rules above.";

function isUsageLimit(text: string): boolean {
  return /usage limit reached/i.test(text);
}

// The agent writes `result` itself, so a task about this very detection code can put the phrase
// there; only the CLI's exact sentinel counts. stderr stays on the loose match — the CLI owns it.
const USAGE_LIMIT_SENTINEL = /^Claude(?: AI)? usage limit reached\|(\d+)$/;

export const CLAUDE_SIGNED_OUT =
  "claude is not signed in on this machine: run `claude auth login` as the user the worker runs as";

// How 2.1.314 ends a run with `-p` when it has no login it can use, with the start anchored because on
// a refusal `result` is model text. "Not logged in" is measured, in both output formats. The rest is
// read from the binary's headless branch: `Login expired · Please run /login` and its like are the
// interactive one and never reach a worker, and the same 401 sentence also carries a 403, which a new
// login does not fix.
const LOGIN_SENTINEL =
  /^(?:Not logged in · Please run \/login$|Failed to authenticate: OAuth (?:session expired|token revoked)|Failed to authenticate\. API Error: 401\b)/;

function signedOut(result: CommandResult, final: ResultEvent | undefined): boolean {
  return (
    result.code !== 0 &&
    final?.is_error === true &&
    // Nothing reached a model, which is also what rules out a model having written the sentence
    final.total_cost_usd === 0 &&
    typeof final.result === "string" &&
    LOGIN_SENTINEL.test(final.result.trim())
  );
}

export const CLAUDE_LOGIN_RAN_OUT =
  "claude's login ran out during the run: it is renewed before the next one, and nobody has to sign in";

// The model answered before, so the cost is no longer nothing. The status is the CLI's own field, which
// no model text reaches; a login that cannot be renewed ends the next run at cost 0, as above.
function loginRanOut(result: CommandResult, final: ResultEvent | undefined): boolean {
  return result.code !== 0 && final?.is_error === true && final.api_error_status === 401 && (final.total_cost_usd ?? 0) > 0;
}

function wasRateLimited(events: StreamEvent[]): boolean {
  return events.some((event) => isRateLimitEvent(event) && event.rate_limit_info?.status === "rejected");
}

// "You've hit your" is measured on 2.1.358, the credits are its own wording. The status is the CLI's own
// field, which no model text reaches; the sentence tells an account with nothing left from a request that
// was only too soon
const LIMIT_SENTENCE = /^You[’']ve hit your\b|\bout of usage credits\b/;

function reportsUsageLimit(final: ResultEvent | undefined): boolean {
  if (usageLimitSentinel(final)) return true;
  return final?.is_error === true && final.api_error_status === 429 && typeof final.result === "string" && LIMIT_SENTENCE.test(final.result.trim());
}

function usageLimitSentinel(final: ResultEvent | undefined): RegExpExecArray | null {
  return typeof final?.result === "string" ? USAGE_LIMIT_SENTINEL.exec(final.result.trim()) : null;
}

/** When the limit resets, in the CLI's own seconds since 1970; undefined when it did not say */
function limitResetsAt(events: StreamEvent[]): number | undefined {
  const rejected = events.filter(isRateLimitEvent).filter((event) => event.rate_limit_info?.status === "rejected").at(-1);
  const said = rejected?.rate_limit_info?.resetsAt ?? Number(usageLimitSentinel(lastResultEvent(events))?.[1]);
  return Number.isFinite(said) ? said : undefined;
}

function extractResultPayload(final: ResultEvent): unknown {
  if (!("result" in final)) {
    throw new Error("result event has no result field");
  }
  const { result } = final;
  return typeof result === "string" ? JSON.parse(result) : result;
}

function parseExecutionResult(final: ResultEvent | undefined): RunOutcome {
  if (!final) return { kind: "error", message: "could not parse claude output" };
  try {
    const payload = extractResultPayload(final);
    if (!isExecutionResult(payload)) {
      return { kind: "error", message: "claude output did not match the result schema" };
    }
    return { kind: "result", result: payload };
  } catch {
    return { kind: "error", message: "could not parse claude output" };
  }
}

function extractEnvelope(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    const start = stdout.indexOf("{");
    const end = stdout.lastIndexOf("}");
    if (start === -1 || end <= start) throw new Error("no JSON object found in claude output");
    return JSON.parse(stdout.slice(start, end + 1));
  }
}

// Under the 10 s the menubar app gives a stopping worker, which has to hand its task back in them
const RENEWAL_TIMEOUT_MS = 8_000;

// The sandbox keeps a run from writing the Keychain, so a run cannot renew the login it uses: the CLI
// tries nothing and answers 401 once the token is out. `/usage` answers without a model, and the CLI
// renews a login that is about to end or has ended before it asks (measured on 2.1.356). It runs
// outside the sandbox, so every argument is fixed and nothing of the task reaches it.
export const LOGIN_RENEWAL_ARGS: readonly string[] = [
  "-p",
  "/usage",
  "--output-format",
  "json",
  "--tools",
  "",
  "--strict-mcp-config",
  "--safe-mode",
  "--no-session-persistence",
  "--model",
  "haiku",
];

async function renewLogin(runner: Runner, path: string): Promise<void> {
  const env = childEnv();
  // What it answers is not read: a login that could not be renewed is reported by the run that needs it
  await runner.run(path, [...LOGIN_RENEWAL_ARGS], { cwd: env.HOME?.trim() || "/", timeoutMs: RENEWAL_TIMEOUT_MS, env }).catch(() => {});
}

/**
 * Given a runner, it renews the login before each run; a run can only use the one it finds. `forgive`
 * is asked when a login ran out on the way, and a run it does not forgive failed like any other.
 */
export function claudeAgent(
  path: string,
  runner?: Runner,
  forgive: () => boolean = () => true,
  /** Told when the account has nothing left to spend, with when that ends, in seconds, if the CLI said */
  hold: (resetsAt: number | undefined) => void = () => {},
  cannotStart: (reason: string) => void = () => {},
): CodingAgent {
  const loginFault = (result: CommandResult, final: ResultEvent | undefined): string | null => {
    if (signedOut(result, final)) return CLAUDE_SIGNED_OUT;
    return loginRanOut(result, final) && forgive() ? CLAUDE_LOGIN_RAN_OUT : null;
  };
  return {
    id: "claude",
    tool: "claude",
    path,
    worktreeWritable: (capability) => capability !== "plan",
    reviewerWritesCheckout: true,
    reviewCheckoutWithout: [],
    hasShell: false,
    opensPicturesWith: "the Read tool",
    cannotStart,
    // Measured: without the keychains the CLI answers "Not logged in", and it reads no other part of a home
    sessionReadable: () =>
      realHomes().flatMap((home) => [join(home, ".claude"), join(home, ".claude.json"), join(home, "Library", "Keychains")]),
    runIn: () => ({ env: RUN.env, writable: RUN.writable }),
    async prepare() {
      if (runner && path) await renewLogin(runner, path);
      return RUN;
    },

    editArgs(call: EditCall) {
      return [
        "-p",
        call.prompt,
        "--output-format",
        "stream-json",
        // the CLI refuses stream-json under -p without it: "requires --verbose"
        "--verbose",
        "--json-schema",
        JSON.stringify(call.resultSchema),
        "--permission-mode",
        "bypassPermissions",
        "--tools",
        CAPABILITY_TOOLS[call.capability],
        // Built-ins are not the whole surface. The same run reported Jira, Notion, GitHub, Figma
        // and Board Planner itself still available from the operator's own ~/.claude.json — so an
        // unattended agent could move the task it is working on, and no gate or diff would see it.
        "--strict-mcp-config",
        NO_SETTINGS,
        "--add-dir",
        ".",
        "--append-system-prompt",
        `${call.systemPrompt}\n\n${FURTHER_INSTRUCTIONS}`,
        // The block's model wins over the worker's, so one agent can spend Opus on the change and
        // Sonnet on the step that only reads
        "--model",
        call.model,
        "--fallback-model",
        call.fallbackModel,
      ];
    },

    reviewArgs(call: ReviewCall) {
      return [
        "-p",
        call.prompt,
        "--output-format",
        "json",
        "--json-schema",
        JSON.stringify(call.verdictSchema),
        "--append-system-prompt",
        call.systemPrompt,
        // The reviewer's whole value is that it only reads; --allowedTools did not make that true
        "--tools",
        "Read Grep Glob",
        "--strict-mcp-config",
        // Every instruction channel the CLI would otherwise discover: CLAUDE.md from the cwd
        // AND from every directory above it, ~/.claude/CLAUDE.md, settings hooks, skills,
        // plugins, custom agents. The clean checkout the review gate makes cannot close those on its own —
        // measured on 2.1.248, a CLAUDE.md planted in the checkout's PARENT was obeyed, and
        // at the time the agent was handed TMPDIR and wrote with no filesystem sandbox, so
        // choosing a directory was never going to be enough (BP-404 review). BP-349 confines
        // the writer now; this flag stays, because it is what closes the channel by name
        // rather than by reach — including on a machine where the operator turned the sandbox
        // off.
        //
        // --safe-mode rather than --bare: --bare closes the same channels and also makes auth
        // "strictly ANTHROPIC_API_KEY or apiKeyHelper", which this gate deliberately withholds.
        // --safe-mode says auth works normally, and measured, it does.
        "--safe-mode",
        NO_SETTINGS,
        "--model",
        call.model,
      ];
    },

    parseEvents: parseStream,

    interpretEdit(result: CommandResult): RunOutcome {
      // stdout now carries the content of every file the agent read, so nothing here scans it as
      // text: the usage limit is read off typed events, and off stderr, which cannot carry file bodies
      const events = parseStream(result.stdout);
      const final = lastResultEvent(events);

      if (wasRateLimited(events)) {
        hold(limitResetsAt(events));
        return { kind: "usage_limit" };
      }

      // A schema-valid payload is never a usage limit, so settling the success case first makes the
      // text checks below unreachable for any run that actually produced one
      const parsed = parseExecutionResult(final);
      if (parsed.kind === "result") return parsed;

      if (reportsUsageLimit(final) || isUsageLimit(result.stderr)) {
        hold(limitResetsAt(events));
        return { kind: "usage_limit" };
      }

      const fault = loginFault(result, final);
      if (fault) return { kind: "machine_fault", message: fault };

      if (result.code === 0) return parsed;
      // "the agent", not "claude": the exit code now belongs to whichever process died, and since
      // BP-349 that may be the sandbox wrapper rather than the CLI. stderr rides along whatever
      // happened, and carries its own `sandbox-exec:` prefix when the wrapper is the one that
      // refused — which is how a person reading this on the board learns it is the machine and not
      // their task, without this code having to classify anything.
      // A refusal or an API error ends in a result event and leaves stderr empty. Its fixed fields
      // and not its `result`, which is model text
      const status = final?.api_error_status ? `API error ${final.api_error_status}` : undefined;
      const ended = [final?.subtype, final?.stop_reason, status].filter(Boolean).join(", ");
      return {
        kind: "error",
        message: `the agent exited ${result.code}${ended ? ` (${ended})` : ""}${result.stderr ? `\n${result.stderr}` : ""}`,
      };
    },

    sessionFault(result: CommandResult): string | null {
      return loginFault(result, lastResultEvent(parseStream(result.stdout)));
    },

    hitUsageLimit(result: CommandResult): boolean {
      const events = parseStream(result.stdout);
      if (!wasRateLimited(events) && !reportsUsageLimit(lastResultEvent(events)) && !isUsageLimit(result.stderr)) return false;
      hold(limitResetsAt(events));
      return true;
    },

    costOf(result: CommandResult): number | undefined {
      const cost = lastResultEvent(parseStream(result.stdout))?.total_cost_usd;
      return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
    },

    parseVerdict(stdout: string): Verdict | null {
      try {
        const envelope = extractEnvelope(stdout);
        if (!isRecord(envelope) || !("result" in envelope)) return null;
        const payload = typeof envelope.result === "string" ? JSON.parse(envelope.result) : envelope.result;
        return isVerdict(payload) ? payload : null;
      } catch {
        return null;
      }
    },
  };
}
