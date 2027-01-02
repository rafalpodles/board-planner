import { githubWebBase } from "./github-host";
import { isCommit, isRepositoryPath, parseSkillAddress } from "./skill-address";
import {
  ADDS_STOP_AT,
  blobHash,
  commitOf,
  counterFor,
  filesAt,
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

// A stored address may have come with an imported board, so it passes the same checks as a pasted one
function followed({ address, ref, path }: SkillSource): Followed {
  const parsed = parseSkillAddress(address, githubWebBase());
  const valid = parsed.ok && parsed.value.rest.length === 0 && (!path || isRepositoryPath(path)) && (!ref || isRepositoryPath(ref));
  if (!valid) throw refuse("Its address cannot be read.");
  if (!ref) throw refuse("Added at one commit, so it has no updates.");
  return { owner: parsed.value.owner, repo: parsed.value.repo, ref, path: path ?? "" };
}

/** The same files with the same bytes, told by the hashes git gives them */
function isSame(stored: Installed["files"], folder: Folder): boolean {
  const now = new Map(folder.files.map(({ path, sha }) => [path, sha]));
  return (
    stored.length === now.size &&
    stored.every(({ path, text }) => {
      const sha = now.get(path);
      return sha !== undefined && blobHash(new TextEncoder().encode(text), sha.length) === sha;
    })
  );
}

const isRefusal = (error: unknown, message: string) => error instanceof SkillSourceRefused && error.message === message;

async function folderIn(path: string, entries: () => Promise<Entries>): Promise<Folder> {
  const listed = await entries().catch((error: unknown) => {
    if (isRefusal(error, NO_FOLDER)) return [];
    throw error;
  });
  const folder = skillFolders(listed).find((candidate) => candidate.path === path);
  if (!folder) throw refuse("Its folder was moved or deleted.", 404);
  return folder;
}

// The whole tree in one request serves every skill of the repository. One too large is read by folder.
async function listingOf(repository: Repository, whole: Promise<{ commit: string; entries: Entries }>, commitAlone: () => Promise<string>) {
  const found = await whole.catch((error: unknown) => {
    if (isRefusal(error, TOO_LARGE)) return null;
    throw error;
  });
  const commit = found?.commit ?? (await commitAlone());
  const folder: Listing = (path) => folderIn(path, async () => found?.entries ?? filesAt(repository, commit, path));
  return { commit, folder };
}

const listingAtRef = (repository: Repository, ref: string) => listingOf(repository, latestOf(repository, ref), () => commitOf(repository, ref));

const listingAtCommit = (repository: Repository, commit: string) =>
  listingOf(repository, treeAt(repository, commit).then(({ entries }) => ({ commit, entries })), async () => commit);

function reasonOf(error: unknown): string {
  const failure = sourceFailure(error);
  if (!failure) throw error;
  return failure.error;
}

const isLimit = (error: unknown) => sourceFailure(error)?.status === 429;

/**
 * Which of the installed skills have other text at their source now. One request for each repository and branch,
 * however many skills came from it.
 */
export async function checkSkills(organisation: unknown, skills: readonly Installed[], limitMs = LOOK_MS): Promise<SkillCheck[]> {
  const count = await counterFor(organisation, LOOKS_STOP_AT);
  const deadline = AbortSignal.timeout(limitMs);
  const checks: SkillCheck[] = [];
  const say = ({ _id, revision }: Installed, commit: string | null, problem: string | null = null) =>
    checks.push({ skillId: String(_id), revision, commit, problem });

  const groups = new Map<string, { at: Followed; skills: [Installed, string][] }>();
  for (const skill of skills) {
    try {
      const at = followed(skill.source);
      const key = `${at.owner}/${at.repo}`.toLowerCase() + `:${at.ref}`;
      const group = groups.get(key) ?? { at, skills: [] };
      group.skills.push([skill, at.path]);
      groups.set(key, group);
    } catch (error) {
      say(skill, null, reasonOf(error));
    }
  }

  let limit: unknown = null;
  await inBatches([...groups.values()], async ({ at: { owner, repo, ref }, skills: group }) => {
    const repository = { owner, repo, count, deadline };
    try {
      if (limit) throw limit;
      const { commit, folder } = await listingAtRef(repository, ref);
      for (const [skill, path] of group) {
        try {
          say(skill, isSame(skill.files, await folder(path)) ? null : commit);
        } catch (error) {
          say(skill, null, reasonOf(error));
        }
      }
    } catch (error) {
      if (isLimit(error)) limit = error;
      for (const [skill] of group) say(skill, null, reasonOf(error));
    }
  });
  return checks;
}

/** The newest version of one skill, beside the stored one */
export async function readUpdate(organisation: unknown, skill: Installed, limitMs = LOOK_MS): Promise<SkillUpdate> {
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
    return { ...found, after: await readFolder(repository, commit, listed), problem: null };
  } catch (error) {
    // Its own text breaks a rule; any other failure is GitHub's, and is tried again
    if (!(error instanceof SkillSourceRefused) || error.status !== 400) throw error;
    return { ...found, after: null, problem: error.message };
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
