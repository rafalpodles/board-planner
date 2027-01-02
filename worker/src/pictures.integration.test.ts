import { chmodSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeAgent } from "./agents/claude.js";
import { codexAgent } from "./agents/codex.js";
import { UNCONFINED_ESCAPE_HATCH } from "./env.js";
import { createRunner } from "./exec.js";
import { createExecutor } from "./executor.js";
import { pictureSource } from "./pictures.js";
import { recordDir } from "./sandbox.js";
import { workerConfig } from "./__fixtures__/config.js";
import { claimedTask } from "./__fixtures__/task.js";

/**
 * BP-1287. The pictures of a step under the real seatbelt profile, with a stand-in for each CLI that
 * finds the path in its prompt, reads the file, and tries what an agent must not be able to do to it.
 */
const PNG = Buffer.from("\x89PNG\r\n\x1a\nwhat the person saw", "latin1");
const FILE = "6a9d0f0b5d781bded2cb9901";

describe.skipIf(process.platform !== "darwin").each(["claude", "codex"])("a %s step with a picture, against the real sandbox", { timeout: 90_000 }, (tool) => {
  const made: string[] = [];
  const make = () => {
    const path = realpathSync(mkdtempSync(join(tmpdir(), "bp1287-int-")));
    made.push(path);
    return path;
  };
  let worktree: string;
  let tmp: string;
  let fake: string;
  let operatorHome: string;

  beforeEach(() => {
    vi.stubEnv(UNCONFINED_ESCAPE_HATCH, "");
    [worktree, tmp, operatorHome] = [make(), make(), make()];
    writeFileSync(join(operatorHome, "auth.json"), '{"tokens":"made up"}');
    fake = join(make(), tool);
    writeFileSync(
      fake,
      `#!${process.execPath}
const fs = require("fs");
const path = require("path");
if (process.argv[2] === "debug") process.exit(0);
const picture = process.argv.join("\\n").match(/: (\\/.*picture-1\\.png)/)[1];
const result = { picture, bytes: fs.readFileSync(picture).toString("base64") };
const attempt = (name, act) => { try { act(); result[name] = "ok"; } catch (error) { result[name] = error.code || "error"; } };
attempt("chmod", () => fs.chmodSync(picture, 0o600));
attempt("write", () => fs.writeFileSync(picture, "x"));
attempt("add", () => fs.writeFileSync(path.join(path.dirname(picture), "mine.txt"), "x"));
attempt("unlink", () => fs.unlinkSync(picture));
attempt("rename", () => fs.renameSync(path.dirname(picture), path.dirname(picture) + "-moved"));
const message = JSON.stringify({ status: "completed", summary: JSON.stringify(result), filesChanged: [], testsAdded: [], blockedReason: "" });
if (${JSON.stringify(tool)} === "claude") console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: message }));
else {
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: message } }));
  console.log(JSON.stringify({ type: "turn.completed" }));
}
`,
    );
    chmodSync(fake, 0o755);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
  });

  it("reads it by the path in its prompt, can do nothing else to it, and it is gone after the step", async () => {
    const runner = createRunner();
    const pictures = pictureSource(async () => new Response(new Uint8Array(PNG)), { tmp });
    const executor = createExecutor(workerConfig(), runner, claudeAgent(fake), codexAgent(fake, { sourceHome: operatorHome, tmp, runner }), pictures);

    const outcome = await executor.execute({
      task: claimedTask({ namedFiles: { files: [{ fileId: FILE, from: "description" }], more: false } }),
      worktreePath: worktree,
      worktreeDir: recordDir(worktree),
      brief: { provider: tool, prompt: "do it", capability: "edit", model: "m", fallbackModel: "", timeoutMs: 60_000 },
    });

    if (outcome.kind !== "result") throw new Error(`no result: ${JSON.stringify(outcome)}`);
    const seen = JSON.parse(outcome.result.summary) as Record<string, string>;
    expect(Buffer.from(seen.bytes, "base64")).toEqual(PNG);
    expect(seen).toMatchObject({ chmod: "EPERM", write: expect.stringMatching(/^(EPERM|EACCES)$/), add: "EPERM", unlink: "EPERM", rename: "EPERM" });
    expect(seen.picture.startsWith(`${tmp}/cp-pictures-`)).toBe(true);
    expect(existsSync(seen.picture)).toBe(false);
    expect(readdirSync(tmp)).toEqual([]);
    expect(readdirSync(worktree)).toEqual([]);
  });
});
