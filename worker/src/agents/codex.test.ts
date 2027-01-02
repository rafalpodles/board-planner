import { describe, it, expect, afterEach, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runner } from "../exec.js";
import { summarise } from "../telemetry.js";
import { AgentRun, NO_RUN } from "./agent.js";
import { RESULT_SCHEMA } from "../executor.js";
import { CODEX_LIMIT_REACHED, CODEX_LOGIN_BEING_RENEWED, CODEX_LOGIN_NOT_RENEWED, CODEX_LOGIN_RAN_OUT, codexAgent, codexLoginStamp, codexUsable, removeRunHome, strictSchema, sweepRunHomes } from "./codex.js";

const scratch: string[] = [];
function dir(): string {
  const path = mkdtempSync(join(tmpdir(), "bp987-codex-"));
  scratch.push(path);
  return path;
}
afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

const RUN: AgentRun = { env: {}, writable: [], dir: "/run/home", cleanup: async () => {} };
const agent = codexAgent("/opt/homebrew/bin/codex");
const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
const EDIT = {
  prompt: "the task",
  systemPrompt: "the rules",
  capability: "edit" as const,
  model: "gpt-x",
  fallbackModel: "",
  resultSchema: { type: "object" },
  run: RUN,
};
const REVIEW = { prompt: "the diff", systemPrompt: "judge it", model: "gpt-x", verdictSchema: {}, run: RUN };

describe("the codex adapter's argv", () => {
  it("runs exec under our own sandbox, never Codex's, with its own login home and no user config", () => {
    const args = agent.editArgs(EDIT);

    expect(args.slice(0, 2)).toEqual(["exec", "--json"]);
    expect(args).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(args).toContain("--ignore-user-config");
    expect(args).toContain("--ignore-rules");
    expect(args).not.toContain("--sandbox");
    expect(args).not.toContain("-s");
  });

  it("keeps no thread, so no turn can follow that loads a skill written during the run", () => {
    for (const args of [agent.editArgs(EDIT), agent.reviewArgs(REVIEW)]) expect(args).toContain("--ephemeral");
  });

  it("switches off web search and every capability beyond a shell and the patch tool", () => {
    const args = agent.editArgs(EDIT);
    const disabled = args.flatMap((arg, i) => (arg === "--disable" ? [args[i + 1]] : []));

    expect(args).toContain('web_search="disabled"');
    expect([...disabled].sort()).toEqual(
      [
        "apps", "browser_use", "computer_use", "hooks", "image_generation", "in_app_browser", "memories",
        "multi_agent", "plugin_sharing", "plugins", "remote_plugin", "skill_search", "sleep_tool", "tool_suggest",
      ].sort(),
    );
  });

  it("names the model and the schema file in the run's own home", () => {
    const args = agent.editArgs(EDIT);

    expect(value(args, "-m")).toBe("gpt-x");
    expect(value(args, "--output-schema")).toBe("/run/home/schema.json");
  });

  it("puts the rules before the task in the one prompt, after a -- so it can never read as a flag", () => {
    const args = agent.editArgs({ ...EDIT, prompt: "--dangerously-do-something" });

    expect(args.at(-2)).toBe("--");
    expect(args.at(-1)).toBe("the rules\n\n---\n\n--dangerously-do-something");
  });

  it("gives the reviewer the rules before the diff, after a --, and the same run home", () => {
    const args = agent.reviewArgs(REVIEW);

    expect(args.at(-2)).toBe("--");
    expect(args.at(-1)).toBe("judge it\n\n---\n\nthe diff");
    expect(value(args, "--output-schema")).toBe("/run/home/schema.json");
    expect(value(args, "-m")).toBe("gpt-x");
  });

  it("refuses to build an argv for a run that was never prepared", () => {
    expect(() => agent.editArgs({ ...EDIT, run: NO_RUN })).toThrow(/prepare/);
    expect(() => agent.reviewArgs({ ...REVIEW, run: NO_RUN })).toThrow(/prepare/);
  });

  it("tells the reviewer to load no instructions from the checkout, and the implementer nothing of the kind", () => {
    expect(agent.reviewArgs(REVIEW)).toEqual(expect.arrayContaining(["-c", "project_doc_max_bytes=0"]));
    expect(agent.editArgs(EDIT)).not.toContain("project_doc_max_bytes=0");
  });

  it("switches off Codex's own skills for the reviewer and the implementer", () => {
    for (const args of [agent.reviewArgs(REVIEW), agent.editArgs(EDIT)]) {
      for (const setting of ["skills.include_instructions=false", "skills.bundled.enabled=false"]) {
        expect(args[args.indexOf(setting) - 1]).toBe("-c");
      }
    }
  });

  it("tells a step and the reviewer what their run alone is told", () => {
    const told = { ...RUN, settings: ["skills.config=[]"] };
    for (const args of [agent.editArgs({ ...EDIT, run: told }), agent.reviewArgs({ ...REVIEW, run: told })]) {
      expect(args[args.indexOf("skills.config=[]") - 1]).toBe("-c");
    }
  });
});

describe("the codex adapter's confinement", () => {
  it("lets only an editing step write in the worktree, and the reviewer never in its checkout", () => {
    expect(agent.worktreeWritable("edit")).toBe(true);
    expect(agent.worktreeWritable("read-only")).toBe(false);
    expect(agent.reviewerWritesCheckout).toBe(false);
  });

  it("is the opposite of claude's, whose read-only steps keep the worktree writable behind a tool list", async () => {
    const { claudeAgent } = await import("./claude.js");

    expect(claudeAgent("/x").worktreeWritable("read-only")).toBe(true);
  });
});

describe("the codex adapter's run home", () => {
  function operatorHome(): string {
    const home = dir();
    writeFileSync(join(home, "auth.json"), '{"tokens":"secret"}');
    writeFileSync(join(home, "config.toml"), '[mcp_servers.board]\ncommand = "x"\n');
    return home;
  }

  it("holds a copy of the login and the schema, and nothing else of the operator's home", async () => {
    const tmp = dir();
    const run = (await codexAgent("/x", { sourceHome: operatorHome(), tmp }).prepare({ type: "object" }, "/nowhere")) as AgentRun;

    expect(readdirSync(run.dir!).sort()).toEqual(["auth.json", "schema.json"]);
    expect(readFileSync(join(run.dir!, "auth.json"), "utf8")).toBe('{"tokens":"secret"}');
    expect(JSON.parse(readFileSync(join(run.dir!, "schema.json"), "utf8"))).toEqual({ type: "object" });
    expect(run.env).toEqual({ CODEX_HOME: run.dir });
    expect(run.writable).toEqual([run.dir]);
  });

  const login = (refresh: string) => JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "a", refresh_token: refresh }, last_refresh: "x" });

  it("leaves the refresh token out of the copy, and the operator's own login as it was", async () => {
    const home = dir();
    writeFileSync(join(home, "auth.json"), login("r"));
    const run = (await codexAgent("/x", { sourceHome: home, tmp: dir() }).prepare({}, "/nowhere")) as AgentRun;

    expect(readFileSync(join(run.dir!, "auth.json"), "utf8")).toBe(login(""));
    expect(readFileSync(join(home, "auth.json"), "utf8")).toBe(login("r"));
  });

  it("copies an API key login as it is", async () => {
    const home = dir();
    writeFileSync(join(home, "auth.json"), '{"OPENAI_API_KEY":"k","tokens":null}');
    const run = (await codexAgent("/x", { sourceHome: home, tmp: dir() }).prepare({}, "/nowhere")) as AgentRun;

    expect(readFileSync(join(run.dir!, "auth.json"), "utf8")).toBe('{"OPENAI_API_KEY":"k","tokens":null}');
  });

  it("does not quote a login it cannot read", async () => {
    const home = dir();
    writeFileSync(join(home, "auth.json"), "secret-token");
    const made = (await codexAgent("/x", { sourceHome: home, tmp: dir() }).prepare({}, "/nowhere")) as { refusal: string };

    expect(made.refusal).toMatch(/is not valid JSON/);
    expect(made.refusal).not.toContain("secret");
  });

  it("renews the login in the operator's home before copying it, with nothing of the task in the call", async () => {
    vi.stubEnv("CP_API_TOKEN", "board");
    const home = dir();
    writeFileSync(join(home, "auth.json"), login("old"));
    const asked = vi.fn<Runner["run"]>(async () => {
      writeFileSync(join(home, "auth.json"), login("new").replace('"a"', '"renewed"'));
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    });
    const run = (await codexAgent("/x", { sourceHome: home, tmp: dir(), runner: { run: asked } }).prepare({}, "/nowhere")) as AgentRun;
    vi.unstubAllEnvs();

    expect(asked).toHaveBeenCalledTimes(1);
    const [command, args, options] = asked.mock.calls[0];
    expect([command, args]).toEqual(["/x", ["debug", "models"]]);
    expect(options.env).toMatchObject({ CODEX_HOME: home });
    expect(options.env).not.toHaveProperty("CP_API_TOKEN");
    expect(options.timeoutMs, "shorter than the CLI's own two token requests, and a new token could be lost").toBeGreaterThan(90_000);
    expect(JSON.parse(readFileSync(join(run.dir!, "auth.json"), "utf8")).tokens).toEqual({ access_token: "renewed", refresh_token: "" });
  });

  it("gives up waiting for a slow renewal without stopping it, and the next run takes what it ended with", async () => {
    vi.useFakeTimers();
    try {
      let finish = () => {};
      const asked = vi.fn<Runner["run"]>(
        () => new Promise((resolve) => (finish = () => resolve({ code: 0, stdout: "", stderr: "", timedOut: false }))),
      );
      const slow = codexAgent("/x", { sourceHome: operatorHome(), tmp: dir(), runner: { run: asked } });

      const first = slow.prepare({}, "/nowhere");
      await vi.advanceTimersByTimeAsync(8_000);
      expect(await first).toEqual({ refusal: CODEX_LOGIN_BEING_RENEWED });
      expect(asked.mock.calls[0][2].signal).toBeUndefined();

      finish();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await slow.prepare({}, "/nowhere")).toHaveProperty("dir");
      expect(asked).toHaveBeenCalledTimes(1);

      const third = slow.prepare({}, "/nowhere");
      finish();
      await third;
      expect(asked).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts the run although the renewal failed: the run says what is wrong with the login", async () => {
    const runner: Runner = { run: async () => { throw new Error("no such program"); } };

    expect(await codexAgent("/x", { sourceHome: operatorHome(), tmp: dir(), runner }).prepare({}, "/nowhere")).toHaveProperty("dir");
  });

  it("writes the schema the way OpenAI's strict mode insists on, every object closed and fully required", async () => {
    const run = (await codexAgent("/x", { sourceHome: operatorHome(), tmp: dir() }).prepare(RESULT_SCHEMA, "/nowhere")) as AgentRun;
    const written = JSON.parse(readFileSync(join(run.dir!, "schema.json"), "utf8"));

    expect(written.additionalProperties).toBe(false);
    expect(written.required).toEqual(Object.keys(RESULT_SCHEMA.properties));
    expect(written.properties.filesChanged.items).toEqual({ type: "string" });
    expect(written.properties.status.enum).toContain("needs_answer");
    expect(written.properties.question.additionalProperties).toBe(false);
    expect(written.properties.question.required).toEqual(Object.keys(RESULT_SCHEMA.properties.question.properties));
  });

  it("keeps the copy to its owner", async () => {
    const run = (await codexAgent("/x", { sourceHome: operatorHome(), tmp: dir() }).prepare({}, "/nowhere")) as AgentRun;

    expect(statSync(run.dir!).mode & 0o777).toBe(0o700);
    expect(statSync(join(run.dir!, "auth.json")).mode & 0o777).toBe(0o600);
  });

  it("removes the home, the login copy included, when the run is over", async () => {
    const run = (await codexAgent("/x", { sourceHome: operatorHome(), tmp: dir() }).prepare({}, "/nowhere")) as AgentRun;

    await run.cleanup();

    expect(existsSync(run.dir!)).toBe(false);
  });

  it("is not made where Codex cannot be kept from a skill, and only the machine's case holds Codex, for the login there is", async () => {
    const [work, outside, above, tmp] = [dir(), dir(), dir(), dir()];
    mkdirSync(join(work, ".agents"));
    symlinkSync(outside, join(work, ".agents/skills"));
    const inside = join(above, "work");
    mkdirSync(inside);
    for (let n = 0; n < 250; n += 1) {
      const skill = join(above, ".agents/skills", `${"x".repeat(200)}${n}`);
      mkdirSync(skill, { recursive: true });
      writeFileSync(join(skill, "SKILL.md"), "");
    }
    const sourceHome = operatorHome();
    const hold = vi.fn();
    const made = (cwd: string) => codexAgent("/x", { sourceHome, tmp, hold }).prepare({}, cwd);

    expect(await made(work)).toEqual({ refusal: expect.stringContaining("in this checkout"), ofTheCheckout: true });
    expect(hold).not.toHaveBeenCalled();
    expect(await made(inside)).toEqual({ refusal: expect.stringContaining("on this machine"), ofTheCheckout: false });
    expect(codexLoginStamp(sourceHome)).toBeGreaterThan(0);
    expect(hold).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("on this machine"), codexLoginStamp(sourceHome));
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("says the machine is not signed in, rather than starting a run that cannot work", async () => {
    const made = await codexAgent("/x", { sourceHome: dir(), tmp: dir() }).prepare({}, "/nowhere");

    expect(made).toEqual({ refusal: expect.stringMatching(/not signed in.*codex login/) });
  });

  it("keeps the schema to its owner too", async () => {
    const run = (await codexAgent("/x", { sourceHome: operatorHome(), tmp: dir() }).prepare({}, "/nowhere")) as AgentRun;

    expect(statSync(join(run.dir!, "schema.json")).mode & 0o777).toBe(0o600);
  });

  it("leaves no half-made home behind when the copy fails", async () => {
    const source = dir();
    mkdirSync(join(source, "auth.json"));
    const tmp = dir();

    const made = await codexAgent("/x", { sourceHome: source, tmp }).prepare({}, "/nowhere");

    expect(made).toEqual({ refusal: expect.stringMatching(/could not make a home/) });
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("makes a home of its own for every run", async () => {
    const tmp = dir();
    const a = codexAgent("/x", { sourceHome: operatorHome(), tmp });
    const one = (await a.prepare({}, "/nowhere")) as AgentRun;
    const two = (await a.prepare({}, "/nowhere")) as AgentRun;

    expect(one.dir).not.toBe(two.dir);
  });

  it("is what claude does not need: no home of its own", async () => {
    const { claudeAgent } = await import("./claude.js");

    expect(await claudeAgent("/x").prepare({}, "/nowhere")).toMatchObject({ writable: [] });
  });
});

const line = (event: unknown) => `${JSON.stringify(event)}\n`;
const message = (text: string) => line({ type: "item.completed", item: { id: "i", type: "agent_message", text } });
const done = line({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
const OK = { status: "completed", summary: "s", filesChanged: ["a.ts"], testsAdded: [], blockedReason: "" };
const run = (over: Partial<{ stdout: string; stderr: string; code: number }>) => ({ stdout: "", stderr: "", code: 0, timedOut: false, ...over });

describe("the codex adapter reading a finished step", () => {
  it("reads the final message of a completed turn as the result", () => {
    const stdout = line({ type: "thread.started" }) + message("working on it") + message(JSON.stringify(OK)) + done;

    expect(agent.interpretEdit(run({ stdout }))).toEqual({ kind: "result", result: OK });
  });

  it("does not take a result from a turn that never completed", () => {
    const stdout = message(JSON.stringify(OK));

    expect(agent.interpretEdit(run({ stdout, code: 1 }))).toMatchObject({ kind: "error" });
  });

  it("says the schema was not met, and when the message is not JSON at all", () => {
    expect(agent.interpretEdit(run({ stdout: message('{"status":"completed"}') + done }))).toEqual({
      kind: "error",
      message: "codex output did not match the result schema",
    });
    expect(agent.interpretEdit(run({ stdout: message("done!") + done }))).toEqual({
      kind: "error",
      message: "could not parse codex output",
    });
  });

  it("reports a failed turn with what Codex said, bounded", () => {
    const stdout = line({ type: "turn.failed", error: { message: "x".repeat(2000) } });
    const outcome = agent.interpretEdit(run({ stdout, code: 1 }));

    expect(outcome).toMatchObject({ kind: "error", message: expect.stringMatching(/^codex reported: x+$/) });
    expect((outcome as { message: string }).message.length).toBeLessThan(600);
  });

  const failed = (text: string, before = "") => run({ stdout: before + line({ type: "turn.failed", error: { message: text } }), code: 1 });

  // The wordings are Codex 0.167.0's own, curly apostrophe included
  it.each([
    "You’ve hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at 3:00 PM.",
    "You’ve hit your usage limit for gpt-x. Switch to another model now, or try again later.",
    "Your workspace is out of credits. Add credits to continue.",
    "You hit your spend cap set in your workspace. Increase your spend cap to continue.",
    "Quota exceeded. Check your plan and billing details.",
  ])("takes a limit as one, for a step and for a review: %s", (text) => {
    expect(agent.interpretEdit(failed(text))).toEqual({ kind: "usage_limit" });
    expect(agent.hitUsageLimit(failed(text))).toBe(true);
  });

  it("does not take a plain 429, or a limit the model only writes about, for one", () => {
    const busy = failed("exceeded retry limit, last status: 429 Too Many Requests");
    const talk = failed("stream disconnected", message("You’ve hit your usage limit."));

    const quoted = failed("stream error: You’ve hit your usage limit.");

    for (const result of [busy, talk, quoted]) {
      expect(agent.interpretEdit(result)).toMatchObject({ kind: "error" });
      expect(agent.hitUsageLimit(result)).toBe(false);
    }
  });

  const DEAD = [
    "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.",
    "Your access token could not be refreshed. Please log out and sign in again.",
    "Failed to refresh token: 400 Bad Request",
  ];
  const WARNING = line({ type: "item.completed", item: { id: "w", type: "error", message: "a warning" } });
  const WORK = line({ type: "item.started", item: { id: "c", type: "command_execution", command: "ls" } });

  it.each(DEAD)("says the login has ended when the run was refused before the model did anything: %s", (text) => {
    expect(agent.interpretEdit(failed(text, WARNING))).toEqual({ kind: "machine_fault", message: CODEX_LOGIN_NOT_RENEWED });
    expect(agent.sessionFault(failed(text, WARNING))).toBe(CODEX_LOGIN_NOT_RENEWED);
  });

  it.each(DEAD)("says the login ran out when the model had been working: %s", (text) => {
    expect(agent.interpretEdit(failed(text, WORK))).toEqual({ kind: "machine_fault", message: CODEX_LOGIN_RAN_OUT });
    expect(agent.sessionFault(failed(text, WORK))).toBe(CODEX_LOGIN_RAN_OUT);
  });

  it("fails like any other run when a login that ran out is not forgiven, which never hides one that ended", () => {
    const strict = codexAgent("/x", { forgive: () => false });

    expect(strict.interpretEdit(failed(DEAD[0], WORK))).toMatchObject({ kind: "error" });
    expect(strict.sessionFault(failed(DEAD[0], WORK))).toBeNull();
    expect(strict.sessionFault(failed(DEAD[0]))).toBe(CODEX_LOGIN_NOT_RENEWED);
  });

  it("asks for a hold on a limit and on a login that was not renewed, naming the login the run used, and on nothing else", async () => {
    const home = dir();
    writeFileSync(join(home, "auth.json"), "{}");
    utimesSync(join(home, "auth.json"), 1000, 1000);
    const hold = vi.fn();
    const renewed = vi.fn<Runner["run"]>(async () => {
      utimesSync(join(home, "auth.json"), 1500, 1500);
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    });
    const held = codexAgent("/x", { sourceHome: home, tmp: dir(), hold, runner: { run: renewed } });
    await held.prepare({}, "/nowhere");
    utimesSync(join(home, "auth.json"), 2000, 2000);

    held.interpretEdit(failed("stream disconnected"));
    held.interpretEdit(failed(DEAD[0], WORK));
    expect(hold).not.toHaveBeenCalled();

    held.interpretEdit(failed("You’ve hit your usage limit."));
    held.interpretEdit(failed(DEAD[0]));
    expect(hold.mock.calls).toEqual([[CODEX_LIMIT_REACHED, 1_500_000], [CODEX_LOGIN_NOT_RENEWED, 1_500_000]]);
  });

  it("finds no fault with the login in any other failure", () => {
    expect(agent.sessionFault(failed("stream disconnected"))).toBeNull();
    expect(agent.sessionFault(run({ code: 2 }))).toBeNull();
  });

  it("says the agent exited, with its stderr, when it died with no events", () => {
    expect(agent.interpretEdit(run({ code: 2, stderr: "sandbox-exec: nope" }))).toEqual({
      kind: "error",
      message: "the agent exited 2\nsandbox-exec: nope",
    });
  });

  it("reads a verdict from a completed turn, and nothing else as one", () => {
    const verdict = message(JSON.stringify({ approved: false, reason: "no" })) + done;

    expect(agent.parseVerdict(verdict)).toEqual({ approved: false, reason: "no" });
    expect(agent.parseVerdict(message(JSON.stringify({ approved: true, reason: "ok" })))).toBeNull();
    expect(agent.parseVerdict(message("approved") + done)).toBeNull();
    expect(agent.parseVerdict(message(JSON.stringify({ approved: "yes" })) + done)).toBeNull();
  });
});

describe("the codex adapter's live events", () => {
  const update = (text: string) => agent.parseEvents(text).map((event) => summarise(event));

  it("shows a command as a tool in use, naming the program and not Codex's shell wrapper", () => {
    const started = line({ type: "item.started", item: { type: "command_execution", command: "/bin/zsh -lc 'npm test -- --run'", status: "in_progress" } });

    expect(update(started)).toEqual([{ phase: "agent", tool: { name: "Bash", target: "npm" } }]);
  });

  it("shows a turn's end as the agent's result", () => {
    expect(update(done)).toEqual([{ phase: "agent", turns: undefined, costUsd: undefined }]);
  });

  it("shows nothing for what the model says, which can be anything", () => {
    expect(agent.parseEvents(message("rm -rf /") + line({ type: "item.started", item: { type: "agent_message" } }))).toEqual([]);
  });
});

describe("strictSchema", () => {
  it("closes an object nested anywhere, and lists its properties as required", () => {
    const out = strictSchema({
      type: "object",
      properties: { a: { type: "array", items: { type: "object", properties: { b: { type: "string" } } } } },
    }) as { additionalProperties: boolean; required: string[]; properties: { a: { items: { additionalProperties: boolean; required: string[] } } } };

    expect(out.additionalProperties).toBe(false);
    expect(out.required).toEqual(["a"]);
    expect(out.properties.a.items).toMatchObject({ additionalProperties: false, required: ["b"] });
  });

  it("leaves what is not an object alone, and does not change its input", () => {
    const input = { type: "object", properties: { n: { type: "number" } } };
    strictSchema(input);

    expect(input).toEqual({ type: "object", properties: { n: { type: "number" } } });
    expect(strictSchema({ type: "string", enum: ["a"] })).toEqual({ type: "string", enum: ["a"] });
  });
});

describe("removing a run's home", () => {
  it("removes a home the run made unreadable, nested directories and the login copy included", () => {
    const home = dir();
    mkdirSync(join(home, "sub", "deeper"), { recursive: true });
    writeFileSync(join(home, "auth.json"), "{}");
    writeFileSync(join(home, "sub", "deeper", "x"), "x");
    chmodSync(join(home, "sub", "deeper"), 0o000);
    chmodSync(join(home, "sub"), 0o000);
    chmodSync(home, 0o000);

    removeRunHome(home);

    expect(existsSync(home)).toBe(false);
  });

  it("does not follow a link out of the home, to make it writable or to delete it", () => {
    const home = dir();
    const elsewhere = dir();
    writeFileSync(join(elsewhere, "keep"), "k");
    chmodSync(join(elsewhere, "keep"), 0o444);
    symlinkSync(elsewhere, join(home, "link"));
    chmodSync(home, 0o000);

    removeRunHome(home);

    expect(existsSync(home)).toBe(false);
    expect(readFileSync(join(elsewhere, "keep"), "utf8")).toBe("k");
    expect(statSync(join(elsewhere, "keep")).mode & 0o777).toBe(0o444);
  });

  it("says nothing, and throws nothing, for a home that is already gone", () => {
    const logged: string[] = [];

    expect(() => removeRunHome(join(dir(), "never-made"), (m) => logged.push(m))).not.toThrow();
    expect(logged).toEqual([]);
  });
});

describe("sweeping the homes a killed worker left", () => {
  // A pid that certainly belongs to nobody: a child that has exited
  const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;
  const home = (tmp: string, name: string) => {
    mkdirSync(join(tmp, name));
    writeFileSync(join(tmp, name, "auth.json"), "{}");
  };

  it("removes the homes of a process that is gone, and leaves a live one's and anything else in the directory", () => {
    const tmp = dir();
    const dead = deadPid();
    home(tmp, `cp-codex-${dead}-aaaa`);
    home(tmp, `cp-codex-${process.pid}-bbbb`);
    home(tmp, "cp-codex-nopid");
    home(tmp, `cp-review-${dead}-cccc`);
    home(tmp, "other");

    sweepRunHomes(tmp);

    expect(readdirSync(tmp).sort()).toEqual([`cp-codex-${process.pid}-bbbb`, "cp-codex-nopid", `cp-review-${dead}-cccc`, "other"].sort());
  });

  it("does not look at how old a home is: a long run's home is as live as its worker", () => {
    const tmp = dir();
    home(tmp, `cp-codex-${process.pid}-old`);
    const longAgo = new Date(Date.now() - 48 * 3_600_000);
    utimesSync(join(tmp, `cp-codex-${process.pid}-old`), longAgo, longAgo);

    sweepRunHomes(tmp);

    expect(readdirSync(tmp)).toEqual([`cp-codex-${process.pid}-old`]);
  });

  it("does not follow a link named like a home", () => {
    const tmp = dir();
    const elsewhere = dir();
    writeFileSync(join(elsewhere, "keep"), "k");
    symlinkSync(elsewhere, join(tmp, `cp-codex-${deadPid()}-link`));

    sweepRunHomes(tmp);

    expect(readFileSync(join(elsewhere, "keep"), "utf8")).toBe("k");
  });

  it("names the pid of the worker that made a home", async () => {
    const run = (await codexAgent("/x", { sourceHome: (() => { const h = dir(); writeFileSync(join(h, "auth.json"), "{}"); return h; })(), tmp: dir() }).prepare({}, "/nowhere")) as AgentRun;

    expect(run.dir).toMatch(new RegExp(`/cp-codex-${process.pid}-`));
  });

  it("is not stopped by a directory it cannot read", () => {
    expect(() => sweepRunHomes(join(dir(), "missing"))).not.toThrow();
  });
});

describe("a home the run made impossible to remove", () => {
  it.skipIf(process.platform !== "darwin")("is removed although the run set an immutable flag on the login copy and on the home", () => {
    const home = dir();
    writeFileSync(join(home, "auth.json"), "{}");
    execFileSync("/usr/bin/chflags", ["uchg", join(home, "auth.json")]);
    execFileSync("/usr/bin/chflags", ["uchg", home]);

    removeRunHome(home);

    expect(existsSync(home)).toBe(false);
  });

  it.skipIf(process.platform !== "darwin")("is removed when an immutable login copy sits in a directory the run made unreadable", () => {
    const home = dir();
    mkdirSync(join(home, "sub"));
    writeFileSync(join(home, "sub", "auth.json"), "{}");
    execFileSync("/usr/bin/chflags", ["uchg", join(home, "sub", "auth.json")]);
    chmodSync(join(home, "sub"), 0o000);

    removeRunHome(home);

    expect(existsSync(home)).toBe(false);
  });

  it.skipIf(process.platform !== "darwin")("is removed when a directory is both unreadable and immutable, with an immutable file inside", () => {
    const home = dir();
    mkdirSync(join(home, "sub"));
    writeFileSync(join(home, "sub", "auth.json"), "{}");
    execFileSync("/usr/bin/chflags", ["uchg", join(home, "sub", "auth.json")]);
    chmodSync(join(home, "sub"), 0o000);
    execFileSync("/usr/bin/chflags", ["uchg", join(home, "sub")]);

    removeRunHome(home);

    expect(existsSync(home)).toBe(false);
  });

  it("says where the login copy is, and that it must go by hand, when it cannot be removed", () => {
    const parent = dir();
    const home = join(parent, "cp-codex-1-x");
    mkdirSync(home);
    writeFileSync(join(home, "auth.json"), "{}");
    chmodSync(parent, 0o500);
    const logged: string[] = [];
    try {
      removeRunHome(home, (message) => logged.push(message));
    } finally {
      chmodSync(parent, 0o700);
    }

    expect(logged).toEqual([expect.stringContaining(`${home}, which holds a copy of the Codex login`)]);
  });
});

describe("codexUsable", () => {
  const there = (...present: string[]) => (path: string) => present.includes(path);

  it("is usable with the program and the login it copies", () => {
    expect(codexUsable("/bin/codex", "/home/.codex", there("/bin/codex", "/home/.codex/auth.json"))).toBe(true);
  });

  it("is not once the operator has signed out, which takes the login away", () => {
    expect(codexUsable("/bin/codex", "/home/.codex", there("/bin/codex"))).toBe(false);
  });

  it("is not once the program is gone, or was never found", () => {
    expect(codexUsable("/bin/codex", "/home/.codex", there("/home/.codex/auth.json"))).toBe(false);
    expect(codexUsable(undefined, "/home/.codex", there("/home/.codex/auth.json"))).toBe(false);
    expect(codexUsable("", "/home/.codex", () => true)).toBe(false);
  });
});
