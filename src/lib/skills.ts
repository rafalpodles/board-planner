import { isValidObjectId, type Types } from "mongoose";
import type { ScopedDb } from "./db-scope";
import { outgrownAgent } from "./agent-skills";
import { libraryProblem, filesBytes, parseSkillDraft, textBytes, WRITTEN_HERE, type SkillDraft } from "./skill-rules";
import { formatFileSize } from "./storage-size";
import type { ApiSkill, ApiSkillSummary, ISkill, ISkillVersion, SkillSource } from "@/types";

export type SkillRefusal = { ok: false; status: 400 | 404 | 409; error: string };
export type SkillWrite = { ok: true; skill: ISkill; changes: string[] } | SkillRefusal;

const NOT_FOUND: SkillRefusal = { ok: false, status: 404, error: "Skill not found" };
export const CHANGED_MEANWHILE: SkillRefusal = {
  ok: false,
  status: 409,
  error: "Somebody else changed this skill. Copy your text, then open it again.",
};
const CHANGED_BEFORE_DELETE: SkillRefusal = {
  ok: false,
  status: 409,
  error: "Somebody else changed this skill. Read it again before you delete it.",
};
const nameTaken = (name: string): SkillRefusal => ({ ok: false, status: 409, error: `There is already a skill called ${name}` });
export const ALREADY_THERE = "Already in the library";
const broken = (error: string): SkillRefusal => ({ ok: false, status: 400, error });
const isDuplicate = (error: unknown) => (error as { code?: number } | null)?.code === 11000;

type SummaryRow = Omit<ISkill, "files" | "previous"> & { files: { path: string; bytes: number }[] };

async function summaryRows(db: ScopedDb): Promise<SummaryRow[]> {
  return db.Skill.aggregate<SummaryRow>([
    { $sort: { name: 1 } },
    {
      $project: {
        name: 1,
        description: 1,
        source: 1,
        revision: 1,
        editedBy: 1,
        editedAt: 1,
        files: { $map: { input: "$files", as: "file", in: { path: "$$file.path", bytes: { $strLenBytes: "$$file.text" } } } },
      },
    },
  ]);
}

const sum = (files: readonly { bytes: number }[]) => files.reduce((total, file) => total + file.bytes, 0);

type EditorName = { username: string; fullName: string };

async function editorNames(db: ScopedDb, rows: readonly { editedBy: unknown }[]): Promise<Map<string, EditorName>> {
  const ids = [...new Set(rows.flatMap((row) => (row.editedBy ? [String(row.editedBy)] : [])))];
  if (ids.length === 0) return new Map();
  const users = await db.User.find({ _id: { $in: ids } }).select("username fullName").lean();
  return new Map(users.map((user) => [String(user._id), { username: user.username, fullName: user.fullName }]));
}

// The whole text is read for it once per saved version, which never changes, and one skill at a time
const judged = new Map<string, string | null>();
const JUDGED_MAX = 5000;
const savedAs = ({ _id, revision, editedAt }: Pick<ISkill, "_id" | "revision" | "editedAt">) => `${_id}:${revision}:${editedAt.getTime()}`;

async function problemWith(db: ScopedDb, row: SummaryRow): Promise<string | undefined> {
  const known = judged.get(savedAs(row));
  if (known !== undefined) return known ?? undefined;
  const skill = await db.Skill.findOne({ _id: row._id }, "name description files revision editedAt").lean<ISkill>();
  if (!skill) return undefined;
  const parsed = parseSkillDraft(skill);
  if (judged.size >= JUDGED_MAX) judged.clear();
  judged.set(savedAs(skill), parsed.ok ? null : parsed.error);
  return parsed.ok ? undefined : parsed.error;
}

export async function listSkills(db: ScopedDb): Promise<ApiSkillSummary[]> {
  const rows = await summaryRows(db);
  const names = await editorNames(db, rows);
  const problems = new Map<string, string | undefined>();
  for (const row of rows) problems.set(String(row._id), await problemWith(db, row));
  return rows.map((row) => ({
    _id: String(row._id),
    name: row.name,
    description: row.description,
    source: row.source,
    revision: row.revision,
    editedBy: names.get(String(row.editedBy)) ?? null,
    editedAt: row.editedAt.toISOString(),
    files: row.files,
    bytes: sum(row.files),
    unusable: problems.get(String(row._id)),
  }));
}

const textOf = ({ name, description, files }: ISkillVersion) => ({
  name,
  description,
  files: files.map(({ path, text }) => ({ path, text })),
});

export async function toApiSkill(db: ScopedDb, skill: ISkill, withPrevious = false): Promise<ApiSkill> {
  const names = await editorNames(db, [skill]);
  return {
    _id: String(skill._id),
    name: skill.name,
    description: skill.description,
    source: skill.source,
    revision: skill.revision,
    editedBy: names.get(String(skill.editedBy)) ?? null,
    editedAt: skill.editedAt.toISOString(),
    files: skill.files.map(({ path, text }) => ({ path, text, bytes: textBytes(text) })),
    bytes: filesBytes(skill.files),
    ...(withPrevious ? { previous: skill.previous && textOf(skill.previous) } : {}),
  };
}

export const installedSkills = (db: ScopedDb): Promise<ISkill[]> =>
  db.Skill.find({ "source.kind": "github" }).select("-previous").sort({ name: 1 }).lean<ISkill[]>();

export async function findSkill(db: ScopedDb, skillId: string): Promise<ISkill | null> {
  if (!isValidObjectId(skillId)) return null;
  return db.Skill.findOne({ _id: skillId }).lean<ISkill>();
}

const takenSizes = async (db: ScopedDb) =>
  (await summaryRows(db)).map((row) => ({ id: String(row._id), name: row.name, bytes: sum(row.files) }));

const plural = (count: number, one: string) => `${count} ${count === 1 ? one : `${one}s`}`;

export const skillSize = (skill: Pick<ISkill, "files">) =>
  `${plural(skill.files.length, "file")}, ${formatFileSize(filesBytes(skill.files))}`;

const takenFrom = ({ address, path, commit }: SkillSource) => `Taken from ${address}${path ? `, ${path},` : ""} at ${commit}`;

export async function libraryUse(db: ScopedDb): Promise<{ names: Set<string>; skills: number; bytes: number }> {
  const rows = await takenSizes(db);
  return { names: new Set(rows.map((row) => row.name)), skills: rows.length, bytes: sum(rows) };
}

export async function createSkill(
  db: ScopedDb,
  editor: Types.ObjectId,
  draft: SkillDraft,
  source: SkillSource = WRITTEN_HERE
): Promise<SkillWrite> {
  const before = await takenSizes(db);
  if (before.some((skill) => skill.name === draft.name)) return nameTaken(draft.name);
  const refusal = libraryProblem(before.length + 1, sum(before) + filesBytes(draft.files));
  if (refusal) return broken(refusal);

  let created: ISkill;
  try {
    created = (await db.Skill.create({ ...draft, source, revision: 1, editedBy: editor, editedAt: new Date() })).toObject();
  } catch (error) {
    if (isDuplicate(error)) return nameTaken(draft.name);
    throw error;
  }

  // Counted again after the write: one saved at the same moment passed the same check
  const after = await takenSizes(db);
  const exceeded = libraryProblem(after.length, sum(after));
  if (exceeded) {
    await db.Skill.deleteOne({ _id: created._id, revision: created.revision });
    return broken(exceeded);
  }
  return { ok: true, skill: created, changes: [skillSize(created), ...(source.kind === "github" ? [takenFrom(source)] : [])] };
}

function versionOf(skill: ISkillVersion): ISkillVersion {
  const { name, description, files, source, revision, editedBy, editedAt } = skill;
  return { name, description, files, source, revision, editedBy, editedAt };
}

const CHANGES_NAMED = 10;

function contentChanges(before: ISkillVersion, after: SkillDraft): string[] {
  const old = new Map(before.files.map((file) => [file.path, file.text]));
  const now = new Map(after.files.map((file) => [file.path, file.text]));
  const files = [
    ...[...now].flatMap(([path, text]) => (!old.has(path) ? [`${path} added`] : old.get(path) !== text ? [`${path} changed`] : [])),
    ...[...old.keys()].filter((path) => !now.has(path)).map((path) => `${path} removed`),
  ];
  return [
    ...(before.name !== after.name ? [`Renamed from ${before.name}`] : []),
    ...(before.description !== after.description ? ["Description changed"] : []),
    ...files.slice(0, CHANGES_NAMED),
    ...(files.length > CHANGES_NAMED ? [plural(files.length - CHANGES_NAMED, "more file")] : []),
  ];
}

function sourceChanges(before: SkillSource, after: SkillSource): string[] {
  if ((["kind", "address", "ref", "path", "commit"] as const).every((field) => before[field] === after[field])) return [];
  return [after.kind === "github" ? takenFrom(after) : `No longer follows ${before.address}`];
}

export async function updateSkill(
  db: ScopedDb,
  skillId: string,
  editor: Types.ObjectId,
  revision: number,
  draft: SkillDraft,
  source: SkillSource = WRITTEN_HERE
): Promise<SkillWrite> {
  const current = await findSkill(db, skillId);
  if (!current) return NOT_FOUND;
  const content = contentChanges(current, draft);
  // Saving an installed skill untouched is not an edit, so it keeps following its source
  const changes = content.length === 0 && source.kind === "manual" ? [] : [...content, ...sourceChanges(current.source, source)];
  if (changes.length === 0) return { ok: true, skill: current, changes };

  const others = (await takenSizes(db)).filter((skill) => skill.id !== String(current._id));
  if (others.some((skill) => skill.name === draft.name)) return nameTaken(draft.name);
  const grows = filesBytes(draft.files) > filesBytes(current.files);
  const sizes = [...others, { id: String(current._id), bytes: filesBytes(draft.files) }];
  const refusal = grows
    ? libraryProblem(sizes.length, sum(sizes)) ??
      (await outgrownAgent(db, String(current._id), new Map(sizes.map(({ id, bytes }) => [id, bytes])), String(editor)))
    : null;
  if (refusal) return broken(refusal);

  const previous = versionOf(current);
  let saved: ISkill | null;
  try {
    saved = await db.Skill.findOneAndUpdate(
      { _id: current._id, revision },
      { $set: { ...draft, source, revision: revision + 1, editedBy: editor, editedAt: new Date(), previous } },
      { returnDocument: "after", runValidators: true }
    ).lean<ISkill>();
  } catch (error) {
    if (isDuplicate(error)) return nameTaken(draft.name);
    throw error;
  }
  if (!saved) return (await findSkill(db, skillId)) ? CHANGED_MEANWHILE : NOT_FOUND;

  if (grows) {
    const after = await takenSizes(db);
    const exceeded = libraryProblem(after.length, sum(after));
    if (exceeded) {
      await db.Skill.updateOne(
        { _id: current._id, revision: saved.revision },
        { $set: { ...previous, previous: current.previous ?? null } }
      );
      return broken(exceeded);
    }
  }
  return { ok: true, skill: saved, changes };
}

/** Puts the version before this one back, with the source it had. The two change places, so it can be undone. */
export async function restoreSkill(db: ScopedDb, skillId: string, editor: Types.ObjectId, revision: number): Promise<SkillWrite> {
  const current = await findSkill(db, skillId);
  if (!current) return NOT_FOUND;
  if (!current.previous) return { ok: false, status: 409, error: "There is no previous version" };
  // It may have been saved before a rule it breaks
  const parsed = parseSkillDraft(textOf(current.previous));
  if (!parsed.ok) return broken(parsed.error);
  const written = await updateSkill(db, skillId, editor, revision, parsed.draft, current.previous.source);
  return written.ok ? { ...written, changes: ["Previous version restored", ...written.changes] } : written;
}

export async function deleteSkill(
  db: ScopedDb,
  skillId: string,
  revision: number
): Promise<{ ok: true; skill: ISkill } | SkillRefusal> {
  if (!isValidObjectId(skillId)) return NOT_FOUND;
  const skill = await db.Skill.findOneAndDelete({ _id: skillId, revision }).lean<ISkill>();
  if (skill) return { ok: true, skill };
  return (await findSkill(db, skillId)) ? CHANGED_BEFORE_DELETE : NOT_FOUND;
}
