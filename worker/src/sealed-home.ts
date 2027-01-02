import { realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { agentEnv } from "./env.js";
import type { CodingAgent } from "./agents/agent.js";
import { confineTool, Confinement, directoryHolds, linksOnTheWay, RecordedDir } from "./sandbox.js";

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The homes to shut: this account's, and the one this process runs under if that is another. */
export function realHomes(source?: NodeJS.ProcessEnv): string[] {
  const running = (source ? source.HOME : agentEnv().HOME) ?? "";
  return [...new Set([real(userInfo().homedir), ...(running ? [real(running)] : [])])];
}

/**
 * What stays readable under a shut home besides what the caller names: the worker's own PATH. A
 * toolchain's `bin` brings its `lib` and `libexec`, which is where an nvm's npm keeps its code, and no
 * more: `~/.cargo/bin` must not open `~/.cargo/credentials.toml`. Nothing at or above a home, however
 * the PATH got there, because that would open all of it, and no entry that is a file, or a link to one.
 */
export function sealedHomesFor(readable: string[], source?: NodeJS.ProcessEnv): { homes: string[]; readable: string[]; walked: string[] } {
  const homes = realHomes(source);
  const walked = ((source ? source.PATH : agentEnv().PATH) ?? "").split(delimiter).filter((entry) => isAbsolute(entry) && isDirectory(entry));
  const path = walked.map(real);
  const beside = path.filter((entry) => basename(entry) === "bin").flatMap((entry) => [join(dirname(entry), "lib"), join(dirname(entry), "libexec")]);
  const opened = [...new Set([...readable, ...path, ...beside])];
  return { homes, readable: opened.filter((entry) => !homes.some((home) => directoryHolds(entry, home))), walked };
}

/** The directory a program really lives in, which a CLI's own files sit beside. */
export const programDirectory = (path: string): string => dirname(real(path));

// The operator's links are followed, `~/.claude` kept in a dotfiles folder for one; a link in a folder of the run's is not
function sessionPaths(paths: string[], ofTheRun: string[]): string[] {
  return paths.filter((path) => !linksOnTheWay(path)?.some((link) => ofTheRun.some((dir) => directoryHolds(dir, link))));
}

/** The one way a coding CLI is confined: for a step, for the review gate, and to see whether it starts at all. */
export function confineAgent(
  agent: Pick<CodingAgent, "tool" | "path" | "sessionReadable">,
  args: string[],
  dirs: { writable: (string | RecordedDir)[]; readable: string[] },
  source?: NodeJS.ProcessEnv,
): Confinement {
  const ofTheRun = [...dirs.writable.map((dir) => (typeof dir === "string" ? real(dir) : dir.path)), ...dirs.readable];
  const session = sessionPaths(agent.sessionReadable(), ofTheRun);
  const sealed = sealedHomesFor([...session.map(real), ...dirs.readable], source);
  return confineTool(agent.tool, agent.path, args, {
    writable: dirs.writable,
    sealedHomes: { ...sealed, walked: [...sealed.walked, ...session], keychain: true },
  });
}
