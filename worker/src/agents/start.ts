import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentEnv } from "../env.js";
import { CommandResult, Runner } from "../exec.js";
import { SANDBOX_COMMAND } from "../sandbox.js";
import { confineAgent } from "../sealed-home.js";
import { removeTree } from "../worktree-disk.js";
import { CodingAgent } from "./agent.js";

const START_TIMEOUT_MS = 20_000;

const CANNOT_START = "does not start inside this worker's sandbox";

export const cannotStartReason = (agent: CodingAgent["id"], why: string): string => `${agent} ${CANNOT_START}: ${why}`;

export const saysCannotStart = (agent: CodingAgent["id"], detail: string): boolean => detail.startsWith(`${agent} ${CANNOT_START}`);

const firstLine = (text: string): string => text.trim().split("\n")[0].slice(0, 200);

export type Start = { started: true } | { started: false; reason: string; timedOut: boolean };

/**
 * Whether a coding CLI starts confined the way a step confines it: `--version`, with a home of its own, so
 * neither a login nor a model is asked for. What could not be tried counts as started, since it says
 * nothing about the CLI.
 */
export async function startConfined(
  agent: Pick<CodingAgent, "id" | "tool" | "path" | "sessionReadable">,
  runner: Runner,
  env: NodeJS.ProcessEnv = agentEnv(),
): Promise<Start> {
  let root = "";
  try {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cp-start-probe-")));
    const home = join(root, "home");
    mkdirSync(home);

    const spawn = confineAgent(agent, ["--version"], { writable: [root], readable: [] }, env);
    if ("refusal" in spawn) return { started: false, reason: cannotStartReason(agent.id, spawn.refusal), timedOut: false };
    if (spawn.command !== SANDBOX_COMMAND) return { started: true };

    const result = await runner.run(spawn.command, spawn.args, {
      cwd: root,
      timeoutMs: START_TIMEOUT_MS,
      env: { ...env, HOME: home, CFFIXED_USER_HOME: home, CODEX_HOME: home, TMPDIR: root },
    });
    if (result.machineFault || (result.code === 0 && !result.timedOut)) return { started: true };
    const why = result.timedOut
      ? `it did not answer within ${START_TIMEOUT_MS / 1000}s`
      : firstLine(result.stderr) || firstLine(result.stdout) || `it exited ${result.code}`;
    return { started: false, reason: cannotStartReason(agent.id, why), timedOut: result.timedOut };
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
  const start = await startConfined(agent, runner);
  if (start.started || start.timedOut) return "";
  agent.cannotStart(start.reason);
  return start.reason;
}
