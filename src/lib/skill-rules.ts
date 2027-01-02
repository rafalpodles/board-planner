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
  /\.(?:sh|bash|zsh|ksh|csh|fish|ps1|psm1|bat|cmd|vbs|applescript|awk|tcl|py|pyw|ipynb|rb|pl|pm|php|lua|r|jl|jsx?|mjs|cjs|tsx?|mts|cts|go|rs|java|kts?|groovy|gradle|scala|swift|dart|exs?|c|cc|cpp|h|hpp|cs|mk)$|(?:^|\/)(?:Makefile|Rakefile|Justfile)$/i;
// Marks that turn text round on the screen and characters no screen draws: the reader would not see what is saved.
// The joiners U+200C and U+200D, the emoji marks U+FE0E and U+FE0F, a form feed, as licences have, and a byte
// order mark at the start are ordinary text.
const UNSEEN =
  /[\0-\x08\v\x0E-\x1F\x7F-\x9F\u00AD\u034F\u061C\u115F\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0D\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]|(?<!^)\uFEFF/u;

export const isScript = (path: string, text = "") => SCRIPT_TYPES.test(path) || text.startsWith("#!");

export function unseenProblem(path: string, text: string): string | null {
  const at = text.search(UNSEEN);
  return at === -1 ? null : `${path} has hidden characters on line ${text.slice(0, at).split("\n").length}`;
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
  const binary = files.find((file) => file.text.includes("\0"));
  return (
    sizesProblem(files.map(({ path, text }) => ({ path, bytes: textBytes(text) }))) ??
    (binary ? `${binary.path} is not a text file` : null) ??
    files.reduce<string | null>((found, { path, text }) => found ?? unseenProblem(path, text), null) ??
    (files.find((file) => file.path === SKILL_ENTRY_FILE)?.text.trim() ? null : `A skill needs instructions, in ${SKILL_ENTRY_FILE}`)
  );
}

const oneLine = (description: string) => stripControlCharacters(description.replace(/\s+/g, " ")).trim();

export function descriptionProblem(description: string): string | null {
  if (!description) return "A skill needs a description";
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
  const block = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1].replace(/\r/g, "") ?? "";
  return { name: scalar(block, "name"), description: scalar(block, "description") };
}
