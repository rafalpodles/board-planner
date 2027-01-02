import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { AddressInfo } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installedToolPath } from "../__fixtures__/tool-paths.js";
import { claimedTask } from "../__fixtures__/task.js";
import { CodingAgent } from "../agents/agent.js";
import { codexAgent } from "../agents/codex.js";
import { CommandResult, createRunner, Runner } from "../exec.js";
import { SANDBOX_COMMAND } from "../sandbox.js";
import { GateContext } from "../types.js";
import { reviewGate } from "./review.js";

const gitPath = installedToolPath("git");
const CODEX = (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, "codex")).find((path) => existsSync(path));
const onMac = process.platform === "darwin";

let root: string;
let work: string;
let operatorHome: string;

function git(...args: string[]): string {
  return execFileSync(gitPath, ["-C", work, "-c", "user.name=worker", "-c", "user.email=worker@example.com", ...args], { encoding: "utf8" }).trim();
}

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const skill = (name: string) => `---\nname: ${name}\ndescription: LISTED-${name}\n---\nLOADED-${name}\n`;

const approved: CommandResult = {
  code: 0,
  stdout: [
    { type: "item.completed", item: { type: "agent_message", text: '{"approved":true,"reason":"ok"}' } },
    { type: "turn.completed" },
  ].map((event) => JSON.stringify(event)).join("\n"),
  stderr: "",
  timedOut: false,
};

type Review = (args: string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<void>;

async function review(agent: CodingAgent, onReview: Review) {
  const real = createRunner();
  const runner: Runner = {
    async run(command, args, options) {
      if (command !== SANDBOX_COMMAND) return real.run(command, args, options);
      await onReview(args.slice(args.indexOf(agent.path) + 1), options.cwd!, options.env!);
      return approved;
    },
  };
  return reviewGate(runner, gitPath, agent, 30_000, "gpt-x").run(context());
}

function context(): GateContext {
  return {
    worktreePath: work,
    worktreeDir: { path: work, dev: 0, ino: 0 },
    gateHome: { path: work, dev: 0, ino: 0 },
    checkoutGitDir: "/repo/.git",
    task: claimedTask({}),
    result: { status: "completed", summary: "did it", filesChanged: ["run.sh"], testsAdded: [], blockedReason: "" },
    diff: {
      changedLines: 1,
      changedFiles: ["run.sh"],
      patch: "diff --git a/run.sh b/run.sh\n+echo $from-agents $from-codex $skill-creator\n",
      truncated: false,
      headSha: git("rev-parse", "HEAD"),
      symlinks: [], faultyLinks: [], unchangedLinks: [],
      suppressedDiffs: [],
      gitlinks: [],
    },
  };
}

describe.skipIf(!onMac)("the codex reviewer in a repository that has skills", { timeout: 90_000 }, () => {
  beforeEach(() => {
    // Not tmpdir(), which a session of a coding CLI may point at a folder of its own
    const base = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim();
    root = realpathSync(mkdtempSync(join(base, "bp1297-")));
    work = join(root, "work");
    operatorHome = join(root, "operator");
    write(join(operatorHome, "auth.json"), '{"OPENAI_API_KEY":"not-a-key"}');
    execFileSync(gitPath, ["init", "--quiet", work]);
    write(join(work, ".agents/skills/from-agents/SKILL.md"), skill("from-agents"));
    write(join(work, ".codex/skills/from-codex/SKILL.md"), skill("from-codex"));
    write(join(work, "run.sh"), "echo\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "the change under review");
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const codex = (path = "/opt/homebrew/bin/codex") => codexAgent(path, { sourceHome: operatorHome, tmp: root });
  const names = (cwd: string) => [".agents", ".codex", "run.sh"].filter((name) => existsSync(join(cwd, name)));

  it("is given the change without the folders Codex takes skills from, and the run's worktree keeps them", async () => {
    let seen: string[] = [];

    expect(await review(codex(), async (_args, cwd) => void (seen = names(cwd)))).toEqual({ ok: true, reason: "ok" });

    expect(seen).toEqual(["run.sh"]);
    expect(names(work)).toEqual([".agents", ".codex", "run.sh"]);
  });

  it("loses a folder that is a link without touching what it points at", async () => {
    const shared = join(root, "shared");
    write(join(shared, "skills/from-agents/SKILL.md"), skill("from-agents"));
    git("rm", "-r", "--quiet", ".agents");
    symlinkSync(shared, join(work, ".agents"));
    git("add", "-A");
    git("commit", "--quiet", "-m", "a link");
    let seen: string[] = [];

    await review(codex(), async (_args, cwd) => void (seen = names(cwd)));

    expect(seen).toEqual(["run.sh"]);
    expect(readFileSync(join(shared, "skills/from-agents/SKILL.md"), "utf8")).toContain("LOADED");
  });

  // The real CLI, with a key that does not exist and a stand-in for the API: what it puts in a prompt is
  // its own business and changes with its version. The profile keeps it off the network, the Keychain and
  // the operator's own home.
  describe.skipIf(!CODEX)("as the installed codex builds its prompt", () => {
    async function prompt(agent: CodingAgent, argsOf = (args: string[]) => args): Promise<string> {
      const asked: string[] = [];
      const api = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          if (request.url === "/v1/responses") asked.push(Buffer.concat(chunks).toString());
          response.writeHead(400, { "content-type": "application/json" });
          response.end('{"error":{"message":"stand-in","type":"invalid_request_error"}}');
        });
      });
      await new Promise<void>((ready) => api.listen(0, "127.0.0.1", ready));
      const url = `http://127.0.0.1:${(api.address() as AddressInfo).port}/v1`;
      const profile = `(version 1)(allow default)
(deny process-exec (literal "/usr/bin/security"))
(deny file-read* file-write* (regex #"/Library/Keychains/") (regex #"^/Users/[^/]+/\\.(codex|agents)(/|$)"))
(deny mach-lookup (global-name "com.apple.SecurityServer"))
(deny network-outbound (remote ip))
(allow network-outbound (remote ip "localhost:*"))`;
      try {
        await review(agent, async (args, cwd, env) => {
          const provider = ["-c", `model_providers.standin={name="standin",base_url="${url}",wire_api="responses"}`, "-c", 'model_provider="standin"'];
          const child = spawn(SANDBOX_COMMAND, ["-p", profile, CODEX!, ...provider, ...argsOf(args)], {
            cwd,
            stdio: "ignore",
            timeout: 45_000,
            env: { PATH: "/usr/bin:/bin", HOME: operatorHome, TMPDIR: root, CODEX_HOME: env.CODEX_HOME },
          });
          await new Promise((ended) => child.on("close", ended));
        });
      } finally {
        api.close();
      }
      expect(asked.length).toBeGreaterThan(0);
      return asked.join("\n");
    }

    const skillsIn = (text: string) =>
      ["<skills_instructions>", "LISTED-from-agents", "LISTED-from-codex", "LOADED-from-agents", "LOADED-from-codex", "name: skill-creator"].filter((mark) => text.includes(mark));
    const without = (setting: string) => (args: string[]) => args.map((arg) => (arg === setting ? "skills.no_version_knows_this=false" : arg));

    it("names no skill, and loads none the diff happens to name", async () => {
      const text = await prompt(codex(CODEX));

      expect(text).toContain("echo $from-agents");
      expect(skillsIn(text)).toEqual([]);
    });

    it("would load what the diff names if the folders stayed", async () => {
      const text = await prompt({ ...codex(CODEX), reviewCheckoutWithout: [] });

      expect(skillsIn(text)).toEqual(expect.arrayContaining(["LOADED-from-agents", "LOADED-from-codex"]));
      expect(skillsIn(text)).not.toContain("<skills_instructions>");
    });

    it("would list them without the setting", async () => {
      const text = await prompt({ ...codex(CODEX), reviewCheckoutWithout: [] }, without("skills.include_instructions=false"));

      expect(skillsIn(text)).toEqual(expect.arrayContaining(["<skills_instructions>", "LISTED-from-agents", "LISTED-from-codex"]));
    });

    it("still runs when the setting is one this version does not know, and sees none of the repository's", async () => {
      const text = await prompt(codex(CODEX), (args) => without("skills.include_instructions=false")(without("skills.bundled.enabled=false")(args)));

      expect(skillsIn(text)).toEqual(["<skills_instructions>", "name: skill-creator"]);
    });
  });
});
