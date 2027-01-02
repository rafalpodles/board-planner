import { stripControlCharacters } from "./identifiers";
import { formatFileSize } from "./storage-size";
import type { SkillSource } from "@/types";

const KB = 1024;
const MB = 1024 * KB;

export const SKILL_FILE_MAX_BYTES = 256 * KB;
export const SKILL_MAX_FILES = 80;
export const SKILL_MAX_BYTES = 2 * MB;
// JSON writes a line end, a quote or a backslash as two characters, so a skill of nothing else is twice its size
export const SKILL_BODY_MAX_BYTES = 2 * SKILL_MAX_BYTES + 64 * KB;
export const LIBRARY_MAX_SKILLS = 30;
export const LIBRARY_MAX_BYTES = 10 * MB;
// They travel with every task a worker takes. Room for two of the largest
export const AGENT_SKILLS_MAX_BYTES = 4 * MB;
export const SKILL_NAME_MAX = 64;
export const SKILL_DESCRIPTION_MAX = 1024;
export const SKILL_PATH_MAX = 200;
export const SKILL_ENTRY_FILE = "SKILL.md";

// A board's own list of rules is rendered as a skill under this name (BP-1277)
export const RESERVED_SKILL_NAMES: readonly string[] = ["board-rules"];

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// What a coding agent reads or runs by itself once the folder is on a machine: its instruction files and a second
// skill anywhere, Codex's metadata with MCP servers and a plugin's hooks and monitors at the top. A name that begins
// with a dot is refused by PATH_SEGMENT.
const LOADED_ANYWHERE = new Set(["claude.md", "claude.local.md", "agents.md", "agents.override.md", "gemini.md", "skill.md"]);
const LOADED_AT_THE_TOP = new Set(["agents/openai.yaml", "hooks/hooks.json", "monitors/monitors.json"]);

const SCRIPT_TYPES =
  /\.(?:sh|bash|zsh|ksh|csh|fish|ps1|psm1|bat|cmd|vbs|applescript|awk|tcl|py|pyw|ipynb|rb|pl|pm|php|lua|r|jl|jsx?|mjs|cjs|tsx?|mts|cts|go|rs|java|kts?|groovy|gradle|scala|swift|dart|exs?|c|cc|cpp|h|hpp|cs|mk|command|bats)$|(?:^|\/)(?:(?:Make|Rake|Just)file|Dockerfile(?:\.[\w-]+)?)$/i;
// What no screen draws, what turns text round, and what ends a line for an interpreter but not for the reader: nobody
// would see what is saved. An emoji may have its own marks, and a joiner to the next one; a file may begin with a
// byte order mark and a line with a form feed, as sources and licences have: further in, Python forgets the indentation.
const UNSEEN =
  /[\0-\x08\v\x0E-\x1F\x7F-\x9F\u2028\u2029\uFFF9-\uFFFB]|\r(?!\n)|(?<!^|\n)\f|(?<!^)\uFEFF|(?<!\p{Extended_Pictographic}|[#*\d](?=\uFE0F\u20E3))[\uFE0E\uFE0F]|(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D|\u200D(?!\p{Extended_Pictographic})|(?![\u200D\uFE0E\uFE0F\uFEFF])\p{Default_Ignorable_Code_Point}/u;

// Claude Code runs these while it loads a skill, before anybody is asked: a command in backticks after a `!` that
// begins a word, and a block opened with three backticks and a `!`. What it fills in (`$1`, `${NAME}`) may be empty;
// another `$name` is filled in only where the header has `arguments`.
function runsAtLoad(names: string): RegExp {
  const filledIn = String.raw`(?:\$(?:\{[^{}$\n]*\}|(?:${names})(?:\[[^\[\]$\n]*\])?))*`;
  return new RegExp(`(?<!\\S)${filledIn}!${filledIn}\`[^\`]+\`|\`${filledIn}\`${filledIn}\`${filledIn}!`);
}
const RUNS_AT_LOAD = runsAtLoad(String.raw`ARGUMENTS|\d+`);
const RUNS_AT_LOAD_NAMED = runsAtLoad(String.raw`\w+`);
const NAMES_ARGUMENTS = /^arguments\s*:/im;
const HEADER = /^\uFEFF?---[^\S\n]*\n([\s\S]*?)\n---[^\S\n]*(?:\n|$)/;
const HEADER_BEGINS = /^\uFEFF?\s*---[^\S\n]*(?:\n|$)/;
const HEADER_FIELD = /^([A-Za-z_][\w.-]*)\s*:(?:\s|$)/;

export const isScript = (path: string, text = "") => SCRIPT_TYPES.test(path) || text.startsWith("#!");

export function unseenProblem(path: string, text: string): string | null {
  const at = text.search(UNSEEN);
  return at === -1 ? null : `${path} has hidden characters on line ${text.slice(0, at).split("\n").length}`;
}

// Only `name: value` lines and what is indented under them, so that no other way to write a field goes unseen
function headerProblem(text: string): string | null {
  if (!HEADER_BEGINS.test(text)) return null;
  const unclear = (line: number) => `${SKILL_ENTRY_FILE} has an unclear header on line ${line}`;
  const block = HEADER.exec(text)?.[1];
  if (block === undefined) return unclear(1);
  let inField = false;
  for (const [at, line] of block.split("\n").entries()) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const field = HEADER_FIELD.exec(line)?.[1];
    if (field?.toLowerCase() === "hooks") return `${SKILL_ENTRY_FILE} sets up hooks on line ${at + 2}`;
    if (!field && !(inField && /^(?:[ \t]|-\s)/.test(line))) return unclear(at + 2);
    inField = true;
  }
  return null;
}

/** What an agent would run as it loads the skill, and not by its own decision */
export function entryProblem(text: string): string | null {
  const unix = text.replace(/\r\n/g, "\n");
  const found = (NAMES_ARGUMENTS.test(HEADER.exec(unix)?.[1] ?? "") ? RUNS_AT_LOAD_NAMED : RUNS_AT_LOAD).exec(unix);
  const command = found && `${SKILL_ENTRY_FILE} runs a command as it loads, on line ${unix.slice(0, found.index).split("\n").length}`;
  return headerProblem(unix) ?? command;
}

const PATH_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

export interface SkillFile {
  path: string;
  text: string;
}

export interface SkillDraft {
  name: string;
  description: string;
  files: SkillFile[];
}

export function textBytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function filesBytes(files: readonly SkillFile[]): number {
  return files.reduce((sum, file) => sum + textBytes(file.text), 0);
}

const quoted = (text: string) => `"${stripControlCharacters(text).slice(0, SKILL_PATH_MAX)}"`;

export function nameProblem(name: string): string | null {
  if (!name) return "A skill needs a name";
  if (name.length > SKILL_NAME_MAX) return `The name may have at most ${SKILL_NAME_MAX} characters`;
  if (!NAME.test(name)) return "Use lower-case letters, digits and single hyphens in the name";
  if (RESERVED_SKILL_NAMES.includes(name)) return `${name} is reserved. Choose another name`;
  return null;
}

export function pathProblem(path: string): string | null {
  if (!path) return "Every file needs a name";
  if (path.length > SKILL_PATH_MAX) return `A file name may have at most ${SKILL_PATH_MAX} characters`;
  if (!path.split("/").every((segment) => PATH_SEGMENT.test(segment))) {
    return `${quoted(path)} is not valid. Use letters, digits, dots, hyphens and underscores.`;
  }
  const key = path.toLowerCase();
  const isLoaded = LOADED_AT_THE_TOP.has(key) || (path !== SKILL_ENTRY_FILE && LOADED_ANYWHERE.has(key.split("/").at(-1) ?? ""));
  if (isLoaded) return `${path} is a name agents load on their own. Choose another.`;
  return null;
}

// Two names that differ in case are one file on a Mac, and a name cannot be both a file and a folder
function clashingPath(paths: readonly string[]): string | null {
  const files = new Set<string>();
  for (const path of paths) {
    const key = path.toLowerCase();
    if (files.has(key)) return path;
    files.add(key);
  }
  return paths.find((path) => {
    const folders = path.toLowerCase().split("/").slice(0, -1);
    return folders.some((_, at) => files.has(folders.slice(0, at + 1).join("/")));
  }) ?? null;
}

export function sizesProblem(files: readonly { path: string; bytes: number }[]): string | null {
  if (files.length > SKILL_MAX_FILES) return `A skill may hold at most ${SKILL_MAX_FILES} files`;
  for (const { path, bytes } of files) {
    const problem = pathProblem(path);
    if (problem) return problem;
    if (bytes > SKILL_FILE_MAX_BYTES) return `${path} is too large: at most ${formatFileSize(SKILL_FILE_MAX_BYTES)}`;
  }
  const clash = clashingPath(files.map((file) => file.path));
  if (clash) return `${clash} clashes with another file`;
  if (files.reduce((sum, file) => sum + file.bytes, 0) > SKILL_MAX_BYTES) {
    return `The files are too large together: at most ${formatFileSize(SKILL_MAX_BYTES)}`;
  }
  return null;
}

function filesProblem(files: readonly SkillFile[]): string | null {
  const instructions = files.find((file) => file.path === SKILL_ENTRY_FILE)?.text ?? "";
  const binary = files.find((file) => file.text.includes("\0"));
  return (
    sizesProblem(files.map(({ path, text }) => ({ path, bytes: textBytes(text) }))) ??
    (binary ? `${binary.path} is not a text file` : null) ??
    files.reduce<string | null>((found, { path, text }) => found ?? unseenProblem(path, text), null) ??
    (instructions.trim() ? entryProblem(instructions) : `A skill needs instructions, in ${SKILL_ENTRY_FILE}`)
  );
}

const oneLine = (description: string) => stripControlCharacters(description.replace(/\s+/g, " ")).trim();

export function descriptionProblem(description: string): string | null {
  if (!description) return "A skill needs a description";
  // An escape in the front matter is plain text in the file and a hidden character once it is read
  if (unseenProblem("", description)) return "The description has hidden characters";
  if (RUNS_AT_LOAD.test(description)) return "The description runs a command as it loads";
  return description.length > SKILL_DESCRIPTION_MAX ? `The description may have at most ${SKILL_DESCRIPTION_MAX} characters` : null;
}

export type ParsedSkill = { ok: true; draft: SkillDraft } | { ok: false; error: string };

const refused = (error: string): ParsedSkill => ({ ok: false, error });

export function parseSkillDraft(raw: unknown): ParsedSkill {
  const { name, description, files } = (raw ?? {}) as Record<string, unknown>;
  if (typeof name !== "string") return refused("A skill needs a name");
  if (typeof description !== "string") return refused("A skill needs a description");
  if (!Array.isArray(files)) return refused("A skill's files must be a list");
  const readable = files.every(
    (file): file is SkillFile => !!file && typeof file === "object" && typeof file.path === "string" && typeof file.text === "string"
  );
  if (!readable) return refused("Every file needs a path and its text");

  const draft: SkillDraft = {
    name: name.trim(),
    description: oneLine(description),
    files: files.map((file) => ({ path: file.path.trim(), text: file.text })),
  };
  const problem = nameProblem(draft.name) ?? descriptionProblem(draft.description) ?? filesProblem(draft.files);
  return problem ? refused(problem) : { ok: true, draft };
}

export function libraryProblem(skills: number, bytes: number): string | null {
  if (skills > LIBRARY_MAX_SKILLS) return `The library may hold at most ${LIBRARY_MAX_SKILLS} skills`;
  if (bytes > LIBRARY_MAX_BYTES) return `The library may hold at most ${formatFileSize(LIBRARY_MAX_BYTES)}`;
  return null;
}

/** The same refusals in the few words a list of skills has room for */
export const inShort = (problem: string) =>
  problem.replace("The library may hold", "No room:").replace("The files are too large together", "Too large");

export const WRITTEN_HERE: SkillSource = { kind: "manual", address: "", commit: "" };

function unquoted(value: string): string {
  if (/^"(?:[^"\\]|\\.)*"$/.test(value)) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return "";
    }
  }
  if (/^'(?:[^']|'')*'$/.test(value)) return value.slice(1, -1).replace(/''/g, "'");
  return /^["'&*[{!]/.test(value) ? "" : value.replace(/\s#.*$/, "");
}

// The value may go on over the indented lines under its key, folded (`>`) or not
function scalar(block: string, key: string): string {
  const lines = block.split("\n");
  const at = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (at === -1) return "";
  const first = lines[at].slice(key.length + 1).trim();
  const after = lines.slice(at + 1);
  const end = after.findIndex((line) => /^\S/.test(line));
  const rest = (end === -1 ? after : after.slice(0, end)).map((line) => line.trim());
  if (/^[>|][-+\d]*(?:\s+#.*)?$/.test(first)) return oneLine(rest.join(" "));
  return oneLine(unquoted([first, ...rest].join(" ").trim()));
}

export function frontmatterOf(text: string): { name: string; description: string } {
  const block = HEADER.exec(text.replace(/\r\n/g, "\n"))?.[1] ?? "";
  return { name: scalar(block, "name"), description: scalar(block, "description") };
}

/** SKILL.md without its header. An agent gets the name and the description, and no other field there has an effect */
export const instructionsOf = (text: string) => text.replace(HEADER, "").replace(/^\uFEFF/, "").trimStart();

/** Why a skill of the library may not reach an agent: it was saved before a rule it breaks */
export function unusableSkill(skill: SkillDraft): string | null {
  const parsed = parseSkillDraft(skill);
  return parsed.ok ? null : `${skill.name} cannot be used. ${parsed.error}.`;
}
