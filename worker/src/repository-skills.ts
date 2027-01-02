import { Runner } from "./exec.js";
import { blobsFromBatch, Git, gitIn, nulFields, Unreadable } from "./hidden-files.js";
import { admitFiles, admitSkills, isSkillName, keptForPeople, LeftOut, leftOutNote, OVER_FILE_LIMIT, Skill, SKILL_ENTRY, SKILL_LIMITS, SkillFile } from "./skills.js";

const SKILL_FOLDERS = [".claude/skills", ".agents/skills"];

const ENTRY = /^(\d{6}) \w+ ([0-9a-f]+)\t(.*)$/s;
const MAX_LINK_BYTES = 1024;
const MAX_LINKS_FOLLOWED = 40;
// git reads a blob whole; past this a SKILL.md is not opened even to see whom it is for
const MAX_ENTRY_BYTES = 1024 * 1024;
// Counted before anything is read: a few links to each other's folders name files without end
const MAX_ENTRIES = 200;
const MAX_ENTRIES_A_FOLDER = 2000;
// The two folders are often copies of each other, and only what is left of them is held to the limit
const MAX_READ = SKILL_LIMITS.skills * SKILL_FOLDERS.length;

const LEADS_OUT = "a link that leads out of the repository";
const LEADS_NOWHERE = "a link to nothing in the repository";
const GOES_ROUND = "a link that leads back to itself";
const UNREADABLE_HEADER = "its header cannot be read; write plain key: value lines between ---";
const SUBMODULE = "a submodule, which the worker does not read";

interface Folder {
  kind: "folder";
  children: Map<string, Entry>;
}
type Entry = Folder | { kind: "file"; sha: string } | { kind: "link"; sha: string; target?: string } | { kind: "submodule" };
type Resolved = Exclude<Entry, { kind: "link" }>;
type Located = { entry: Resolved; path: string[] } | { why: string };

interface Found {
  skill: Omit<Skill, "files" | "name" | "description">;
  folder: string;
  files: { path: string; sha: string }[];
  leftOut: LeftOut[];
}

/** The skills of one commit, and what of them cannot be taken. Never of the worktree, which a step can change. */
export async function skillsAtCommit(
  runner: Runner,
  gitPath: string,
  worktreePath: string,
  sha: string,
  repository?: string,
  address = "",
): Promise<{ skills: Skill[]; leftOut: LeftOut[] }> {
  const git = gitIn(runner, gitPath, worktreePath);
  try {
    const { found, leftOut } = findSkills(await treeOf(git, sha), { address, commit: sha }, repository, repository && worktreePath);
    const sizes = await sizesOf(git, found.flatMap(({ files }) => files.map((file) => file.sha)));
    const read: { skill?: Skill; leftOut: LeftOut[] }[] = [];
    for (const each of found) read.push(await readSkill(git, each, sizes));
    const skills = read.flatMap(({ skill }) => skill ?? []);
    const { withheld } = keptForPeople(skills);
    for (const each of read) if (!each.skill || !withheld.has(each.skill)) leftOut.push(...each.leftOut);
    return { skills, leftOut };
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error;
    return { skills: [], leftOut: [{ what: repository ? `${repository}: the repository's skills` : "the repository's skills", why: error.message }] };
  }
}

/**
 * What every step of a run is given, read once at its start; what was left out is said on the task. The
 * skills people chose for the agent come first, so no repository can take their place under a limit.
 */
export async function skillsForRun(
  runner: Runner,
  gitPath: string,
  checkouts: readonly { path: string; baseSha: string; repository?: string; address?: string }[],
  noted: (note: string) => Promise<void>,
  chosen: readonly Skill[] = [],
): Promise<Skill[]> {
  const read: { skills: Skill[]; leftOut: LeftOut[] }[] = [];
  for (const { path, baseSha, repository, address } of checkouts) read.push(await skillsAtCommit(runner, gitPath, path, baseSha, repository, address));
  const { skills, leftOut } = admitSkills([...chosen, ...read.flatMap((each) => each.skills)]);
  const note = leftOutNote([...read.flatMap((each) => each.leftOut), ...leftOut]);
  if (note) await noted(note);
  return skills;
}

async function treeOf(git: Git, sha: string): Promise<Folder> {
  const root: Folder = { kind: "folder", children: new Map() };
  const entries = nulFields(await git("ls-tree", ["ls-tree", "-r", "-z", "--full-tree", sha]))
    .map((line) => ENTRY.exec(line))
    .filter((entry): entry is RegExpExecArray => entry !== null)
    .map(([, mode, blob, path]) => ({ mode, blob, path }));
  if (!entries.some(({ path }) => SKILL_FOLDERS.some((folder) => path.split("/")[0] === folder.split("/")[0]))) return root;

  const links = entries.filter(({ mode }) => mode === "120000").map(({ blob }) => blob);
  const sizes = await sizesOf(git, links);
  const short = [...new Set(links)].filter((blob) => (sizes.get(blob) ?? Infinity) <= MAX_LINK_BYTES);
  const targets = new Map((await contentsOf(git, short)).map((target, index) => [short[index], target.toString("utf8")]));

  for (const { mode, blob, path } of entries) {
    const segments = path.split("/");
    const name = segments.pop()!;
    let folder = root;
    for (const segment of segments) {
      const next = folder.children.get(segment);
      if (next?.kind === "folder") {
        folder = next;
        continue;
      }
      const made: Folder = { kind: "folder", children: new Map() };
      folder.children.set(segment, made);
      folder = made;
    }
    folder.children.set(name, entryOf(mode, blob, targets.get(blob)));
  }
  return root;
}

function entryOf(mode: string, sha: string, target?: string): Entry {
  if (mode === "120000") return { kind: "link", sha, target };
  return mode === "160000" ? { kind: "submodule" } : { kind: "file", sha };
}

function locate(root: Folder, path: string[]): Located {
  const at: { name: string; folder: Folder }[] = [];
  const todo = [...path];
  let entry: Resolved = root;
  let followed = 0;
  while (todo.length > 0) {
    const name = todo.shift()!;
    if (name === "" || name === ".") continue;
    if (name === "..") {
      const parent = at.pop();
      if (!parent) return { why: LEADS_OUT };
      entry = parent.folder;
      continue;
    }
    const next: Entry | undefined = entry.kind === "folder" ? entry.children.get(name) : undefined;
    if (!next || entry.kind !== "folder") return { why: LEADS_NOWHERE };
    if (next.kind !== "link") {
      at.push({ name, folder: entry });
      entry = next;
      continue;
    }
    followed += 1;
    if (followed > MAX_LINKS_FOLLOWED) return { why: GOES_ROUND };
    if (next.target === undefined) return { why: LEADS_NOWHERE };
    if (next.target.startsWith("/")) return { why: LEADS_OUT };
    todo.unshift(...next.target.split("/"));
  }
  return { entry, path: at.map(({ name }) => name) };
}

const sorted = (folder: Folder): [string, Entry][] =>
  [...folder.children].sort(([a], [b]) => Number(b === SKILL_ENTRY) - Number(a === SKILL_ENTRY) || (a < b ? -1 : 1));

function findSkills(root: Folder, commit: { address: string; commit: string }, repository?: string, checkout?: string): { found: Found[]; leftOut: LeftOut[] } {
  const found: Found[] = [];
  const leftOut: LeftOut[] = [];
  const seen = new Set<string>();
  const label = (path: string) => (repository ? `${repository}: ${path}` : path);

  for (const folder of SKILL_FOLDERS) {
    const at = locate(root, folder.split("/"));
    if ("why" in at) {
      if (at.why !== LEADS_NOWHERE) leftOut.push({ what: label(folder), why: at.why });
      continue;
    }
    if (at.entry.kind !== "folder") continue;

    const budget = { left: MAX_ENTRIES_A_FOLDER };
    for (const [name] of sorted(at.entry)) {
      if (budget.left <= 0) {
        leftOut.push({ what: label(folder), why: `only its first ${MAX_ENTRIES_A_FOLDER} entries were looked at` });
        break;
      }
      budget.left -= 1;
      const from = `${folder}/${name}`;
      const skill = locate(root, [...at.path, name]);
      if ("why" in skill || skill.entry.kind === "submodule") {
        leftOut.push({ what: label(from), why: "why" in skill ? skill.why : SUBMODULE });
        continue;
      }
      if (skill.entry.kind !== "folder" || !skill.entry.children.has(SKILL_ENTRY)) continue;
      const key = skill.path.join("/");
      if (seen.has(key)) continue;
      seen.add(key);
      if (found.length >= MAX_READ) {
        leftOut.push({ what: label(from), why: `over the limit of ${SKILL_LIMITS.skills} skills in a run` });
        continue;
      }
      const collected: Found = { skill: { from, repository, checkout, origin: { kind: "repository", path: from, ...commit } }, folder: name, files: [], leftOut: [] };
      collect(root, skill.entry, skill.path, label(from), collected, budget);
      found.push(collected);
    }
  }
  return { found, leftOut };
}

function collect(root: Folder, folder: Folder, path: string[], label: string, into: Found, budget: { left: number }): void {
  let looked = 0;
  let stopped = false;
  const walk = (at: Folder, atPath: string[], shown: string[], above: ReadonlySet<string>): void => {
    for (const [name, entry] of sorted(at)) {
      if (looked >= MAX_ENTRIES || budget.left <= 0) {
        if (!stopped) into.leftOut.push({ what: label, why: `only its first ${looked} entries were looked at` });
        stopped = true;
        return;
      }
      looked += 1;
      budget.left -= 1;
      const here = [...shown, name];
      const what = `${label}/${here.join("/")}`;
      const target = entry.kind === "link" ? locate(root, [...atPath, name]) : { entry, path: [...atPath, name] };
      if ("why" in target) into.leftOut.push({ what, why: target.why });
      else if (target.entry.kind === "submodule") into.leftOut.push({ what, why: SUBMODULE });
      else if (target.entry.kind === "file") into.files.push({ path: here.join("/"), sha: target.entry.sha });
      else if (above.has(target.path.join("/"))) into.leftOut.push({ what, why: GOES_ROUND });
      else walk(target.entry, target.path, here, new Set([...above, target.path.join("/")]));
    }
  };
  walk(folder, path, [], new Set([path.join("/")]));
}

async function sizesOf(git: Git, blobs: string[]): Promise<Map<string, number>> {
  const asked = [...new Set(blobs)];
  if (asked.length === 0) return new Map();
  const answer = await git("cat-file", ["cat-file", "--batch-check=%(objectname) %(objectsize)"], { stdin: asked.map((blob) => `${blob}\n`).join("") });
  const sizes = answer.split("\n").map((line) => line.split(" ")).filter(([, size]) => /^\d+$/.test(size ?? ""));
  return new Map(sizes.map(([blob, size]) => [blob, Number(size)]));
}

async function contentsOf(git: Git, blobs: string[]): Promise<Buffer[]> {
  if (blobs.length === 0) return [];
  return blobsFromBatch(await git("cat-file", ["cat-file", "--batch"], { stdin: blobs.map((blob) => `${blob}\n`).join(""), bytes: true }), blobs.length);
}

async function readSkill(git: Git, found: Found, sizes: ReadonlyMap<string, number>): Promise<{ skill?: Skill; leftOut: LeftOut[] }> {
  const label = found.skill.repository ? `${found.skill.repository}: ${found.skill.from}` : found.skill.from;
  const small = found.files.filter(({ path, sha }) => {
    const size = sizes.get(sha);
    if (size !== undefined && size <= SKILL_LIMITS.fileBytes) return true;
    found.leftOut.push({ what: `${label}/${path}`, why: size === undefined ? "git could not read it" : OVER_FILE_LIMIT });
    return false;
  });
  const contents = await contentsOf(git, small.map(({ sha }) => sha));
  const read: SkillFile[] = small.map(({ path }, index) => ({ path, content: contents[index] }));
  const entry = read.find(({ path }) => path === SKILL_ENTRY)?.content;
  const said = entry ? header(entry.toString("utf8")) : header(await startOfLongEntry(git, found, sizes), true);
  if (!said && entry) return { leftOut: [{ what: label, why: UNREADABLE_HEADER }] };
  const skill: Skill = {
    ...found.skill,
    name: said?.name !== undefined && isSkillName(said.name) ? said.name : found.folder,
    aliases: [found.folder, ...(said?.name?.trim() ? [said.name] : [])],
    description: said?.description ?? "",
    forPeople: KEPT_FOR_PEOPLE.test(said?.["disable-model-invocation"] ?? ""),
    files: read,
  };
  // Held to the limits before the next one is read, so that a hundred skills are not all in memory whole
  const { files, leftOut } = admitFiles(skill);
  // Copied, for each is a view of everything that was read with it
  const own = files.map(({ path, content }) => ({ path, content: Buffer.from(content) }));
  return { skill: { ...skill, files: own }, leftOut: [...found.leftOut, ...leftOut] };
}

// Left out for its size, and still the place where its author says whom it is for
async function startOfLongEntry(git: Git, found: Found, sizes: ReadonlyMap<string, number>): Promise<string> {
  const sha = found.files.find(({ path }) => path === SKILL_ENTRY)?.sha;
  if (sha === undefined || (sizes.get(sha) ?? Infinity) > MAX_ENTRY_BYTES) return "";
  const [content] = await contentsOf(git, [sha]);
  return content.subarray(0, SKILL_LIMITS.fileBytes).toString("utf8");
}

function scalar(written: string): string {
  const double = /^"((?:[^"\\]|\\.)*)"/.exec(written);
  if (double) {
    try {
      return String(JSON.parse(double[0]));
    } catch {
      return double[1];
    }
  }
  const single = /^'((?:[^']|'')*)'/.exec(written);
  if (single) return single[1].replaceAll("''", "'");
  const comment = written.startsWith("#") ? 0 : written.search(/\s#/);
  return comment === -1 ? written : written.slice(0, comment);
}

const KEYS = ["name", "description", "disable-model-invocation"] as const;
type Header = Partial<Record<(typeof KEYS)[number], string>>;

// Neither reads past the start of a line: a header may be 256 KB of one
const KEY = /^(["']?)(name|description|disable-model-invocation)\1[ \t]*:(?=\s|$)/;
const KEPT_FOR_PEOPLE = /^(?:true|yes|on)$/i;
const STARTS_A_KEY = /^["'\p{L}\p{N}_]/u;
const BLOCK = /^[|>][+\-\d]*(?:\s|$)/;

/**
 * What the worker needs from the top of a SKILL.md. They are lines of text, not a reason for a YAML
 * parser; a header written any other way is null, which is not the same as having none. `cut` is for
 * the start of a longer text, whose header may not end in it.
 */
export function header(text: string, cut = false): Header | null {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0].trimEnd() !== "---") return /^---(?:\s|$)/.test(text.trimStart()) ? null : {};
  const closed = lines.findIndex((line, index) => index > 0 && line.trimEnd() === "---");
  if (closed === -1 && !cut) return null;
  const end = closed === -1 ? lines.length : closed;
  const first = lines.slice(1, end).find((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));
  if (first !== undefined && !(STARTS_A_KEY.test(first) && first.includes(":"))) return null;
  const said: Header = {};
  for (let at = 1; at < end; at += 1) {
    const key = KEY.exec(lines[at]);
    if (!key) continue;
    const value = lines[at].slice(key[0].length).trim();
    const further: string[] = [];
    while (at + 1 < end && /^(?:\s|$)/.test(lines[at + 1])) further.push(lines[(at += 1)].trim());
    const block = BLOCK.test(value);
    const joined = [...(block ? [] : [value]), ...further].filter(Boolean).join(" ");
    said[key[2] as keyof Header] = block ? joined : scalar(joined);
  }
  return said;
}
