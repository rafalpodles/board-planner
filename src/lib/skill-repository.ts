import { createHash } from "node:crypto";
import { GITHUB_DESTINATION, GitHubRateLimited, GitHubRefused, refusal, spokeForGitHub } from "./github";
import { githubApiBase, githubWebBase } from "./github-host";
import { hasControlCharacters } from "./identifiers";
import { readBodyBytes } from "./request-body";
import { MAX_RESPONSE_BYTES, readBoundedJson, safeFetch } from "./safe-fetch";
import { encodedPath, isCommit, isRepositoryPath, parseSkillAddress, type SkillAddress } from "./skill-address";
import {
  descriptionProblem,
  frontmatterOf,
  nameProblem,
  pathProblem,
  SKILL_ENTRY_FILE,
  SKILL_FILE_MAX_BYTES,
  sizesProblem,
  type SkillDraft,
} from "./skill-rules";
import type { FoundSkill, FoundSkills } from "@/types";

export const MAX_FOUND_SKILLS = 100;
const LISTED_LEFT_OUT = 50;
const AT_ONCE = 8;
const TIMEOUT_MS = 15_000;
// Some 60,000 files
const TREE_MAX_BYTES = 16 * 1024 * 1024;
const HOSTED_API = "https://api.github.com";

const TEXT_TYPES = /\.(?:md|markdown|txt|json|jsonl|ya?ml|toml|csv|tsv|xml)$|(?:^|\/)(?:LICEN[CS]E|NOTICE|COPYING)$/i;
const SCRIPT_TYPES = /\.(?:sh|bash|zsh|fish|ps1|bat|cmd|py|ipynb|rb|pl|php|lua|r|jsx?|mjs|cjs|tsx?|mts|cts|go|rs|java|kts?|swift|c|cc|cpp|cs)$/i;
// Marks that turn text round on the screen, and letters that no screen draws: the reader would not see what is saved
const UNSEEN = /[\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/u;

/** A refusal in words for the person, with the status it is answered with */
export class SkillSourceRefused extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const refuse = (message: string, status = 400) => new SkillSourceRefused(status, message);

/** What to answer for a failure on the way to GitHub; `null` for one that is this instance's own */
export function sourceFailure(error: unknown, now = Date.now()): { status: number; error: string } | null {
  if (error instanceof SkillSourceRefused) return { status: error.status, error: error.message };
  if (error instanceof GitHubRateLimited) {
    const minutes = Math.max(1, Math.ceil((error.until.getTime() - now) / 60_000));
    return { status: 429, error: `GitHub takes no more requests now. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.` };
  }
  return spokeForGitHub(error) ? { status: 502, error: "GitHub could not be read. Try again." } : null;
}

type Repository = Pick<SkillAddress, "owner" | "repo">;

// No token, ever: what is read here is shown to people who may have no access to a private repository
async function ask(url: string, accept: string): Promise<Response> {
  const response = await safeFetch(url, { headers: { Accept: accept }, signal: AbortSignal.timeout(TIMEOUT_MS) }, GITHUB_DESTINATION);
  if (!response.ok) throw await refusal(response, true);
  return response;
}

async function askApi<T>({ owner, repo }: Repository, path: string, accept = "application/vnd.github+json", maxBytes = MAX_RESPONSE_BYTES): Promise<T> {
  return readBoundedJson<T>(await ask(`${githubApiBase()}/repos/${owner}/${repo}${path}`, accept), maxBytes);
}

const answered = (error: unknown, ...statuses: number[]) => error instanceof GitHubRefused && statuses.includes(error.status);

const orElse = async <T, U>(request: Promise<T>, statuses: number[], fallback: () => U): Promise<T | U> => {
  try {
    return await request;
  } catch (error) {
    if (answered(error, ...statuses)) return fallback();
    throw error;
  }
};

async function publicRepository(address: Repository): Promise<Repository & { branch: string }> {
  const found = await orElse(
    askApi<{ full_name?: unknown; private?: unknown; visibility?: unknown; default_branch?: unknown }>(address, ""),
    [401, 403, 404, 451],
    () => null
  );
  const isPublic = found?.private === false && (found.visibility === undefined || found.visibility === "public");
  // GitHub answers the same for a private repository and for none
  if (!isPublic) throw refuse("There is no public repository there. Add a private skill with New Skill.");
  const named = parseSkillAddress(`${githubWebBase()}/${found.full_name}`, githubWebBase());
  if (!named.ok || !isRepositoryPath(found.default_branch)) throw new SyntaxError("GitHub answered without the repository's name");
  return { owner: named.value.owner, repo: named.value.repo, branch: found.default_branch };
}

interface Revision {
  ref?: string;
  commit: string;
  folder: string;
}

interface GitRef {
  ref: string;
  object: { sha: string; type: string };
}

// A branch may hold a slash, so the ones that start like the address are listed and the one that fits is taken.
// Only `heads` and `tags`: `pull/7/head` would show a stranger's text under this repository's name.
async function namedRevision(repository: Repository, kind: "heads" | "tags", rest: string[]): Promise<Revision | null> {
  const refs = await orElse(
    askApi<GitRef[]>(repository, `/git/matching-refs/${kind}/${encodeURIComponent(rest[0])}`),
    [404, 409],
    () => []
  );
  const wanted = `${rest.join("/")}/`;
  const match = refs
    .map(({ ref, object }) => ({ name: ref.slice(`refs/${kind}/`.length), object }))
    .find(({ name }) => wanted.startsWith(`${name}/`));
  if (!match) return null;
  const target = match.object.type === "tag" ? (await askApi<GitRef>(repository, `/git/tags/${match.object.sha}`)).object : match.object;
  if (target.type !== "commit" || !isCommit(target.sha)) return null;
  return { ref: match.name, commit: target.sha, folder: wanted.slice(match.name.length + 1, -1) };
}

// GitHub serves a fork's commits under the repository they were forked from, so one is taken only when the
// repository's own branch has it
async function commitRevision(repository: Repository & { branch: string }, rest: string[]): Promise<Revision | null> {
  if (!/^[0-9a-f]{7,64}$/i.test(rest[0])) return null;
  const found = await orElse(askApi<{ sha: string }>(repository, `/commits/${rest[0]}?per_page=1`), [404, 409, 422], () => null);
  if (!isCommit(found?.sha) || !found.sha.startsWith(rest[0].toLowerCase())) return null;
  const range = `${encodeURIComponent(repository.branch)}...${found.sha}`;
  const compared = await orElse(askApi<{ status?: unknown }>(repository, `/compare/${range}?per_page=1`), [404], () => null);
  if (compared?.status !== "behind" && compared?.status !== "identical") {
    throw refuse(`That commit is not on ${repository.branch}. Paste the address of a branch.`);
  }
  return { commit: found.sha, folder: rest.slice(1).join("/") };
}

interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
  size: number;
}

const isTreeEntry = (entry: Partial<TreeEntry> | null): entry is TreeEntry =>
  typeof entry?.path === "string" && typeof entry.mode === "string" && isCommit(entry.sha) && (entry.type === "commit" || typeof entry.size === "number");

async function filesAt(repository: Repository, commit: string, folder: string): Promise<TreeEntry[]> {
  let tree = commit;
  if (folder) {
    const at = await orElse(
      askApi<{ type?: unknown; sha?: unknown }>(repository, `/contents/${encodedPath(folder)}?ref=${commit}`, "application/vnd.github.object+json"),
      [404],
      () => null
    );
    if (at?.type !== "dir" || !isCommit(at.sha)) throw refuse("There is no such folder there.");
    tree = at.sha;
  }
  const listed = await askApi<{ truncated?: boolean; tree?: unknown[] }>(
    repository,
    `/git/trees/${tree}?recursive=1`,
    undefined,
    TREE_MAX_BYTES
  ).catch((error: unknown) => {
    // Cut at the bound above, it is no longer JSON
    if (error instanceof SyntaxError) return null;
    throw error;
  });
  if (!listed || listed.truncated || !Array.isArray(listed.tree)) throw refuse("That is too large to read whole. Paste the address of one folder.");
  return (listed.tree as Partial<TreeEntry>[])
    .filter((entry) => entry?.type !== "tree")
    .filter(isTreeEntry)
    .map((entry) => ({ ...entry, path: folder ? `${folder}/${entry.path}` : entry.path }));
}

const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const within = (folder: string, path: string) => (folder ? path.slice(folder.length + 1) : path);

function leftOutReason({ path, mode, type }: TreeEntry): string | null {
  if (type === "commit") return "Submodule";
  if (mode === "120000") return "Link";
  if (!TEXT_TYPES.test(path)) return SCRIPT_TYPES.test(path) || mode === "100755" ? "Script" : "Type not supported";
  return pathProblem(path) ? "Name not allowed" : null;
}

type Folder = Pick<FoundSkill, "path" | "files" | "bytes" | "leftOut" | "leftOutMore">;

/** Every folder with a SKILL.md of its own, each file going to the nearest one above it */
export function skillFolders(entries: readonly TreeEntry[]): Folder[] {
  const owned = new Map<string, TreeEntry[]>();
  for (const { path, type, mode } of entries) {
    const folder = parentOf(path);
    const isEntryFile = type === "blob" && mode !== "120000" && within(folder, path) === SKILL_ENTRY_FILE;
    if (isEntryFile && (folder === "" || isRepositoryPath(folder))) owned.set(folder, []);
  }
  for (const entry of entries) {
    let folder = parentOf(entry.path);
    while (folder && !owned.has(folder)) folder = parentOf(folder);
    owned.get(folder)?.push({ ...entry, path: within(folder, entry.path) });
  }
  return [...owned].map(([path, files]) => {
    const judged = files.map((file) => ({ file, reason: leftOutReason(file) }));
    const kept = judged.flatMap(({ file, reason }) => (reason ? [] : [{ path: file.path, bytes: file.size, sha: file.sha }]));
    const leftOut = judged.flatMap(({ file, reason }) => (reason && !hasControlCharacters(file.path) ? [{ path: file.path, reason }] : []));
    return {
      path,
      files: [...kept].sort((a, b) => Number(b.path === SKILL_ENTRY_FILE) - Number(a.path === SKILL_ENTRY_FILE)),
      bytes: kept.reduce((sum, file) => sum + file.bytes, 0),
      leftOut: leftOut.slice(0, LISTED_LEFT_OUT),
      leftOutMore: files.length - kept.length - Math.min(leftOut.length, LISTED_LEFT_OUT),
    };
  });
}

const blobHash = (bytes: Uint8Array, length: number) =>
  createHash(length === 64 ? "sha256" : "sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");

/** One file's text, checked against the hash the commit's tree gave for it */
export async function readSourceFile(repository: Repository, commit: string, path: string, sha: string): Promise<string> {
  const { owner, repo } = repository;
  // Not counted against the hour's requests, but it serves github.com alone
  const hosted = githubApiBase().replace(/\/+$/, "") === HOSTED_API;
  const response = await ask(
    hosted
      ? `https://raw.githubusercontent.com/${owner}/${repo}/${commit}/${encodedPath(path)}`
      : `${githubApiBase()}/repos/${owner}/${repo}/git/blobs/${sha}`,
    "application/vnd.github.raw+json"
  );
  const name = path.split("/").at(-1);
  const body = await readBodyBytes(response, SKILL_FILE_MAX_BYTES);
  if (!body.ok) throw refuse(`${name} is too large`);
  if (blobHash(body.value, sha.length) !== sha) throw new SyntaxError(`GitHub answered with another file than ${sha}`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body.value);
  } catch {
    throw refuse(`${name} is not a text file`);
  }
  if (UNSEEN.test(text)) throw refuse(`${name} has hidden characters`);
  return text;
}

async function inBatches<T, U>(items: readonly T[], work: (item: T) => Promise<U>): Promise<U[]> {
  const done: U[] = [];
  for (let at = 0; at < items.length; at += AT_ONCE) done.push(...(await Promise.all(items.slice(at, at + AT_ONCE).map(work))));
  return done;
}

const pathIn = (folder: string, path: string) => (folder ? `${folder}/${path}` : path);
const nameFrom = (repository: Repository, folder: string) => folder.split("/").at(-1) || repository.repo;

async function described(repository: Repository, commit: string, folder: Folder): Promise<FoundSkill> {
  const sizes = sizesProblem(folder.files);
  const entry = folder.files[0];
  const fallback = { ...folder, name: nameFrom(repository, folder.path), description: "" };
  if (entry.bytes > SKILL_FILE_MAX_BYTES) return { ...fallback, problem: sizes };
  let text: string;
  try {
    text = await readSourceFile(repository, commit, pathIn(folder.path, entry.path), entry.sha);
  } catch (error) {
    if (error instanceof SkillSourceRefused) return { ...fallback, problem: error.message };
    throw error;
  }
  const { name, description } = frontmatterOf(text);
  const shown = { name: name || fallback.name, description };
  return { ...folder, ...shown, problem: nameProblem(shown.name) ?? descriptionProblem(description) ?? sizes };
}

const webAddress = ({ owner, repo }: Repository) => `${githubWebBase()}/${owner}/${repo}`;

export type Look = Omit<FoundSkills, "library">;

/**
 * Three requests to GitHub for a repository and four for a folder in it; one more for a tag, and two or three
 * for a commit. The skills themselves cost none on github.com.
 */
export async function lookForSkills(raw: unknown): Promise<Look> {
  const parsed = parseSkillAddress(raw, githubWebBase());
  if (!parsed.ok) throw refuse(parsed.error);
  const repository = await publicRepository(parsed.value);
  const { rest } = parsed.value;
  const revision =
    (await namedRevision(repository, "heads", rest.length ? rest : repository.branch.split("/"))) ??
    (rest.length ? ((await namedRevision(repository, "tags", rest)) ?? (await commitRevision(repository, rest))) : null);
  const found = { address: webAddress(repository), folder: "", commit: "", skills: [] };
  if (!revision) {
    if (rest.length) throw refuse("There is no such branch or tag there.");
    return found;
  }
  const folders = skillFolders(await filesAt(repository, revision.commit, revision.folder));
  if (folders.length > MAX_FOUND_SKILLS) {
    throw refuse(`There are ${folders.length} skills there, more than ${MAX_FOUND_SKILLS}. Paste the address of one folder.`);
  }
  const skills = await inBatches(folders, (folder) => described(repository, revision.commit, folder));
  const names = new Set<string>();
  for (const skill of skills) {
    if (skill.problem) continue;
    if (names.has(skill.name)) skill.problem = "Another skill there has the same name";
    names.add(skill.name);
  }
  return { ...found, ...revision, skills };
}

export interface SkillPlace {
  address: string;
  ref?: string;
  folder: string;
  commit: string;
}

/** A place a look answered with, sent back by the page */
export function readPlace(raw: unknown): { repository: Repository; place: SkillPlace } {
  const { address, ref, folder, commit } = (raw ?? {}) as Record<string, unknown>;
  const parsed = parseSkillAddress(address, githubWebBase());
  const valid = (folder === "" || isRepositoryPath(folder)) && isCommit(commit) && (ref === undefined || isRepositoryPath(ref));
  if (!parsed.ok || parsed.value.rest.length > 0 || !valid) throw refuse("Look for the skills again.");
  return {
    repository: parsed.value,
    place: { address: webAddress(parsed.value), ...(ref === undefined ? {} : { ref }), folder, commit },
  };
}

/** The skills at a commit that was looked at, each read only when it is asked for */
export async function skillsAt(repository: Repository, { commit, folder }: SkillPlace): Promise<(path: string) => Promise<SkillDraft>> {
  const folders = new Map(skillFolders(await filesAt(repository, commit, folder)).map((skill) => [skill.path, skill]));
  return async (path) => {
    const skill = folders.get(path);
    if (!skill) throw refuse("There is no such skill there");
    const problem = sizesProblem(skill.files);
    if (problem) throw refuse(problem);
    const files = await inBatches(skill.files, async (file) => ({
      path: file.path,
      text: await readSourceFile(repository, commit, pathIn(path, file.path), file.sha),
    }));
    const { name, description } = frontmatterOf(files[0].text);
    return { name: name || nameFrom(repository, path), description, files };
  };
}
