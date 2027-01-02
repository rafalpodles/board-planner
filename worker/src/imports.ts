import { posix } from "node:path";

import { asOnDisk } from "./disk-name.js";
import { isAgentInstructionPath } from "./gates/protected-paths.js";
import { LinkTree, MAX_PATH, opener } from "./links.js";

const MAX_HOPS = 5;
/** Far above what a repository writes, and read in a fraction of a second. */
export const MAX_IMPORTS = 20_000;
const IMPORT = /(?:^|\s)@((?:\\\s|[^\s`]){1,4096})/g;
const AFTER_A_NAME = new Set(".,;:)");

function withoutPunctuation(name: string): string {
  let end = name.length;
  while (end > 0 && AFTER_A_NAME.has(name[end - 1])) end -= 1;
  return name.slice(0, end);
}

/** What the imports of a text can name: with or without the punctuation after one, and the file a `#` picks a part of. */
function namesIn(text: string): string[] {
  const names = new Set<string>();
  for (const [, written] of text.matchAll(IMPORT)) {
    const name = written.replace(/\\(?=\s)/g, "");
    for (const each of [name, withoutPunctuation(name), name.split("#", 1)[0]]) {
      if (each.length <= MAX_PATH && !each.startsWith("/")) names.add(posix.normalize(each));
    }
    if (names.size > MAX_IMPORTS) break;
  }
  return [...names];
}

/**
 * Which of the changed paths an instruction file pulls in with `@`, at any remove, or a link on the way to one.
 * Read by name, so a file that is gone or new counts as well. Null where there are more imports than it follows.
 */
export async function changedImports(tree: LinkTree, changed: string[], read: (paths: string[]) => Promise<string[]>): Promise<string[] | null> {
  const opened = opener(tree);
  const onDisk = new Map(tree.paths.map((path) => [asOnDisk(path), path]));
  const imported = new Set<string>();
  const seen = new Set<string>();
  const namesOf = new Map<string, string[]>();
  let followed = 0;
  let reading = tree.paths.filter((path) => isAgentInstructionPath(path) && /\.md$/i.test(path)).map(asOnDisk);
  for (let hop = 0; hop < MAX_HOPS && reading.length > 0; hop += 1) {
    const files = [...new Set(reading)].flatMap((name) => {
      const at = opened(name).at;
      const path = onDisk.get(at);
      return path === undefined ? [] : [{ name, at, path }];
    });
    const unread = [...new Set(files.map(({ path }) => path))].filter((path) => !namesOf.has(path));
    const texts = unread.length > 0 ? await read(unread) : [];
    for (const [index, path] of unread.entries()) namesOf.set(path, namesIn(texts[index] ?? ""));

    reading = [];
    for (const { name, at, path } of files) {
      for (const folder of new Set([posix.dirname(name), posix.dirname(at)])) {
        const known = `${path}\0${opened(folder).at}`;
        // One folder under two names leads to the same files, except upwards
        const names = namesOf.get(path)!.filter((each) => !seen.has(known) || each.startsWith("../"));
        seen.add(known);
        for (const each of names) {
          followed += 1;
          if (followed > MAX_IMPORTS) return null;
          const target = asOnDisk(posix.join(folder, each));
          if (target.length > MAX_PATH) continue;
          const { at: file, through } = opened(target);
          for (const one of [target, file, ...through]) imported.add(one);
          reading.push(target);
        }
      }
    }
  }
  return [...new Set(changed)].filter((path) => imported.has(asOnDisk(path)));
}
