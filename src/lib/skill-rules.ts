import { stripControlCharacters } from "./identifiers";
import { formatFileSize } from "./storage-size";
import type { SkillSource } from "@/types";

const KB = 1024;

const exact = (bytes: number) => `${formatFileSize(bytes)} (${bytes.toLocaleString("en-US")} bytes)`;

export const SKILL_FILE_MAX_BYTES = 64 * KB;
export const SKILL_MAX_FILES = 20;
export const SKILL_MAX_BYTES = 256 * KB;
export const LIBRARY_MAX_SKILLS = 30;
export const LIBRARY_MAX_BYTES = 1024 * KB;
export const SKILL_NAME_MAX = 64;
export const SKILL_DESCRIPTION_MAX = 1024;
export const SKILL_PATH_MAX = 200;
export const SKILL_ENTRY_FILE = "SKILL.md";

// A board's own list of rules is rendered as a skill under this name (BP-1277)
export const RESERVED_SKILL_NAMES: readonly string[] = ["board-rules"];

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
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

function nameProblem(name: string): string | null {
  if (!name) return "A skill needs a name";
  if (name.length > SKILL_NAME_MAX) return `A skill's name may have at most ${SKILL_NAME_MAX} characters`;
  if (!NAME.test(name)) return "A skill's name is lower-case letters, digits and single hyphens, such as release-notes";
  if (RESERVED_SKILL_NAMES.includes(name)) return `${name} is kept for a board's own rules; choose another name`;
  return null;
}

function pathProblem(path: string): string | null {
  if (!path) return "Every file needs a name";
  if (path.length > SKILL_PATH_MAX) return `A file's name may have at most ${SKILL_PATH_MAX} characters`;
  if (!path.split("/").every((segment) => PATH_SEGMENT.test(segment))) {
    return `${quoted(path)} is not a file name a skill can hold: use letters, digits, dots, hyphens and underscores, with / between folders, starting with a letter, a digit or an underscore`;
  }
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

function filesProblem(files: readonly SkillFile[]): string | null {
  if (files.length > SKILL_MAX_FILES) return `A skill may hold at most ${SKILL_MAX_FILES} files; this one has ${files.length}`;
  for (const { path, text } of files) {
    const problem = pathProblem(path);
    if (problem) return problem;
    if (text.includes("\0")) return `${path} is not a text file`;
    const bytes = textBytes(text);
    if (bytes > SKILL_FILE_MAX_BYTES) {
      return `${path} is ${exact(bytes)}; a file may have at most ${formatFileSize(SKILL_FILE_MAX_BYTES)}`;
    }
  }
  const clash = clashingPath(files.map((file) => file.path));
  if (clash) return `${clash} clashes with another file of this skill`;
  if (!files.find((file) => file.path === SKILL_ENTRY_FILE)?.text.trim()) return `A skill needs instructions, in ${SKILL_ENTRY_FILE}`;
  const total = filesBytes(files);
  if (total > SKILL_MAX_BYTES) {
    return `The files take ${exact(total)} together; a skill may take at most ${formatFileSize(SKILL_MAX_BYTES)}`;
  }
  return null;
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
    description: stripControlCharacters(description.replace(/\s+/g, " ")).trim(),
    files: files.map((file) => ({ path: file.path.trim(), text: file.text })),
  };
  const problem =
    nameProblem(draft.name) ??
    (!draft.description
      ? "A skill needs a description: what it does and when to use it"
      : draft.description.length > SKILL_DESCRIPTION_MAX
        ? `A skill's description may have at most ${SKILL_DESCRIPTION_MAX} characters`
        : null) ??
    filesProblem(draft.files);
  return problem ? refused(problem) : { ok: true, draft };
}

export function libraryProblem(skills: number, bytes: number): string | null {
  if (skills > LIBRARY_MAX_SKILLS) return `The library may hold at most ${LIBRARY_MAX_SKILLS} skills`;
  if (bytes > LIBRARY_MAX_BYTES) {
    return `The library's skills would take ${exact(bytes)} together; it may hold at most ${formatFileSize(LIBRARY_MAX_BYTES)}`;
  }
  return null;
}

export const WRITTEN_HERE: SkillSource = { kind: "manual", address: "", commit: "" };

const scalar = (block: string, key: string) => {
  const value = new RegExp(`^${key}:[ \\t]*(.+?)[ \\t]*$`, "m").exec(block)?.[1] ?? "";
  const quotes = /^"([^"\\]*)"$|^'([^']*)'$/.exec(value);
  if (quotes) return quotes[1] ?? quotes[2];
  return /^[>|"'&*[{]/.test(value) ? "" : value;
};

export function frontmatterOf(text: string): { name: string; description: string } {
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1].replace(/\r/g, "") ?? "";
  return { name: scalar(block, "name"), description: scalar(block, "description") };
}
