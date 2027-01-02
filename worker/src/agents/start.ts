import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandResult, Runner } from "../exec.js";
import { SANDBOX_COMMAND } from "../sandbox.js";
import { confineAgent } from "../sealed-home.js";
import { removeTree } from "../worktree-disk.js";
import { CodingAgent } from "./agent.js";

const START_TIMEOUT_MS = 20_000;

const CANNOT_START = "does not start inside this worker's sandbox";

export const cannotStartReason = (agent: CodingAgent["id"], why: string): string => `${agent} ${CANNOT_START}: ${why}`;

export const saysCannotStart = (agent: CodingAgent["id"], detail: string): boolean => detail.startsWith(`${agent} ${CANNOT_START}`);

// Or "No such file or directory" about a file that is there sends its reader the wrong way
const SESSION_SHUT = " (this check keeps ~/.claude and the Keychain shut)";

const firstLine = (text: string): string => text.trim().split("\n")[0].slice(0, 200);

export type Start = { started: true } | { started: false; reason: string; timedOut: boolean };

/**
 * Whether a coding CLI starts as a step starts it: `--version`, in the environment and the profile of a
 * step that may write least, in empty folders where the worktree and the run's own home would be. Its
 * session stays shut, so no login is read. What could not be tried counts as started, since it says
 * nothing about the CLI.
 */
export async function startConfined(
  agent: CodingAgent,
  runner: Runner,
  { env, signal }: { env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<Start> {
  let root = "";
  try {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cp-start-probe-")));
    const [home, worktree] = [join(root, "home"), join(root, "worktree")];
    for (const dir of [home, worktree]) mkdirSync(dir);

    const spawn = confineAgent(
      agent,
      agent.runIn(home),
      ["--version"],
      { writable: agent.worktreeWritable("read-only") ? [worktree] : [], readable: [worktree], session: "shut" },
      env,
    );
    if ("refusal" in spawn) return { started: false, reason: cannotStartReason(agent.id, spawn.refusal), timedOut: false };
    if (spawn.command !== SANDBOX_COMMAND) return { started: true };

    const result = await runner.run(spawn.command, spawn.args, { cwd: worktree, timeoutMs: START_TIMEOUT_MS, env: spawn.env, signal });
    if (result.machineFault || (result.code === 0 && !result.timedOut)) return { started: true };
    const why = result.timedOut
      ? `it did not answer within ${START_TIMEOUT_MS / 1000}s`
      : firstLine(result.stderr) || firstLine(result.stdout) || `it exited ${result.code}`;
    return { started: false, reason: cannotStartReason(agent.id, `${why}${agent.id === "claude" ? SESSION_SHUT : ""}`), timedOut: result.timedOut };
  } catch {
    return { started: true };
  } finally {
    if (root) removeTree(root);
  }
}

/**
 * Why a failed run was the machine's: the CLI does not start here. Asked of the machine and never read
 * from the run, whose exit code and output are the agent's to choose, so neither earns an attempt back.
 */
export async function startFault(agent: CodingAgent, runner: Runner, failed: CommandResult, signal?: AbortSignal): Promise<string> {
  if (failed.code === 0 || failed.timedOut || signal?.aborted) return "";
  const start = await startConfined(agent, runner, { signal });
  if (start.started || start.timedOut || signal?.aborted) return "";
  agent.cannotStart(start.reason);
  return start.reason;
}
