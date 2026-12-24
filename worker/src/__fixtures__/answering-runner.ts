import { CommandResult, Runner } from "../exec.js";
import { SANDBOX_COMMAND } from "../sandbox.js";

function noAnswer(command: string, result: CommandResult, timeoutMs: number): string | undefined {
  if (result.machineFault) return `the machine's fault: ${result.machineFault}`;
  if (result.timedOut) return `killed at its ${timeoutMs} ms limit`;
  if (result.code === -1) return `it never started, or a signal ended it: ${result.stderr.trim() || "nothing on stderr"}`;
  if (command === SANDBOX_COMMAND && result.code !== 0 && result.stderr.startsWith("sandbox-exec: ")) {
    return `sandbox-exec did not start it: ${result.stderr.trim()}`;
  }
  return undefined;
}

// For a test that reads "nothing was written" or "nothing was printed" as the sandbox refusing: a
// command that was killed or never ran leaves the same nothing behind, so here it throws instead.
export function answering(runner: Runner): Runner {
  return {
    async run(command, args, opts) {
      const result = await runner.run(command, args, opts);
      const reason = noAnswer(command, result, opts.timeoutMs);
      if (reason) throw new Error(`no answer, ${reason}, from: ${[command, ...args].join(" ").slice(-200)}`);
      return result;
    },
  };
}

const DUMP_END = "end-of-dump";

export async function inLaunchServicesDump(
  runner: Runner,
  lsregister: string,
  bundleId: string,
  opts: { cwd: string; timeoutMs: number },
): Promise<boolean> {
  const dump = await answering(runner).run("/bin/sh", ["-c", `"$1" -dump && echo ${DUMP_END}`, "sh", lsregister], opts);
  if (dump.code !== 0) throw new Error(`lsregister -dump failed (exit ${dump.code}): ${dump.stderr.trim()}`);
  const lines = dump.stdout.trimEnd().split("\n");
  if (lines.pop() !== DUMP_END) throw new Error("lsregister -dump was cut short");
  const identifiers = lines.filter((line) => line.startsWith("identifier:")).map((line) => line.slice("identifier:".length).trim());
  if (identifiers.length === 0) throw new Error("lsregister -dump listed no bundle at all");
  return identifiers.includes(bundleId);
}
