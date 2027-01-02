import { GitHubRateLimited } from "./github";
import { githubWebBase } from "./github-host";
import { isCommit, isRepositoryPath, parseSkillAddress } from "./skill-address";
import {
  ADDS_STOP_AT,
  checkCounter,
  commitOf,
  counterFor,
  filesAt,
  hasHash,
  inBatches,
  latestOf,
  LOOK_MS,
  LOOKS_STOP_AT,
  NO_FOLDER,
  readFolder,
  refuse,
  skillFolders,
  SkillSourceRefused,
  sourceFailure,
  TOO_LARGE,
  treeAt,
  wholeMinutes,
  type Folder,
  type Repository,
} from "./skill-repository";
import type { SkillDraft } from "./skill-rules";
import type { ISkill, SkillCheck, SkillSource, SkillUpdate } from "@/types";

type Installed = Pick<ISkill, "_id" | "name" | "description" | "revision" | "files" | "source">;
type Entries = Parameters<typeof skillFolders>[0];
type Listing = (path: string) => Promise<Folder>;

interface Followed {
  owner: string;
  repo: string;
  ref: string;
  path: string;
}

const FIXED = "Added at one commit, so it has no updates.";

// A stored address may have come with an imported board, so it passes the same checks as a pasted one
function followed({ address, ref, path }: SkillSource): Followed {
  const parsed = parseSkillAddress(address, githubWebBase());
  const valid = parsed.ok && parsed.value.rest.length === 0 && (!path || isRepositoryPath(path)) && (!ref || isRepositoryPath(ref));
  if (!valid) throw refuse("Its address cannot be read.");
  if (!ref) throw refuse(FIXED);
  return { owner: parsed.value.owner, repo: parsed.value.repo, ref, path: path ?? "" };
}

/** The same files with the same bytes, told by the hashes git gives them */
function isSame(stored: Installed["files"], folder: Folder): boolean {
  const now = new Map(folder.files.map(({ path, sha }) => [path, sha]));
  return (
    stored.length === now.size &&
    stored.every(({ path, text }) => {
      const sha = now.get(path);
      return sha !== undefined && hasHash(text, sha);
    })
  );
}

const isRefusal = (error: unknown, message: string) => error instanceof SkillSourceRefused && error.message === message;

const byPath = (entries: Entries) => new Map(skillFolders(entries).map((folder) => [folder.path, folder]));

// The whole tree in one request serves every skill of the repository. One too large is read by folder.
async function listingOf(
  repository: Repository,
  whole: Promise<{ commit: string; entries: Entries }>,
  commitAlone: () => Promise<string>
): Promise<{ commit: string; folder: Listing }> {
  const found = await whole.catch((error: unknown) => {
    if (isRefusal(error, TOO_LARGE)) return null;
    throw error;
  });
  const commit = found?.commit ?? (await commitAlone());
  const folders = found && byPath(found.entries);
  const readAlone = (path: string) =>
    filesAt(repository, commit, path).catch((error: unknown) => {
      if (isRefusal(error, NO_FOLDER)) return [];
      throw error;
    });
  return {
    commit,
    folder: async (path) => {
      const folder = (folders ?? byPath(await readAlone(path))).get(path);
      if (!folder) throw refuse("Its folder was moved or deleted.", 404);
      return folder;
    },
  };
}

const listingAtRef = (repository: Repository, ref: string) => listingOf(repository, latestOf(repository, ref), () => commitOf(repository, ref));

const listingAtCommit = (repository: Repository, commit: string) =>
  listingOf(repository, treeAt(repository, commit).then(({ entries }) => ({ commit, entries })), async () => commit);

function reasonOf(error: unknown): string {
  const failure = sourceFailure(error);
  if (!failure) throw error;
  return failure.error;
}

function limitOf(error: unknown): Date | null {
  if (error instanceof GitHubRateLimited) return error.until;
  return error instanceof SkillSourceRefused ? (error.until ?? null) : null;
}

// The skills the last check of each organisation did not reach, which the next one begins with.
// Lost at a restart, when a check begins at the start again.
const waiting = new Map<string, string[]>();

function waitingFirst(organisation: string, skills: readonly Installed[]): Installed[] {
  const turn = new Map(waiting.get(organisation)?.map((id, at) => [id, at]));
  const turnOf = ({ _id }: Installed) => turn.get(String(_id)) ?? turn.size;
  return [...skills].sort((a, b) => turnOf(a) - turnOf(b));
}

// What was not read is no reason to keep an update back: it is read again before it is shown
async function refusalOf(repository: Repository, commit: string, folder: Folder, stored: Installed["files"]): Promise<string | null> {
  try {
    await readFolder(repository, commit, folder, stored);
    return null;
  } catch (error) {
    if (!sourceFailure(error)) throw error;
    return error instanceof SkillSourceRefused && error.status === 400 ? error.message : null;
  }
}

/**
 * Which of the installed skills have other text at their source now. One request for each repository and branch,
 * however many skills came from it, until the check's part of the hour is spent.
 */
export async function checkSkills(organisation: unknown, skills: readonly Installed[], limitMs = LOOK_MS): Promise<SkillCheck[]> {
  const spend = await checkCounter(organisation);
  const deadline = AbortSignal.timeout(limitMs);
  let limit: unknown = null;
  const count = async () => {
    if (limit) throw limit;
    await spend();
  };
  const listings = new Map<string, ReturnType<typeof listingAtRef>>();
  const listingFor = ({ owner, repo, ref }: Followed) => {
    const key = `${owner}/${repo}`.toLowerCase() + `:${ref}`;
    const listing = listings.get(key) ?? listingAtRef({ owner, repo, count, deadline }, ref);
    listings.set(key, listing);
    return listing;
  };

  const changed = new Map<SkillCheck, () => Promise<string | null>>();
  const check = async (skill: Installed): Promise<SkillCheck> => {
    const at = { skillId: String(skill._id), revision: skill.revision };
    try {
      const source = followed(skill.source);
      const { commit, folder } = await listingFor(source);
      const listed = await folder(source.path);
      if (isSame(skill.files, listed)) return { ...at, commit: null, problem: null, reason: null };
      const update: SkillCheck = { ...at, commit, problem: null, reason: null };
      changed.set(update, () => refusalOf({ owner: source.owner, repo: source.repo, deadline }, commit, listed, skill.files));
      return update;
    } catch (error) {
      const until = limitOf(error);
      if (until) {
        limit = error;
        return { ...at, commit: null, problem: `Not checked, try in ${wholeMinutes(until)} min.`, reason: "waiting" };
      }
      return { ...at, commit: null, problem: reasonOf(error), reason: isRefusal(error, FIXED) ? "fixed" : "failed" };
    }
  };

  // The first goes alone: one that needs several requests would never get them beside seven others
  const [first, ...rest] = waitingFirst(String(organisation), skills);
  const checks = first ? [await check(first), ...(await inBatches(rest, check))] : [];
  const left = checks.filter(({ reason }) => reason === "waiting").map(({ skillId }) => skillId);
  if (left.length > 0) waiting.set(String(organisation), left);
  else waiting.delete(String(organisation));
  // After every list is in, so that reading files takes none of their time
  return inBatches(checks, async (found) => {
    const refused = await changed.get(found)?.();
    return refused ? { ...found, commit: null, problem: `Cannot be updated. ${refused}.`, reason: "refused" } : found;
  });
}

type LeftOut = Pick<Folder, "leftOut" | "leftOutMore">;

// Not kept, though what is kept may need them: a person is told when they are others than before
async function newlyLeftOut(repository: Repository, { commit, path }: SkillSource, { leftOut, leftOutMore }: Folder): Promise<LeftOut> {
  const now: LeftOut = { leftOut, leftOutMore };
  if (leftOut.length + leftOutMore === 0) return now;
  try {
    const before = await (await listingAtCommit(repository, commit)).folder(path ?? "");
    const isUnchanged = leftOutMore === before.leftOutMore && JSON.stringify(leftOut) === JSON.stringify(before.leftOut);
    return isUnchanged ? { leftOut: [], leftOutMore: 0 } : now;
  } catch (error) {
    if (!sourceFailure(error)) throw error;
    return now;
  }
}

/** The newest version of one skill, beside the stored one */
export async function readUpdate(organisation: unknown, skill: Installed, limitMs = LOOK_MS): Promise<Omit<SkillUpdate, "agents">> {
  const { owner, repo, ref, path } = followed(skill.source);
  const repository = { owner, repo, count: await counterFor(organisation, LOOKS_STOP_AT), deadline: AbortSignal.timeout(limitMs) };
  const { commit, folder } = await listingAtRef(repository, ref);
  const listed = await folder(path);
  const { name, description, files } = skill;
  const found = {
    revision: skill.revision,
    commit,
    files: listed.files.map(({ path: file, sha }) => ({ path: file, sha })),
    before: { name, description, files },
  };
  try {
    const after = await readFolder(repository, commit, listed);
    return { ...found, after, problem: null, ...(await newlyLeftOut(repository, skill.source, listed)) };
  } catch (error) {
    // Its own text breaks a rule; any other failure is GitHub's, and is tried again
    if (!(error instanceof SkillSourceRefused) || error.status !== 400) throw error;
    return { ...found, after: null, problem: error.message, leftOut: [], leftOutMore: 0 };
  }
}

export interface ShownUpdate {
  commit: string;
  files: { path: string; sha: string }[];
}

export function parseShown(raw: unknown): ShownUpdate {
  const { commit, files } = (raw ?? {}) as Record<string, unknown>;
  const valid =
    isCommit(commit) && Array.isArray(files) && files.every((file) => isRepositoryPath(file?.path) && isCommit(file?.sha));
  if (!valid) throw refuse("Look at the changes again.");
  return { commit, files };
}

/** The version that was shown, and no other: the same files with the same hashes at the same commit */
export async function readShown(
  organisation: unknown,
  source: SkillSource,
  { commit, files: shown }: ShownUpdate,
  limitMs = LOOK_MS
): Promise<{ draft: SkillDraft; source: SkillSource }> {
  const { owner, repo, path } = followed(source);
  const repository = { owner, repo, count: await counterFor(organisation, ADDS_STOP_AT), deadline: AbortSignal.timeout(limitMs) };
  const { folder } = await listingAtCommit(repository, commit);
  const listed = await folder(path);
  const hashes = new Map(shown.map((file) => [file.path, file.sha]));
  const isShown = hashes.size === listed.files.length && listed.files.every((file) => hashes.get(file.path) === file.sha);
  if (!isShown) throw refuse("Look at the changes again.", 409);
  return { draft: await readFolder(repository, commit, listed), source: { ...source, commit } };
}
