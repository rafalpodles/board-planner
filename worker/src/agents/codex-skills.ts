import { readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { quoteName } from "../quote.js";

const FOLDERS = [".agents/skills", ".codex/skills"];
const ADMIN_FOLDER = "/etc/codex/skills";
// How deep Codex 0.167.0 looks: breadth first, past a SKILL.md and into node_modules, links to folders
// followed and hidden folders passed over. It stops at 2000 folders, this at more
const DEPTH = 6;
const MAX_FOLDERS = 5_000;
// The checkout's and the machine's travel in one argument, which Linux holds to 128 KB
const MAX_BYTES = 50_000;

export type SkillsOff = { setting: string } | { refusal: string; ofTheCheckout: boolean };

class CannotList extends Error {}

const ancestorsOf = (path: string): string[] => (dirname(path) === path ? [path] : [path, ...ancestorsOf(dirname(path))]);

const isWithin = (path: string, dir: string): boolean => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

// JSON's escapes are TOML's too, but for the one control character JSON leaves as it is
const tomlString = (text: string): string => JSON.stringify(text).replaceAll("\u007f", "\\u007f");

const switchedOff = (path: string): string => `{path=${tomlString(path)},enabled=false}`;

/**
 * The setting that switches off every skill Codex would find from this checkout, so that none of them
 * can be loaded by anything a prompt holds, however it names one; or why they cannot all be named.
 */
export function everySkillOff(checkout: string, home?: string, maxFolders = MAX_FOLDERS): SkillsOff {
  const inCheckout = FOLDERS.map((folder) => join(checkout, folder));
  const ofTheMachine = [...ancestorsOf(dirname(checkout)).flatMap((dir) => FOLDERS.map((folder) => join(dir, folder))), ...(home ? [join(home, FOLDERS[0])] : []), ADMIN_FOLDER];
  const files = new Set<string>();
  for (const [roots, within] of [[inCheckout, checkout], [ofTheMachine, undefined]] as const) {
    try {
      for (const path of skillsUnder(roots, maxFolders, within)) files.add(path);
    } catch (error) {
      if (!(error instanceof CannotList)) throw error;
      return { refusal: `codex cannot be kept from the skills ${within ? "in this checkout" : "on this machine"}: ${error.message}`, ofTheCheckout: within !== undefined };
    }
  }
  return { setting: `skills.config=[${[...files].map(switchedOff).join(",")}]` };
}

/** `within` is the folder no link may lead out of: what is behind one is not the checkout's to have listed. */
function skillsUnder(roots: readonly string[], maxFolders: number, within?: string): Set<string> {
  const files = new Set<string>();
  const wall = within && (realOf(within) ?? within);
  for (const root of roots) {
    const shown = quoteName(within ? relative(within, root) : root);
    const seen = new Set<string>();
    let level = [root];
    for (let depth = 0; depth <= DEPTH && level.length > 0; depth += 1) {
      const next: string[] = [];
      for (const folder of level) {
        const real = realOf(folder);
        if (!real || seen.has(real)) continue;
        if (wall && !isWithin(real, wall)) {
          if (!isFolder(real)) continue;
          throw new CannotList(`a link in ${shown} leads out of the checkout`);
        }
        seen.add(real);
        if (seen.size > maxFolders) throw new CannotList(`${shown} holds over ${maxFolders} folders`);
        for (const entry of entriesOf(real)) {
          const path = join(real, entry.name);
          if (entry.name === "SKILL.md") files.add(realOf(path) ?? path);
          if ((entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith(".")) next.push(path);
        }
      }
      level = next;
    }
  }
  if (Buffer.byteLength([...files].map(switchedOff).join(",")) > MAX_BYTES) throw new CannotList(`their paths are over ${MAX_BYTES / 1000} KB`);
  return files;
}

// A folder that is not there, or is shut to this user, is so to Codex as well
function realOf(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function entriesOf(folder: string) {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
}
