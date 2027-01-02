import { hasControlCharacters } from "./identifiers";
import { SKILL_ENTRY_FILE } from "./skill-rules";

const ADDRESS_MAX = 1000;
const OWNER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const REPOSITORY = /^[A-Za-z0-9._-]{1,100}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface SkillAddress {
  owner: string;
  repo: string;
  /** What follows `/tree/`: a branch, tag or commit and then a folder, with nothing to say where one ends */
  rest: string[];
}

export type ParsedAddress = { ok: true; value: SkillAddress } | { ok: false; error: string };

const isSegment = (text: string) => text !== "" && text !== "." && text !== ".." && !/[/\\]/.test(text) && text.isWellFormed() && !hasControlCharacters(text);

export const isCommit = (value: unknown): value is string => typeof value === "string" && COMMIT.test(value);

export function isRepositoryPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= ADDRESS_MAX && value.split("/").every(isSegment);
}

export const encodedPath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

function decoded(segment: string): string | null {
  try {
    const text = decodeURIComponent(segment);
    return isSegment(text) ? text : null;
  } catch {
    return null;
  }
}

/**
 * Read from the text as it was pasted: `new URL` would already have folded `a/../b` and `%2e%2e` into an
 * address that looks clean.
 */
export function parseSkillAddress(raw: unknown, site: string): ParsedAddress {
  const notAnAddress = { ok: false, error: `Paste an address like ${site}/owner/repository.` } as const;
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text || text.length > ADDRESS_MAX || /[\s\\]/.test(text) || hasControlCharacters(text)) return notAnAddress;
  if (text.slice(0, site.length + 1).toLowerCase() !== `${site.toLowerCase()}/`) return notAnAddress;

  const path = text.slice(site.length + 1).split(/[?#]/)[0].replace(/\/$/, "");
  const segments = path.split("/").map(decoded);
  if (!segments.every((segment) => segment !== null)) return notAnAddress;
  const [owner, named, kind, ...rest] = segments;
  const repo = named?.replace(/\.git$/, "");
  if (!owner || !repo || !OWNER.test(owner) || !REPOSITORY.test(repo) || repo === "." || repo === "..") return notAnAddress;

  if (kind === undefined) return { ok: true, value: { owner, repo, rest: [] } };
  if (kind === "tree" && rest.length > 0) return { ok: true, value: { owner, repo, rest } };
  if (kind === "blob" && rest.length > 1 && rest.at(-1) === SKILL_ENTRY_FILE) {
    return { ok: true, value: { owner, repo, rest: rest.slice(0, -1) } };
  }
  return { ok: false, error: "Paste the address of a repository or of a folder in it." };
}
