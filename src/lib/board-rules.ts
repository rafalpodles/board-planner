import { Types } from "mongoose";
import type { ScopedDb } from "@/lib/db-scope";
import { BOARD_RULES_MAX, parseBoardRule } from "@/lib/board-rule-text";
import { workersWithout } from "@/lib/outdated-workers";
import { BOARD_RULES } from "@/lib/worker-capabilities";
import { projectRunsWorkers } from "@/lib/worker-gate";
import type { ApiBoardRule, ApiBoardRules, IBoardRule } from "@/types";

type Id = Types.ObjectId | string;
type Refusal = { ok: false; status: 404 | 409; error: string };
type Written = { ok: true; rules: ApiBoardRule[]; changed: string } | Refusal;
type Person = { username: string; fullName: string } | null;

const NO_PROJECT: Refusal = { ok: false, status: 404, error: "Project not found" };
const GONE: Refusal = { ok: false, status: 404, error: "Somebody else removed this rule." };
const conflict = (error: string): Refusal => ({ ok: false, status: 409, error });
const ALREADY_THERE = conflict("This board already has this rule");
const FULL = conflict(`A board may have at most ${BOARD_RULES_MAX} rules. Remove one first.`);
const CHANGED = conflict("Somebody else changed this rule. Open it again.");

const unusable = (text: string) => {
  const parsed = parseBoardRule(text);
  return parsed.ok ? undefined : parsed.error;
};

const storedRules = async (db: ScopedDb, projectId: string): Promise<IBoardRule[] | null> => {
  const project = await db.Project.findById(projectId, "boardRules").lean();
  return project && (project.boardRules ?? []);
};

/** Oldest first; null for a board that is not there */
export async function boardRules(db: ScopedDb, projectId: string): Promise<ApiBoardRule[] | null> {
  const project = await db.Project.findById(projectId, "boardRules")
    .populate<{ boardRules?: (Omit<IBoardRule, "author" | "editedBy"> & { author: Person; editedBy: Person })[] }>([
      { path: "boardRules.author", select: "username fullName" },
      { path: "boardRules.editedBy", select: "username fullName" },
    ])
    .lean();
  const named = (person: Person) => person && { username: person.username, fullName: person.fullName };
  return (
    project &&
    (project.boardRules ?? []).map(({ _id, text, author, createdAt, editedBy, editedAt }) => ({
      _id: String(_id),
      text,
      author: named(author),
      createdAt: createdAt.toISOString(),
      editedBy: named(editedBy),
      editedAt: editedAt?.toISOString() ?? null,
      unusable: unusable(text),
    }))
  );
}

/** The list as the screen needs it: with what the board's workers make of it */
export async function rulesWithWorkers(db: ScopedDb, projectId: string, rules: ApiBoardRule[]): Promise<ApiBoardRules> {
  const board = await db.Project.findById(projectId, "worker repositories repositoryUrl githubRepo gitlabRepo").lean();
  if (!board || !projectRunsWorkers(board.worker)) return { rules, outdatedWorkers: null };
  return { rules, outdatedWorkers: await workersWithout(db, BOARD_RULES, { board }) };
}

async function written(db: ScopedDb, projectId: string, changed: string): Promise<Written> {
  const rules = await boardRules(db, projectId);
  return rules ? { ok: true, rules, changed } : NO_PROJECT;
}

export async function addBoardRule(db: ScopedDb, projectId: string, author: Id, text: string): Promise<Written> {
  const rule = { _id: new Types.ObjectId(), text, author, createdAt: new Date(), editedBy: null, editedAt: null };
  // Both limits in the write itself, so that two people adding at once each find what the other left
  const { modifiedCount } = await db.Project.updateOne(
    { _id: projectId, [`boardRules.${BOARD_RULES_MAX - 1}`]: { $exists: false }, "boardRules.text": { $ne: text } },
    { $push: { boardRules: rule } }
  );
  if (modifiedCount > 0) return written(db, projectId, text);
  const rules = await storedRules(db, projectId);
  if (!rules) return NO_PROJECT;
  return rules.some((each) => each.text === text) ? ALREADY_THERE : FULL;
}

/** `was` is the text the person read before they changed it, or removed it */
export async function changeBoardRule(db: ScopedDb, projectId: string, ruleId: string, editor: Id, was: string, text: string): Promise<Written> {
  const _id = new Types.ObjectId(ruleId);
  const { modifiedCount } = await db.Project.updateOne(
    { _id: projectId, boardRules: { $elemMatch: { _id, text: was } }, "boardRules.text": { $ne: text } },
    { $set: { "boardRules.$[rule].text": text, "boardRules.$[rule].editedBy": editor, "boardRules.$[rule].editedAt": new Date() } },
    { arrayFilters: [{ "rule._id": _id }] }
  );
  if (modifiedCount > 0) return written(db, projectId, `${was} → ${text}`);
  const rules = await storedRules(db, projectId);
  if (!rules) return NO_PROJECT;
  const rule = rules.find((each) => String(each._id) === String(_id));
  if (!rule) return GONE;
  return rule.text === was ? ALREADY_THERE : CHANGED;
}

export async function removeBoardRule(db: ScopedDb, projectId: string, ruleId: string, was: string): Promise<Written> {
  const _id = new Types.ObjectId(ruleId);
  const { modifiedCount } = await db.Project.updateOne({ _id: projectId, boardRules: { $elemMatch: { _id, text: was } } }, { $pull: { boardRules: { _id } } });
  if (modifiedCount > 0) return written(db, projectId, was);
  const rules = await storedRules(db, projectId);
  if (!rules) return NO_PROJECT;
  return rules.some((each) => String(each._id) === String(_id)) ? CHANGED : GONE;
}

/** As a claim hands them over, and how many break a check made after they were saved */
export function claimedRules(rules: readonly Pick<IBoardRule, "text">[] = []): { boardRules: string[]; rulesLeftOut: number } {
  const usable = rules.flatMap(({ text }) => {
    const parsed = parseBoardRule(text);
    return parsed.ok ? [parsed.text] : [];
  });
  return { boardRules: usable, rulesLeftOut: rules.length - usable.length };
}
