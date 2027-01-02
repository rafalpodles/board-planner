import { createHash } from "node:crypto";
import { CommandResult } from "./exec.js";
import { quoteLine } from "./quote.js";

/** A picture of the task as git would name its bytes. */
export interface KnownPicture {
  fileId: string;
  blobs: string[];
}

/** What the agent wrote holds a picture it was only given to look at. The tree stays, for a person to decide about. */
export class PictureInChangeError extends Error {
  readonly finding: string;

  constructor(readonly files: { path: string; fileId: string }[]) {
    const named = files.map(({ path, fileId }) => `${quoteLine(path)} (/api/uploads/${fileId})`).join(", ");
    super(
      `refusing to commit a picture of the task: ${named}. The agent was given it to look at, and a picture on the board may be private, so this worker puts none in a change. If it belongs in the repository, a person has to add it.`,
    );
    this.name = "PictureInChangeError";
    this.finding = `a picture of the task in ${named}`;
  }
}

/** The ids git gives these bytes: in either object format, as they are and with the line endings a `text` attribute would change. */
export function blobIdsOf(bytes: Buffer): string[] {
  const asText = Buffer.from(bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1");
  return [bytes, asText].flatMap((content) =>
    ["sha1", "sha256"].map((format) => createHash(format).update(`blob ${content.length}\0`).update(content).digest("hex")),
  );
}

type Git = (args: string[]) => Promise<CommandResult>;

async function read(git: Git, args: string[]): Promise<string> {
  const result = await git(args);
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

/**
 * Refuses what is staged when it holds one of these pictures. Bytes the repository already had at the
 * base, under any path or earlier in its history, are no leak. Only the same bytes are recognised: a
 * picture that was converted, resized or encoded into another file is not.
 */
export async function refuseStagedPictures(git: Git, baseSha: string, pictures: readonly KnownPicture[]): Promise<void> {
  const known = new Map(pictures.flatMap(({ fileId, blobs }) => blobs.map((blob) => [blob, fileId] as const)));
  if (known.size === 0) return;

  const staged = await read(git, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--raw", "--no-abbrev", "--no-renames", "-z", "--"]);
  const fields = staged.split("\0");
  const matches: { path: string; blob: string; fileId: string }[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const blob = fields[index].split(" ")[3];
    const fileId = known.get(blob);
    if (fileId) matches.push({ path: fields[index + 1], blob, fileId });
  }
  if (matches.length === 0) return;

  const atBase = new Set((await read(git, ["ls-tree", "-r", "-z", baseSha])).split("\0").map((entry) => entry.split("\t", 1)[0].split(" ")[2]));
  const leaked: typeof matches = [];
  for (const match of matches) {
    if (atBase.has(match.blob)) continue;
    const earlier = await read(git, ["log", "-1", "--no-show-signature", "--format=%H", `--find-object=${match.blob}`, baseSha, "--"]);
    if (!earlier.trim()) leaked.push(match);
  }
  if (leaked.length > 0) throw new PictureInChangeError(leaked);
}
