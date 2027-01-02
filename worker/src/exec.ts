import { ChildProcess, spawn } from "child_process";
import { createDescendants } from "./descendants.js";
import { childEnv, unconfinedAgentAllowed } from "./env.js";
import { createReaper, markConfinedSpawn, Reaper, SpawnMarker, workerMarkFor, writableIn } from "./reap.js";
import { SANDBOX_COMMAND } from "./sandbox.js";

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  // A confined spawn left a process this runner could not kill, or could not look for one: nothing
  // after it may trust the worktree, so every caller reports it as the machine's fault
  machineFault?: string;
}

export interface RunOpts {
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  stdin?: string;
  // latin1 maps each byte to one character, so `Buffer.from(stdout, "latin1")` is the bytes the
  // child wrote; utf8 turns an invalid byte into U+FFFD and the length stops meaning anything
  stdoutEncoding?: "utf8" | "latin1";
  // Observing only, and only additive: CommandResult.stdout still carries every chunk this saw, so
  // nothing downstream reads a different output because an observer was attached. Without it the
  // whole run is invisible until it ends, which for a 30-minute task is the entire point missed.
  onStdout?: (chunk: string) => void;
  /** Keeps only about this many of the last characters of stdout, for a command that can print without end */
  lastStdoutChars?: number;
}

export interface Runner {
  run(command: string, args: string[], opts: RunOpts): Promise<CommandResult>;
  /**
   * Adopts `stateDir` as this worker's identity for every later confined spawn, and kills whatever an
   * earlier process of the same worker confined and left running. Empty when nothing is left.
   */
  reapLeftovers?(stateDir: string): Promise<string>;
}

const SIGKILL_GRACE_MS = 5000;
const STDIO_DRAIN_GRACE_MS = 200;

// Every child below is spawned into a process group of its own, so -pid reaches the git, npm and
// test runners `claude -p` spawns underneath itself. Signalling only the direct child leaves those
// running inside a worktree the pipeline removes the moment this run resolves.
export function killGroup(
  child: Pick<ChildProcess, "pid" | "kill">,
  signal: NodeJS.Signals
): void {
  const { pid } = child;
  // -0 is 0, which is every process in the worker's own group — the worker included. A child that
  // never spawned has no pid at all. Neither has a group of its own to signal.
  if (!pid || pid < 0) {
    child.kill(signal);
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch (error) {
    // ESRCH is the ordinary case, not a failure: the group is gone because the child exited
    // between the decision to kill it and the kill itself. Anything else falls back to the direct
    // child rather than throwing — both callers run from a timer or an abort listener, where a
    // throw is an uncaught exception that ends the worker.
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ESRCH") child.kill(signal);
  }
}

function killProcess(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // gone already, or not this user's to end
  }
}

export interface RunnerOptions {
  reaper?: Reaper;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

/** False for a command the runner refused to start, which cannot have spent anything. */
export function wasStarted(result: CommandResult): boolean {
  return !result.machineFault || result.stdout !== "";
}

function faulted(machineFault: string): CommandResult {
  return { code: -1, stdout: "", stderr: machineFault, timedOut: false, machineFault };
}

const notSpawned = (error: unknown): string =>
  (error as NodeJS.ErrnoException | undefined)?.code === "E2BIG" ? "the command and what it is told are longer than this system allows" : String(error);

let processReaper: Reaper | undefined;

export function createRunner(options: RunnerOptions = {}): Runner {
  const direct: Runner = {
    run(command, args, opts) {
      return new Promise((resolve) => {
        let settled = false;
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let timer: NodeJS.Timeout | undefined;
        let killTimer: NodeJS.Timeout | undefined;
        let drainTimer: NodeJS.Timeout | undefined;
        let onAbort: (() => void) | undefined;
        let endLeftovers: (() => void) | undefined;

        function clearTimers(): void {
          if (timer) clearTimeout(timer);
          if (killTimer) clearTimeout(killTimer);
          if (drainTimer) clearTimeout(drainTimer);
          if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
        }

        function settle(result: CommandResult): void {
          if (settled) return;
          settled = true;
          clearTimers();
          endLeftovers?.();
          resolve(result);
        }

        try {
          // spawn's own `signal` option is deliberately not used: it rejects the moment abort() is
          // called, leaving a child that ignores SIGTERM alive inside the worktree the pipeline is
          // about to remove. An abort escalates on the same path a timeout does.
          const child = spawn(command, args, {
            cwd: opts.cwd,
            env: opts.env ?? childEnv(),
            stdio: ["pipe", "pipe", "pipe"],
            // Makes the child a process group leader so killGroup has a group to reach. Never
            // unref'd to go with it: the promise settles off this child's own exit, which the
            // event loop still has to stay alive to hear. stdio stays piped, so detaching costs
            // the child only its controlling terminal, which nothing here was reading anyway.
            detached: true,
          });

          let terminating = false;
          function terminate(): void {
            if (terminating) return;
            terminating = true;
            // The reaper finds what a confined command leaves, wherever it went
            const descendants = command !== SANDBOX_COMMAND && child.pid ? createDescendants(child.pid) : undefined;
            descendants?.look();
            endLeftovers = () => {
              const running = descendants?.look() ?? [];
              killGroup(child, "SIGKILL");
              running.forEach(killProcess);
            };
            killGroup(child, "SIGTERM");
            killTimer = setTimeout(endLeftovers, SIGKILL_GRACE_MS);
          }

          timer = setTimeout(() => {
            timedOut = true;
            terminate();
          }, opts.timeoutMs);

          if (opts.signal?.aborted) {
            terminate();
          } else if (opts.signal) {
            onAbort = terminate;
            opts.signal.addEventListener("abort", onAbort, { once: true });
          }

          // stdio is "pipe" for stdin too, so it must always be ended — otherwise a child that
          // reads it to EOF hangs until timeoutMs, where "ignore" used to give instant EOF
          child.stdin.on("error", () => {});
          child.stdin.end(opts.stdin);

          // Without this a multibyte character split across a 64KB pipe boundary decodes to two
          // replacement characters — in the accumulated stdout the run is classified from, not just
          // in what an observer sees
          child.stdout.setEncoding(opts.stdoutEncoding ?? "utf8");
          child.stderr.setEncoding("utf8");

          child.stdout.on("data", (chunk: Buffer | string) => {
            const text = chunk.toString();
            stdout += text;
            const { lastStdoutChars: last } = opts;
            if (last && stdout.length > 2 * last) stdout = stdout.slice(-last);
            if (!opts.onStdout) return;
            try {
              opts.onStdout(text);
            } catch {
              // this runs inside a stream handler, where a throw is an uncaught exception that
              // takes the whole worker down — watching a run must not be able to end it
            }
          });
          child.stderr.on("data", (chunk: Buffer | string) => {
            stderr += chunk.toString();
          });

          child.on("error", (error) => {
            settle({ code: -1, stdout, stderr: notSpawned(error), timedOut });
          });

          // "close" also waits for stdout/stderr EOF, which never comes if a grandchild inherited
          // these pipes and outlives this child (e.g. a gate's npm spawning its own children).
          // Settle on "exit" instead, giving "close" a short window to still land the full output.
          child.on("exit", (code) => {
            if (settled) return;
            drainTimer = setTimeout(() => {
              settle({ code: code ?? -1, stdout, stderr, timedOut });
            }, STDIO_DRAIN_GRACE_MS);
          });

          child.on("close", (code) => {
            settle({ code: code ?? -1, stdout, stderr, timedOut });
          });
        } catch (error) {
          settle({ code: -1, stdout: "", stderr: notSpawned(error), timedOut: false });
        }
      });
    },
  };

  let reaper = options.reaper;
  let workerMark: SpawnMarker | undefined;
  const unreaped = new Set<SpawnMarker>();

  function theReaper(): Reaper {
    return (reaper ??= processReaper ??= createReaper());
  }

  async function reap(marker: SpawnMarker): Promise<string> {
    const outcome = await theReaper().reap(marker);
    if (outcome.ok) {
      unreaped.delete(marker);
      return "";
    }
    unreaped.add(marker);
    return `a process a confined step started may still be running: ${outcome.reason}`;
  }

  return {
    async reapLeftovers(stateDir) {
      // Where confine never wraps anything there is no mark to look for, and no helper to build
      if ((options.platform ?? process.platform) !== "darwin" || unconfinedAgentAllowed(options.env)) return "";
      workerMark = workerMarkFor(stateDir);
      const unavailable = await theReaper().ready([]);
      if (unavailable) return unavailable;
      const outcome = await theReaper().reap(workerMark);
      return outcome.ok ? "" : `a process an earlier run of this worker confined may still be running: ${outcome.reason}`;
    },

    async run(command, args, opts) {
      if (command !== SANDBOX_COMMAND) return direct.run(command, args, opts);

      for (const marker of [...unreaped]) {
        const fault = await reap(marker);
        if (fault) return faulted(fault);
      }
      const unavailable = await theReaper().ready(writableIn(args));
      if (unavailable) return faulted(unavailable);
      const marked = markConfinedSpawn(args, undefined, workerMark);
      if ("refusal" in marked) return faulted(marked.refusal);

      const result = await direct.run(command, marked.args, opts);
      const fault = await reap(marked.marker);
      return fault ? { ...result, machineFault: fault } : result;
    },
  };
}
