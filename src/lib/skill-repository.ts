import { createHash } from "node:crypto";
import { GITHUB_DESTINATION, GitHubRateLimited, GitHubRefused, refusal, spokeForGitHub } from "./github";
import { githubApiBase, githubWebBase } from "./github-host";
import { hasControlCharacters } from "./identifiers";
import { organisationDomain } from "./organisation-host";
import { countInWindow, liveWindow } from "./rate-limit";
import { readBodyBytes } from "./request-body";
import { MAX_RESPONSE_BYTES, safeFetch } from "./safe-fetch";
import { encodedPath, isCommit, isRepositoryPath, parseSkillAddress, type SkillAddress } from "./skill-address";
import {
  descriptionProblem,
  entryProblem,
  frontmatterOf,
  inShort,
  isScript,
  nameProblem,
  pathProblem,
  SKILL_ENTRY_FILE,
  SKILL_FILE_MAX_BYTES,
  SKILL_MAX_FILES,
  sizesProblem,
  unseenProblem,
  type SkillDraft,
  type SkillFile,
} from "./skill-rules";
import type { FoundSkill, FoundSkills } from "@/types";

export const MAX_FOUND_SKILLS = 100;
const LISTED_LEFT_OUT = 50;
const AT_ONCE = 8;
const TIMEOUT_MS = 15_000;
export const LOOK_MS = 30_000;
const ADD_MS = 60_000;
const HOUR_MS = 60 * 60 * 1000;
// GitHub gives the whole server 60 requests an hour, so where organisations share one each has a part of them.
// Adding goes on for longer than looking: nobody is refused what they have just read.
// A check of the library ends before both, so that what it found can still be read and taken.
const CHECKS_STOP_AT = 10;
const CHECKS_STOP_AT_ALONE = 40;
export const LOOKS_STOP_AT = 20;
export const ADDS_STOP_AT = 30;
const MAX_OVERRUN = 10;
// Some 60,000 files
const TREE_MAX_BYTES = 16 * 1024 * 1024;
const HOSTED_API = "https://api.github.com";

// Told by the name, since a look reads no more than each SKILL.md. Any other file is kept and has to be text when it is read.
const BINARY_TYPES =
  /\.(?:png|jpe?g|gif|webp|bmp|ico|icns|tiff?|avif|heic|psd|ai|ttf|otf|ttc|eot|woff2?|pdf|docx?|dotx?|docm|xlsx?|xltx|xlsm|pptx?|potx|pptm|od[tsp]|pages|numbers|key|zip|gz|tgz|bz2|xz|zst|7z|rar|tar|jar|war|whl|egg|gem|nupkg|crx|vsix|skill|deb|rpm|dmg|iso|pkg|apk|mp[34]|m4[av]|wav|ogg|flac|aac|mov|avi|webm|mkv|exe|dll|so|dylib|a|o|obj|lib|bin|dat|class|py[cod]|wasm|node|db|sqlite3?|pickle|pkl|np[yz]|parquet|pth?|onnx|safetensors|h5|mo)$/i;
export const NO_FOLDER = "There is no such folder there.";
export const TOO_LARGE = "That is too large to read whole. Paste the address of one folder.";

/** A refusal in words for the person, with the status it is answered with */
export class SkillSourceRefused extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly until?: Date
  ) {
    super(message);
  }
}

export const refuse = (message: string, status = 400) => new SkillSourceRefused(status, message);

export const wholeMinutes = (until: Date, now = Date.now()) => Math.max(1, Math.ceil((until.getTime() - now) / 60_000));

function minutesUntil(until: Date, now: number): string {
  const minutes = wholeMinutes(until, now);
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/** What to answer for a failure on the way to GitHub; `null` for one that is this instance's own */
export function sourceFailure(error: unknown, now = Date.now()): { status: number; error: string } | null {
  if (error instanceof SkillSourceRefused) return { status: error.status, error: error.message };
  if (error instanceof GitHubRateLimited) {
    return { status: 429, error: `GitHub takes no more requests now. Try again in ${minutesUntil(error.until, now)}.` };
  }
  if (error instanceof Error && error.name === "TimeoutError") return { status: 502, error: "GitHub did not answer in time. Try again." };
  return spokeForGitHub(error) ? { status: 502, error: "GitHub could not be read. Try again." } : null;
}

export interface Repository extends Pick<SkillAddress, "owner" | "repo"> {
  /** Ends every request made for it together, however many there are */
  deadline?: AbortSignal;
  /** Counts one request to the API against the organisation that asked */
  count?: () => Promise<void>;
}

const tooMany = (resetAt: Date) =>
  new SkillSourceRefused(429, `Too many look-ups. Try again in ${minutesUntil(resetAt, Date.now())}.`, resetAt);

const counterKey = (organisation: unknown) => `skills-github:${organisation}`;

export async function counterFor(organisation: unknown, stopAt: number): Promise<Repository["count"]> {
  if (organisationDomain() === null) return undefined;
  const key = counterKey(organisation);
  const spent = await liveWindow(key);
  if (spent && spent.count >= stopAt) throw tooMany(spent.resetAt);
  return async () => {
    // Several begun at the same moment all found room above
    const { count, resetAt } = await countInWindow(key, HOUR_MS);
    if (count > stopAt + MAX_OVERRUN) throw tooMany(resetAt);
  };
}

/** For a check of the library, which stops at its part exactly. An organisation alone on its server has one too. */
export async function checkCounter(organisation: unknown): Promise<() => Promise<void>> {
  const stopAt = organisationDomain() === null ? CHECKS_STOP_AT_ALONE : CHECKS_STOP_AT;
  const key = counterKey(organisation);
  const spent = await liveWindow(key);
  let left = stopAt - (spent?.count ?? 0);
  let resetAt = spent?.resetAt ?? new Date(Date.now() + HOUR_MS);
  if (left <= 0) throw tooMany(resetAt);
  return async () => {
    if (left <= 0) throw tooMany(resetAt);
    left--;
    const counted = await countInWindow(key, HOUR_MS);
    resetAt = counted.resetAt;
    if (counted.count > stopAt) throw tooMany(resetAt);
  };
}

// No token, ever: what is read here is shown to people who may have no access to a private repository
async function ask(url: string, accept: string, { deadline }: Repository): Promise<Response> {
  const signal = AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(deadline ? [deadline] : [])]);
  const response = await safeFetch(url, { headers: { Accept: accept }, signal }, GITHUB_DESTINATION);
  if (!response.ok) throw await refusal(response, true);
  return response;
}

async function bytesOf(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const body = await readBodyBytes(response, maxBytes);
  if (body.ok) return body.value;
  // Refused on its declared length, it has not been read and would hold the connection
  await response.body?.cancel().catch(() => {});
  return null;
}

async function askApi<T>(repository: Repository, path: string, accept = "application/vnd.github+json", maxBytes = MAX_RESPONSE_BYTES): Promise<T> {
  await repository.count?.();
  const response = await ask(`${githubApiBase()}/repos/${repository.owner}/${repository.repo}${path}`, accept, repository);
  const body = await bytesOf(response, maxBytes);
  if (!body) throw refuse(TOO_LARGE);
  return JSON.parse(new TextDecoder().decode(body)) as T;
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
  return { ...address, owner: named.value.owner, repo: named.value.repo, branch: found.default_branch };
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

/** Every file under a tree, asked for by its hash or by a whole ref, which answers with that ref's commit */
export async function treeAt(repository: Repository, tree: string): Promise<{ sha: unknown; entries: TreeEntry[] }> {
  const listed = await askApi<{ sha?: unknown; truncated?: boolean; tree?: unknown[] }>(
    repository,
    `/git/trees/${encodeURIComponent(tree)}?recursive=1`,
    undefined,
    TREE_MAX_BYTES
  );
  if (listed.truncated || !Array.isArray(listed.tree)) throw refuse(TOO_LARGE);
  return { sha: listed.sha, entries: (listed.tree as Partial<TreeEntry>[]).filter((entry) => entry?.type !== "tree").filter(isTreeEntry) };
}

export async function filesAt(repository: Repository, commit: string, folder: string): Promise<TreeEntry[]> {
  if (!folder) return (await treeAt(repository, commit)).entries;
  const at = await orElse(
    askApi<{ type?: unknown; sha?: unknown }>(repository, `/contents/${encodedPath(folder)}?ref=${commit}`, "application/vnd.github.object+json"),
    [404],
    () => null
  );
  if (at?.type !== "dir" || !isCommit(at.sha)) throw refuse(NO_FOLDER);
  return (await treeAt(repository, at.sha)).entries.map((entry) => ({ ...entry, path: `${folder}/${entry.path}` }));
}

/** The commit of a branch or tag by its whole name, where its tree is too large to ask for */
export async function commitOf(repository: Repository, ref: string): Promise<string> {
  const wanted = ref.split("/");
  const found = (await namedRevision(repository, "heads", wanted)) ?? (await namedRevision(repository, "tags", wanted));
  if (found?.ref !== ref) throw refuse(`${ref} is no longer there.`, 404);
  return found.commit;
}

const GONE = [401, 403, 404, 409, 451];

/** What a branch or tag holds now, in one request while it is still there */
export async function latestOf(repository: Repository, ref: string): Promise<{ commit: string; entries: TreeEntry[] }> {
  for (const kind of ["heads", "tags"]) {
    const found = await orElse(treeAt(repository, `refs/${kind}/${ref}`), GONE, () => null);
    if (!found) continue;
    if (!isCommit(found.sha)) throw new SyntaxError("GitHub answered without the commit");
    return { commit: found.sha, entries: found.entries };
  }
  const there = await orElse(askApi<object>(repository, ""), GONE, () => null);
  throw refuse(there ? `${ref} is no longer there.` : "Repository deleted or private.", 404);
}

const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const within = (folder: string, path: string) => (folder ? path.slice(folder.length + 1) : path);

function leftOutReason({ path, mode, type }: TreeEntry): string | null {
  if (type === "commit") return "Submodule";
  if (mode === "120000") return "Link";
  if (BINARY_TYPES.test(path)) return "Type not supported";
  return pathProblem(path) ? "Name not allowed" : null;
}

export type Folder = Pick<FoundSkill, "path" | "files" | "bytes" | "leftOut" | "leftOutMore">;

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
    const kept = judged.flatMap(({ file, reason }) => (reason ? [] : [{ path: file.path, bytes: file.size, sha: file.sha, isScript: file.mode === "100755" || isScript(file.path) }]));
    const leftOut = judged.flatMap(({ file, reason }) => (reason && !hasControlCharacters(file.path) ? [{ path: file.path, reason }] : []));
    return {
      path,
      files: [...kept].sort((a, b) => placeOf(a) - placeOf(b)),
      bytes: kept.reduce((sum, file) => sum + file.bytes, 0),
      leftOut: leftOut.slice(0, LISTED_LEFT_OUT),
      leftOutMore: files.length - kept.length - Math.min(leftOut.length, LISTED_LEFT_OUT),
    };
  });
}

const UNREADABLE = "Could not be read";

const placeOf = ({ path, isScript }: Folder["files"][number]) => (path === SKILL_ENTRY_FILE ? 0 : isScript ? 1 : 2);

export const blobHash = (bytes: Uint8Array, length: number) =>
  createHash(length === 64 ? "sha256" : "sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");

export const hasHash = (text: string, sha: string) => blobHash(new TextEncoder().encode(text), sha.length) === sha;

/** One file's text, checked against the hash the commit's tree gave for it */
export async function readSourceFile(repository: Repository, commit: string, path: string, sha: string): Promise<string> {
  const { owner, repo } = repository;
  // Not counted against the hour's requests, but it serves github.com alone
  const hosted = githubApiBase().replace(/\/+$/, "") === HOSTED_API;
  const url = hosted
    ? `https://raw.githubusercontent.com/${owner}/${repo}/${commit}/${encodedPath(path)}`
    : `${githubApiBase()}/repos/${owner}/${repo}/git/blobs/${sha}`;
  const response = await ask(url, "application/vnd.github.raw+json", repository).catch((error: unknown) => {
    // One file that GitHub will not give is no reason to doubt the others
    throw error instanceof GitHubRefused && error.status < 500 && error.status !== 429 ? refuse(UNREADABLE, 502) : error;
  });
  const name = path.slice(path.lastIndexOf("/") + 1);
  const body = await bytesOf(response, SKILL_FILE_MAX_BYTES);
  if (!body) throw refuse(`${name} is too large`);
  if (blobHash(body, sha.length) !== sha) throw refuse(UNREADABLE, 502);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    throw refuse(`${name} is not a text file`);
  }
  const unseen = unseenProblem(name, text);
  if (unseen) throw refuse(unseen);
  return text;
}

export async function inBatches<T, U>(items: readonly T[], work: (item: T) => Promise<U>): Promise<U[]> {
  const done: U[] = [];
  for (let at = 0; at < items.length; at += AT_ONCE) done.push(...(await Promise.all(items.slice(at, at + AT_ONCE).map(work))));
  return done;
}

const pathIn = (folder: string, path: string) => (folder ? `${folder}/${path}` : path);
const nameFrom = (repository: Repository, folder: string) => folder.split("/").at(-1) || repository.repo;

function problemIn(name: string, description: string, instructions: string, files: Folder["files"]): string | null {
  const unsafe = entryProblem(instructions);
  if (unsafe) return unsafe;
  if (nameProblem(name)) return "Name not allowed";
  if (!description) return "No description";
  const problem = descriptionProblem(description) ?? sizesProblem(files);
  return problem && inShort(problem);
}

async function described(repository: Repository, commit: string, folder: Folder): Promise<Omit<FoundSkill, "filesMore">> {
  const entry = folder.files[0];
  const fallback = { ...folder, name: nameFrom(repository, folder.path), description: "" };
  if (entry.bytes > SKILL_FILE_MAX_BYTES) return { ...fallback, problem: sizesProblem(folder.files) };
  let text: string;
  try {
    text = await readSourceFile(repository, commit, pathIn(folder.path, entry.path), entry.sha);
  } catch (error) {
    if (error instanceof SkillSourceRefused) return { ...fallback, problem: error.message };
    throw error;
  }
  const { name, description } = frontmatterOf(text);
  const shown = { name: name || fallback.name, description };
  return { ...folder, ...shown, problem: problemIn(shown.name, description, text, folder.files) };
}

const webAddress = ({ owner, repo }: Repository) => `${githubWebBase()}/${owner}/${repo}`;

export type Look = Omit<FoundSkills, "library">;

/**
 * One look takes three requests to GitHub's API: the repository, its branch and the tree. A folder adds one, a tag
 * one or two, a commit three. The files are not counted on github.com.
 */
export async function lookForSkills(organisation: unknown, raw: unknown, limitMs = LOOK_MS): Promise<Look> {
  const parsed = parseSkillAddress(raw, githubWebBase());
  if (!parsed.ok) throw refuse(parsed.error);
  const { owner, repo, rest } = parsed.value;
  const count = await counterFor(organisation, LOOKS_STOP_AT);
  const repository = await publicRepository({ owner, repo, count, deadline: AbortSignal.timeout(limitMs) });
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
  return {
    ...found,
    ...revision,
    skills: skills.map((skill) => ({
      ...skill,
      files: skill.files.slice(0, SKILL_MAX_FILES),
      filesMore: Math.max(0, skill.files.length - SKILL_MAX_FILES),
    })),
  };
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
export async function skillsAt(
  organisation: unknown,
  address: Repository,
  { commit, folder }: SkillPlace,
  limitMs = ADD_MS
): Promise<(path: string) => Promise<SkillDraft>> {
  const repository = { ...address, count: await counterFor(organisation, ADDS_STOP_AT), deadline: AbortSignal.timeout(limitMs) };
  const folders = new Map(skillFolders(await filesAt(repository, commit, folder)).map((skill) => [skill.path, skill]));
  return async (path) => {
    const skill = folders.get(path);
    if (!skill) throw refuse("There is no such skill there");
    return readFolder(repository, commit, skill);
  };
}

/** A whole skill under the rules for adding one: what breaks them is refused. Files that are had already are not asked for. */
export async function readFolder(
  repository: Repository,
  commit: string,
  { path, files: listed }: Folder,
  had: readonly SkillFile[] = []
): Promise<SkillDraft> {
  const tooMuch = sizesProblem(listed);
  if (tooMuch) throw refuse(inShort(tooMuch));
  const texts = new Map(had.map((file) => [file.path, file.text]));
  const files = await inBatches(listed, async (file) => {
    const text = texts.get(file.path);
    const isHad = text !== undefined && hasHash(text, file.sha);
    return { path: file.path, text: isHad ? text : await readSourceFile(repository, commit, pathIn(path, file.path), file.sha) };
  });
  const { name: given, description } = frontmatterOf(files[0].text);
  const name = given || nameFrom(repository, path);
  const problem = problemIn(name, description, files[0].text, listed);
  if (problem) throw refuse(problem);
  return { name, description, files };
}
