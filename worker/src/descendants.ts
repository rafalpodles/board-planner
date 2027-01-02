import { spawnSync } from "child_process";
import { childEnv } from "./env.js";

interface Listed {
  parent: number;
  started: string;
}

export type ProcessList = Map<number, Listed>;

const LIST_TIMEOUT_MS = 2000;

/** Empty where `ps` cannot answer, which reads as "nothing found" and so ends nothing. */
export function listProcesses(): ProcessList {
  const { status, stdout } = spawnSync("/bin/ps", ["-axo", "pid=,ppid=,lstart="], {
    env: { ...childEnv(), LC_ALL: "C" },
    encoding: "utf8",
    timeout: LIST_TIMEOUT_MS,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return status === 0 ? parseProcesses(stdout) : new Map();
}

export function parseProcesses(stdout: string): ProcessList {
  const processes: ProcessList = new Map();
  for (const line of stdout.split("\n")) {
    const [, pid, parent, started] = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line) ?? [];
    if (pid) processes.set(Number(pid), { parent: Number(parent), started });
  }
  return processes;
}

/**
 * What a spawned process started, in whatever group or session it is now (BP-1312). Known only by its
 * parents, so a process whose parent had exited before the first `look` is not found.
 */
export function createDescendants(root: number, list: () => ProcessList = listProcesses) {
  const known = new Map<number, string>();

  return {
    /** The descendants running now. The start time tells one from a later process given its pid. */
    look(): number[] {
      const processes = list();
      if (processes.size === 0) return [];
      for (const [pid, started] of known) {
        if (processes.get(pid)?.started !== started) known.delete(pid);
      }
      const family = new Set(known.keys());
      if (processes.get(root)?.parent === process.pid) family.add(root);
      for (let size = -1; size !== family.size; ) {
        size = family.size;
        for (const [pid, { parent }] of processes) if (family.has(parent)) family.add(pid);
      }
      family.delete(root);
      for (const pid of family) known.set(pid, processes.get(pid)!.started);
      return [...family];
    },
  };
}
