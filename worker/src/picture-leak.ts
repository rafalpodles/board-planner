import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CommandResult } from "./exec.js";
import { cleanUntrusted, quoteLine } from "./quote.js";

/** What a picture's bytes are recognised by once they are in a repository. */
export interface PictureMark {
  size: number;
  /** The id git gives the bytes as they are, in either object format */
  raw: string[];
  /** The same with the line endings a `text` attribute changes */
  asText: string[];
}

export interface KnownPicture {
  fileId: string;
  mark: PictureMark;
}

interface PictureFile {
  path: string;
  fileId: string;
}

const MAX_NAMED_FILES = 5;
const MAX_PATH_CHARS = 80;

// The board keeps 2,000 characters of a reason, and what was pushed and where the worktree is come after this
function namesOf(files: PictureFile[]): string {
  const named = files.slice(0, MAX_NAMED_FILES).map(({ path, fileId }) => {
    const clean = cleanUntrusted(path);
    return `${quoteLine(clean.length > MAX_PATH_CHARS ? `…${clean.slice(1 - MAX_PATH_CHARS)}` : clean)} (/api/uploads/${fileId})`;
  });
  const others = files.length - named.length;
  return `${named.join(", ")}${others > 0 ? ` and ${others} more` : ""}`;
}

/** What the agent wrote holds a picture it was only given to look at. The tree stays, for a person to decide about. */
export class PictureInChangeError extends Error {
  readonly finding: string;

  constructor(readonly files: PictureFile[], historyUnread = "") {
    const named = namesOf(files);
    super(
      `refusing to commit a picture of the task: ${named}. The agent was given it to look at, and a picture on the board may be private, so this worker puts none in a change.${
        historyUnread ? ` Whether the repository's history already holds it could not be told: ${historyUnread}.` : ""
      } If it belongs in the repository, add the file to the base branch yourself, then run the task again.`,
    );
    this.name = "PictureInChangeError";
    this.finding = `a picture of the task in ${named}`;
  }
}

const blobIds = (bytes: Buffer): string[] =>
  ["sha1", "sha256"].map((format) => createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex"));

export function markOf(bytes: Buffer): PictureMark {
  const asText = Buffer.from(bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1");
  return { size: bytes.length, raw: blobIds(bytes), asText: blobIds(asText) };
}

type Git = (args: string[]) => Promise<CommandResult>;

async function read(git: Git, args: string[]): Promise<string> {
  const result = await git(args);
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

// An encoding attribute makes git store other bytes than the file has, and a checkout gives the file's back
function pictureInFile(path: string, pictures: readonly KnownPicture[]): KnownPicture | undefined {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || !pictures.some(({ mark }) => mark.size === file.size)) return undefined;
  const [id] = blobIds(readFileSync(path));
  return pictures.find(({ mark }) => mark.raw.includes(id));
}

/**
 * Refuses what is staged when it holds one of these pictures, by what git stores or by the file it came
 * from. Bytes the repository already had where the run started, under any path or earlier in its history, are
 * no leak. Only the same bytes are recognised: a picture that was converted, resized or encoded into another
 * file is not.
 */
export async function refuseStagedPictures(git: Git, worktreePath: string, startSha: string, pictures: readonly KnownPicture[]): Promise<void> {
  if (pictures.length === 0) return;
  const known = new Map(pictures.flatMap((picture) => [...picture.mark.raw, ...picture.mark.asText].map((blob) => [blob, picture] as const)));

  const staged = await read(git, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--raw", "--no-abbrev", "--no-renames", "-z", "--"]);
  const fields = staged.split("\0");
  const matches: { path: string; blob: string; picture: KnownPicture }[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [, , , blob, change] = fields[index].split(" ");
    if (change === "D") continue;
    const path = fields[index + 1];
    const picture = known.get(blob) ?? pictureInFile(join(worktreePath, path), pictures);
    if (picture) matches.push({ path, blob, picture });
  }
  if (matches.length === 0) return;

  const atStart = new Set((await read(git, ["ls-tree", "-r", "-z", startSha])).split("\0").map((entry) => entry.split("\t", 1)[0].split(" ")[2]));
  const leaked: PictureFile[] = [];
  const inHistory = new Map<string, boolean>();
  let historyUnread = "";
  for (const { path, blob, picture } of matches) {
    const same = [...new Set([blob, ...picture.mark.raw, ...picture.mark.asText])].filter((id) => id.length === blob.length);
    if (same.some((id) => atStart.has(id))) continue;
    const asked = same.join(" ");
    if (!inHistory.has(asked) && !historyUnread) {
      const log = await git(["log", "-1", "--no-show-signature", "--format=%H", ...same.map((id) => `--find-object=${id}`), startSha, "--"]);
      if (log.code === 0) inHistory.set(asked, log.stdout.trim() !== "");
      else historyUnread = log.timedOut ? "reading it took too long" : `git log failed: ${quoteLine(log.stderr.slice(0, 200))}`;
    }
    if (!inHistory.get(asked)) leaked.push({ path, fileId: picture.fileId });
  }
  if (leaked.length > 0) throw new PictureInChangeError(leaked, historyUnread);
}
