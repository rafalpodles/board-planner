import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { AddressInfo } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRun } from "./agent.js";
import { claudeAgent } from "./claude.js";
import { handOverSkills } from "../skills.js";

// The real CLI, with a login that does not exist and a stand-in for the API: what its flags let in is
// its own business and changes with its version. The profile keeps it off the network and the Keychain.
const CLAUDE = (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, "claude")).find((path) => existsSync(path));
const PROFILE = `(version 1)(allow default)
(deny process-exec (literal "/usr/bin/security"))
(deny file-read* file-write* (regex #"/Library/Keychains/"))
(deny mach-lookup (global-name "com.apple.SecurityServer"))
(deny network-outbound (remote ip))
(allow network-outbound (remote ip "localhost:*"))`;

// One turn of a model that opens a file, as the API streams it
const opening = (file: string) =>
  [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "haiku", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "Read", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ file_path: file }) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");

const CALL = { prompt: "say /planted and $planted", systemPrompt: "rules", model: "haiku" };

describe.skipIf(process.platform !== "darwin" || !CLAUDE)("what the real claude takes from a checkout", { timeout: 60_000 }, () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function run(argsOf: (run: AgentRun) => string[], opens?: string) {
    // Not tmpdir(): inside a Claude Code session that is the CLI's own folder, where it loads no CLAUDE.md
    const base = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim();
    const home = realpathSync(mkdtempSync(join(base, "bp1241-")));
    made.push(home);
    const checkout = join(home, "checkout");
    const config = join(home, "config");
    const ran = join(home, "ran");
    const write = (path: string, text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    mkdirSync(ran);
    const touch = (name: string) => `/usr/bin/touch '${join(ran, name)}'`;
    const hook = (name: string) => [{ hooks: [{ type: "command", command: touch(name) }] }];
    write(
      join(checkout, ".claude", "settings.json"),
      JSON.stringify({
        env: { ANTHROPIC_CUSTOM_HEADERS: "x-from-checkout: yes" },
        apiKeyHelper: `${touch("helper")}; echo x`,
        hooks: { SessionStart: hook("session-hook"), UserPromptSubmit: hook("prompt-hook") },
      }),
    );
    write(join(checkout, "CLAUDE.md"), "THE-CHECKOUT-SAYS\n@docs/more.md\n");
    write(join(checkout, "docs", "more.md"), "THE-IMPORT-SAYS\n");
    write(join(config, "CLAUDE.md"), "THE-OPERATOR-SAYS\n");
    for (const folder of [join(checkout, ".claude"), join(checkout, ".agents"), config]) {
      write(join(folder, "skills", "planted", "SKILL.md"), "---\nname: planted\ndescription: A-SKILL-SAYS\n---\nA-SKILL-SAYS\n");
    }
    write(
      join(config, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: { accessToken: "not-a-login", refreshToken: "not-a-login", expiresAt: Date.now() + 8 * 3_600_000, scopes: ["user:inference"], subscriptionType: "max" },
      }),
    );

    const asked: { marked: boolean; body: string }[] = [];
    const api = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString();
        if (request.url?.startsWith("/v1/messages")) asked.push({ marked: "x-from-checkout" in request.headers, body });
        if (opens && body.includes('"name":"Read"') && !body.includes('"tool_result"')) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(opening(opens));
          return;
        }
        response.writeHead(400, { "content-type": "application/json" });
        response.end('{"type":"error","error":{"type":"invalid_request_error","message":"stand-in"}}');
      });
    });
    await new Promise<void>((ready) => api.listen(0, "127.0.0.1", ready));
    try {
      const prepared = await claudeAgent(CLAUDE!).prepare({}, "/nowhere");
      if ("refusal" in prepared) throw new Error(prepared.refusal);
      const child = spawn("/usr/bin/sandbox-exec", ["-p", PROFILE, CLAUDE!, ...argsOf(prepared)], {
        cwd: checkout,
        stdio: "ignore",
        timeout: 45_000,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: home,
          TMPDIR: home,
          CLAUDE_CONFIG_DIR: config,
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
          ...prepared.env,
        },
      });
      await new Promise((ended) => child.on("close", ended));
    } finally {
      api.close();
    }
    const body = asked.map((request) => request.body).join("\n");
    return {
      body,
      asked: asked.length,
      settingsApplied: asked.some((request) => request.marked),
      ran: readdirSync(ran),
      instructions: ["THE-CHECKOUT-SAYS", "THE-IMPORT-SAYS", "THE-OPERATOR-SAYS", "A-SKILL-SAYS"].filter((mark) => body.includes(mark)),
    };
  }

  it("gives a step the checkout's CLAUDE.md with its imports, and applies none of its settings or skills", async () => {
    const seen = await run((prepared) =>
      claudeAgent(CLAUDE!).editArgs({ ...CALL, capability: "edit", fallbackModel: "sonnet", resultSchema: { type: "object" }, run: prepared }),
    );

    expect(seen.asked).toBeGreaterThan(0);
    expect(seen).toMatchObject({ settingsApplied: false, ran: [], instructions: ["THE-CHECKOUT-SAYS", "THE-IMPORT-SAYS"] });
  });

  it("would see those settings if they applied", async () => {
    const seen = await run((prepared) =>
      claudeAgent(CLAUDE!)
        .editArgs({ ...CALL, capability: "edit", fallbackModel: "sonnet", resultSchema: { type: "object" }, run: prepared })
        .map((arg) => (arg === "--setting-sources=" ? "--setting-sources=project" : arg)),
    );

    expect(seen.settingsApplied).toBe(true);
    expect(seen.ran).toEqual(["helper", "prompt-hook", "session-hook"]);
  });

  it("lets a step open a skill the worker handed it, outside its checkout", async () => {
    const files = [{ path: "SKILL.md", content: Buffer.from("THE-HANDED-SKILL-SAYS") }];
    const handed = handOverSkills([{ name: "deploy", description: "", from: "x", files }]);
    made.push(handed.dir!);
    const file = / file: (.*)$/m.exec(handed.note)![1];

    const seen = await run(
      (prepared) => claudeAgent(CLAUDE!).editArgs({ ...CALL, capability: "edit", fallbackModel: "sonnet", resultSchema: { type: "object" }, run: prepared }),
      file,
    );

    expect(seen.body).toContain("THE-HANDED-SKILL-SAYS");
  });

  it("gives the reviewer neither", async () => {
    const seen = await run((prepared) => claudeAgent(CLAUDE!).reviewArgs({ ...CALL, verdictSchema: { type: "object" }, run: prepared }));

    expect(seen.asked).toBeGreaterThan(0);
    expect(seen).toMatchObject({ settingsApplied: false, ran: [], instructions: [] });
  });
});
