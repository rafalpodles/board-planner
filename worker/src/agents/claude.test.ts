import { afterEach, describe, it, expect, vi } from "vitest";
import { NO_RUN } from "./agent.js";
import { CommandResult, RunOpts } from "../exec.js";
import { CLAUDE_LOGIN_RAN_OUT, CLAUDE_SIGNED_OUT, claudeAgent, FURTHER_INSTRUCTIONS } from "./claude.js";

const agent = claudeAgent("/opt/bin/claude");
const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

const EDIT = {
  prompt: "do it",
  systemPrompt: "rules",
  model: "opus",
  fallbackModel: "sonnet",
  resultSchema: { type: "object" },
  run: NO_RUN,
};

describe("the claude adapter's argv", () => {
  it("gives an editing step the edit tools and no shell, under bypassPermissions", () => {
    const args = agent.editArgs({ ...EDIT, capability: "edit" });

    expect(value(args, "--tools")).toBe("Read Edit Write Grep Glob");
    expect(value(args, "--permission-mode")).toBe("bypassPermissions");
    expect(args).toContain("--strict-mcp-config");
    expect(args).not.toContain("--allowedTools");
  });

  it.each(["edit", "read-only"] as const)(
    "loads the checkout's own instructions, and no settings file, for a %s step",
    async (capability) => {
      const args = agent.editArgs({ ...EDIT, capability });

      expect(args).toContain("--setting-sources=");
      expect(value(args, "--add-dir")).toBe(".");
      expect(await agent.prepare({}, "/nowhere")).toMatchObject({ env: { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" } });
      expect(args).not.toContain("--safe-mode");
      expect(args).not.toContain("--bare");
    },
  );

  it("gives a read-only step no tool that writes", () => {
    const args = agent.editArgs({ ...EDIT, capability: "read-only" });

    expect(value(args, "--tools")).toBe("Read Grep Glob");
  });

  it("passes the prompt, the system prompt, both models and the schema", () => {
    const args = agent.editArgs({ ...EDIT, capability: "edit" });

    expect(value(args, "-p")).toBe("do it");
    expect(value(args, "--append-system-prompt")).toBe(`rules\n\n${FURTHER_INSTRUCTIONS}`);
    expect(value(args, "--model")).toBe("opus");
    expect(value(args, "--fallback-model")).toBe("sonnet");
    expect(JSON.parse(value(args, "--json-schema"))).toEqual({ type: "object" });
  });

  it("gives the reviewer read tools only, the operator's servers dropped and every instruction channel closed", () => {
    const args = agent.reviewArgs({ prompt: "p", systemPrompt: "s", model: "opus", verdictSchema: {}, run: NO_RUN });

    expect(value(args, "--tools")).toBe("Read Grep Glob");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--safe-mode");
    expect(args).toContain("--setting-sources=");
    expect(args).not.toContain("--add-dir");
    expect(args).not.toContain("--permission-mode");
    expect(args).not.toContain("--allowedTools");
  });
});

describe("the claude adapter reading a finished step", () => {
  const run = (over: Partial<{ stdout: string; stderr: string; code: number }>) => ({
    stdout: "",
    stderr: "",
    code: 0,
    timedOut: false,
    ...over,
  });
  const result = (payload: unknown) => JSON.stringify({ type: "result", result: JSON.stringify(payload) }) + "\n";
  const OK = { status: "completed", summary: "s", filesChanged: ["a"], testsAdded: [], blockedReason: "" };

  it("reads a schema-valid result", () => {
    expect(agent.interpretEdit(run({ stdout: result(OK) }))).toEqual({ kind: "result", result: OK });
  });

  it("reads a rejected rate limit as a usage limit", () => {
    const stdout = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } }) + "\n";

    expect(agent.interpretEdit(run({ stdout, code: 1 }))).toEqual({ kind: "usage_limit" });
  });

  describe("when the CLI has no login", () => {
    const SENTENCE = "Not logged in · Please run /login";
    const ended = (text: string, over: Record<string, unknown> = {}) =>
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: true,
        stop_reason: "stop_sequence",
        total_cost_usd: 0,
        result: text,
        ...over,
      });
    // Cut down from a real run of 2.1.314 with an empty HOME: --output-format stream-json, exit 1, stderr empty
    const STREAM = [
      JSON.stringify({ type: "system", subtype: "init" }),
      JSON.stringify({
        type: "assistant",
        error: "authentication_failed",
        message: { model: "<synthetic>", content: [{ type: "text", text: SENTENCE }] },
      }),
      ended(SENTENCE),
    ].join("\n");

    it("reads it as the machine's fault, which refunds the attempt", () => {
      expect(agent.interpretEdit(run({ stdout: STREAM, code: 1 }))).toEqual({
        kind: "machine_fault",
        message: CLAUDE_SIGNED_OUT,
      });
    });

    it("says so of a review too, whose output is one result object", () => {
      expect(agent.sessionFault(run({ stdout: ended(SENTENCE), code: 1 }))).toBe(CLAUDE_SIGNED_OUT);
    });

    it.each([
      "Failed to authenticate: OAuth session expired and could not be refreshed",
      "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.",
      "Failed to authenticate. API Error: 401 Invalid authentication credentials",
    ])("reads %s the same way", (sentence) => {
      expect(agent.sessionFault(run({ stdout: ended(sentence), code: 1 }))).toBe(CLAUDE_SIGNED_OUT);
    });

    it("does not take the agent's own words for it", () => {
      const written = JSON.stringify({ type: "result", result: SENTENCE });
      const exitedCleanly = run({ stdout: STREAM, code: 0 });

      expect(agent.interpretEdit(run({ stdout: written, code: 1 }))).toMatchObject({ kind: "error" });
      expect(agent.interpretEdit(exitedCleanly)).toMatchObject({ kind: "error" });
      expect(agent.sessionFault(exitedCleanly)).toBeNull();
    });

    it("leaves every other failed run alone", () => {
      expect(agent.sessionFault(run({ stdout: ended("API Error: 500"), code: 1 }))).toBeNull();
    });

    it.each([
      "Failed to authenticate. API Error: 403 Your organisation does not allow this",
      "Failed to refresh OAuth token: the network is down",
      "Failed to authenticate through the broker: no broker",
    ])("does not read %s as a lost login, which signing in again would not fix", (sentence) => {
      expect(agent.sessionFault(run({ stdout: ended(sentence), code: 1 }))).toBeNull();
    });

    // Cut down from a run of 2.1.356 under the sandbox whose second call to the model met an expired token
    it("reads a login that ran out on the way as the machine's fault, and not as nobody signed in", () => {
      const sentence = "Failed to authenticate. API Error: 401 OAuth token has expired.";
      const stdout = ended(sentence, { total_cost_usd: 0.00011, api_error_status: 401, terminal_reason: "api_error" });

      expect(agent.interpretEdit(run({ stdout, code: 1 }))).toEqual({ kind: "machine_fault", message: CLAUDE_LOGIN_RAN_OUT });
      expect(agent.sessionFault(run({ stdout, code: 1 }))).toBe(CLAUDE_LOGIN_RAN_OUT);

      for (const over of [{ api_error_status: 500 }, { api_error_status: 403 }, { api_error_status: undefined }, { is_error: false }]) {
        const other = ended(sentence, { total_cost_usd: 0.00011, api_error_status: 401, ...over });
        expect(agent.sessionFault(run({ stdout: other, code: 1 })), JSON.stringify(over)).toBeNull();
      }
    });

    it("counts it as an ordinary failure when it is not forgiven again", () => {
      const strict = claudeAgent("/opt/bin/claude", undefined, () => false);
      const stdout = ended("Failed to authenticate. API Error: 401", { total_cost_usd: 0.00011, api_error_status: 401 });

      expect(strict.interpretEdit(run({ stdout, code: 1 }))).toMatchObject({ kind: "error", message: expect.stringContaining("API error 401") });
      expect(strict.sessionFault(run({ stdout, code: 1 }))).toBeNull();
      expect(strict.sessionFault(run({ stdout: ended(SENTENCE), code: 1 }))).toBe(CLAUDE_SIGNED_OUT);
    });

    it("does not take a refusal the model ended on the sentence for it", () => {
      const quoted = ended(`I will not do that. ${SENTENCE}`, { stop_reason: "refusal" });
      const continued = ended(`${SENTENCE} is what I would say`, { stop_reason: "refusal" });
      const paid = ended(SENTENCE, { stop_reason: "refusal", total_cost_usd: 0.42 });
      const notAnError = ended(SENTENCE, { is_error: false });

      for (const stdout of [quoted, continued, paid, notAnError]) {
        expect(agent.sessionFault(run({ stdout, code: 1 }))).toBeNull();
      }
    });
  });

  it("takes the CLI's own sentinel as a usage limit and a sentence the agent wrote as nothing of the kind", () => {
    const sentinel = JSON.stringify({ type: "result", result: "Claude usage limit reached|1760000000" }) + "\n";
    const written = JSON.stringify({ type: "result", result: "I fixed the usage limit reached check" }) + "\n";

    expect(agent.interpretEdit(run({ stdout: sentinel, code: 1 }))).toEqual({ kind: "usage_limit" });
    expect(agent.interpretEdit(run({ stdout: written, code: 1 }))).toMatchObject({ kind: "error" });
  });

  it.each([
    ["the rejected event's own time", JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1770000000 } }), "", 1770000000],
    ["the sentinel's", JSON.stringify({ type: "result", result: "Claude usage limit reached|1760000000" }), "", 1760000000],
    ["nothing it can read", JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } }), "", undefined],
    ["nothing, on stderr", "", "Claude usage limit reached", undefined],
  ])("asks for a hold on a limit, in a step and in a review, until %s", (_from, stdout, stderr, resetsAt) => {
    const hold = vi.fn();
    const held = claudeAgent("/x", undefined, undefined, hold);

    held.interpretEdit(run({ stdout: `${stdout}\n`, stderr, code: 1 }));
    expect(held.hitUsageLimit(run({ stdout: `${stdout}\n`, stderr, code: 1 }))).toBe(true);

    expect(hold.mock.calls).toEqual([[resetsAt], [resetsAt]]);
  });

  // What 2.1.358 ends with when the API answers that the limit is reached. A review is asked for one JSON
  // object, so there is no rate_limit_event beside it
  const refusedFor = (text: string, over: Record<string, unknown> = {}) =>
    JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: text, total_cost_usd: 0, ...over });

  it.each([
    "You've hit your 5-hour limit · resets 9:57pm (Europe/Warsaw)",
    "You've hit your Opus limit · resets 9:57pm (Europe/Warsaw)",
    "Your organization is out of usage credits for Claude Code · Ask your billing team to add credits",
  ])("knows a limit by the CLI's closing sentence alone: %s", (text) => {
    const hold = vi.fn();
    const held = claudeAgent("/x", undefined, undefined, hold);

    expect(held.hitUsageLimit(run({ stdout: refusedFor(text), code: 1 }))).toBe(true);
    expect(held.interpretEdit(run({ stdout: refusedFor(text), code: 1 }))).toEqual({ kind: "usage_limit" });
    expect(hold.mock.calls).toEqual([[undefined], [undefined]]);
  });

  it("takes neither that sentence without the status, nor the status without it, for a limit", () => {
    const sentence = "You've hit your 5-hour limit";

    expect(agent.hitUsageLimit(run({ stdout: refusedFor(sentence, { api_error_status: null }), code: 1 }))).toBe(false);
    expect(agent.hitUsageLimit(run({ stdout: refusedFor(sentence, { is_error: false }), code: 1 }))).toBe(false);
    expect(agent.hitUsageLimit(run({ stdout: refusedFor("API Error: 429 too many requests"), code: 1 }))).toBe(false);
  });

  it("asks for no hold on a run that worked, nor on any other failure", () => {
    const hold = vi.fn();
    const free = claudeAgent("/x", undefined, undefined, hold);
    const warned = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resetsAt: 1770000000 } });

    free.interpretEdit(run({ stdout: `${warned}\n${result(OK)}` }));
    free.interpretEdit(run({ code: 2, stderr: "sandbox-exec: nope" }));
    free.hitUsageLimit(run({ code: 2, stderr: "sandbox-exec: nope" }));

    expect(hold).not.toHaveBeenCalled();
  });

  it("says the agent exited, with its stderr, when it died without a result", () => {
    expect(agent.interpretEdit(run({ code: 2, stderr: "sandbox-exec: nope" }))).toEqual({
      kind: "error",
      message: "the agent exited 2\nsandbox-exec: nope",
    });
  });

  it("says how the CLI ended a run it exited on with nothing on stderr, and none of its text", () => {
    const ended = JSON.stringify({ type: "result", subtype: "error_during_execution", stop_reason: "refusal", is_error: true, result: "model text" });

    expect(agent.interpretEdit(run({ code: 1, stdout: ended }))).toEqual({
      kind: "error",
      message: "the agent exited 1 (error_during_execution, refusal)",
    });
  });

  it("reads a verdict, and nothing else as one", () => {
    const verdict = JSON.stringify({ result: JSON.stringify({ approved: true, reason: "fine" }) });

    expect(agent.parseVerdict(verdict)).toEqual({ approved: true, reason: "fine" });
    expect(agent.parseVerdict("not json")).toBeNull();
    expect(agent.parseVerdict(JSON.stringify({ result: JSON.stringify({ approved: "yes" }) }))).toBeNull();
  });
});

// BP-1239: the sandbox keeps a run from writing the Keychain, so a login that ran out stayed out
describe("the login's renewal before a run", () => {
  afterEach(() => vi.unstubAllEnvs());

  const runnerAnswering = (answer: () => Promise<CommandResult>) => ({
    run: vi.fn((_command: string, _args: string[], _opts: RunOpts) => answer()),
  });
  const ok = async () => ({ code: 0, stdout: "", stderr: "", timedOut: false });

  it("asks the CLI itself, outside the sandbox, for what needs a live login and no model", async () => {
    vi.stubEnv("HOME", "/Users/op");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-secret");
    vi.stubEnv("CP_API_TOKEN", "cp_secret");
    const runner = runnerAnswering(ok);

    expect(await claudeAgent("/opt/bin/claude", runner).prepare({}, "/nowhere")).not.toHaveProperty("refusal");

    expect(runner.run).toHaveBeenCalledTimes(1);
    const [command, args, opts] = runner.run.mock.calls[0];
    expect(command).toBe("/opt/bin/claude");
    expect(args.slice(0, 2)).toEqual(["-p", "/usage"]);
    expect(value(args, "--tools")).toBe("");
    expect(args).toEqual(expect.arrayContaining(["--safe-mode", "--strict-mcp-config", "--no-session-persistence"]));
    expect(args).not.toContain("--permission-mode");
    expect(opts.cwd).toBe("/Users/op");
    expect(opts.timeoutMs).toBeLessThan(10_000);
    expect(opts.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(opts.env).not.toHaveProperty("CP_API_TOKEN");
  });

  it("lets the run go on, and say what is wrong itself, when the renewal fails", async () => {
    const refusing = runnerAnswering(async () => ({ code: 1, stdout: "", stderr: "Login expired", timedOut: false }));
    expect(await claudeAgent("/opt/bin/claude", refusing).prepare({}, "/nowhere")).not.toHaveProperty("refusal");

    const broken = runnerAnswering(async () => Promise.reject(new Error("spawn EAGAIN")));
    expect(await claudeAgent("/opt/bin/claude", broken).prepare({}, "/nowhere")).not.toHaveProperty("refusal");
  });

  it("spawns nothing for a claude that was never found", async () => {
    const runner = runnerAnswering(ok);
    await claudeAgent("", runner).prepare({}, "/nowhere");
    expect(runner.run).not.toHaveBeenCalled();
  });
});
