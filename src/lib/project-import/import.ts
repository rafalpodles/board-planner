import { Types } from "mongoose";
import type { ScopedDb } from "@/lib/db-scope";
import { FULL_NAME_MAX_LENGTH, isReservedUsername, isValidProjectKey, isValidUsername, PROJECT_KEY_RULE, stripControlCharacters } from "@/lib/identifiers";
import { isPresetRelation, largestPresetWithin, PRESET_ROLES, ROLE_LABELS, ROLE_ORDER, TAKES_ASSIGNMENTS } from "@/lib/permissions";
import { getPmUser, PM_USERNAME } from "@/lib/pm/pm-user";
import { storageLimitOf } from "@/lib/organisation-limits";
import { formatStorage } from "@/lib/storage-size";
import { organisationUploads } from "@/lib/upload-ownership";
import { CONNECTORS } from "@/ee/connectors";
import { importedRow, rulesIn, type MappedPerson, type RowContext } from "./rows";
import { CHUNKS, FILES, ImportFileError, LEFT_OUT, spooledRows, type SpooledExport } from "./spool";
import type { ImportOptions, ImportPreview } from "./types";

export type { ImportOptions, ImportPreview, PersonPlan } from "./types";

export const PROJECT_NAME_MAX_LENGTH = 200;
const WRITE_BATCH = 500;
const FORMER_MEMBER = { username: "former-member", fullName: "Former member" };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

export function parseOptions(raw: unknown): ImportOptions {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw new ImportFileError("The import options must be an object");
  const options: ImportOptions = {};
  if (raw.key !== undefined) {
    if (typeof raw.key !== "string") throw new ImportFileError("key must be a string");
    options.key = raw.key;
  }
  if (raw.name !== undefined) {
    if (typeof raw.name !== "string") throw new ImportFileError("name must be a string");
    options.name = raw.name;
  }
  if (raw.people !== undefined) {
    if (!isRecord(raw.people)) throw new ImportFileError("people must be an object");
    for (const [source, target] of Object.entries(raw.people)) {
      if (!Types.ObjectId.isValid(source) || (target !== null && (typeof target !== "string" || !/^[0-9a-f]{24}$/i.test(target)))) {
        throw new ImportFileError("people maps a person's id to an account's id, or to null");
      }
    }
    options.people = raw.people as Record<string, string | null>;
  }
  return options;
}

type Account = { _id: Types.ObjectId; username: string; fullName: string; kind?: string; role?: string; deactivatedAt?: Date | null };
const ACCOUNT_FIELDS = "username fullName kind role deactivatedAt";
const isActive = (account: Account) => account.kind !== "machine" && !account.deactivatedAt;

interface TargetRelation {
  relation: string;
  label: string;
  permissions: ReadonlySet<string>;
}

// A custom role becomes the role of the same name here, or the largest preset its permissions cover: never more than it held
async function targetRelations(db: ScopedDb, spooled: SpooledExport): Promise<(stored: string) => TargetRelation | null> {
  const names = [...new Set([...spooled.roles.values()].map((role) => role.name.trim().toLowerCase()).filter(Boolean))];
  const here = names.length
    ? await db.Role.find({ nameKey: { $in: names } }).select("name nameKey permissions").lean<{ _id: Types.ObjectId; name: string; nameKey: string; permissions: string[] }[]>()
    : [];
  const byName = new Map(here.map((role) => [role.nameKey, role]));
  const preset = (relation: string): TargetRelation => ({
    relation,
    label: ROLE_LABELS[relation as keyof typeof ROLE_LABELS],
    permissions: PRESET_ROLES[relation as keyof typeof PRESET_ROLES],
  });
  return (stored) => {
    if (isPresetRelation(stored)) return preset(stored);
    const role = spooled.roles.get(stored.toLowerCase());
    if (!role) return null;
    const same = byName.get(role.name.trim().toLowerCase());
    if (same && same.permissions.every((permission) => role.permissions.includes(permission))) {
      return { relation: String(same._id), label: same.name, permissions: new Set(same.permissions) };
    }
    return preset(largestPresetWithin(role.permissions));
  };
}

const rank = (target: TargetRelation) => ROLE_ORDER.indexOf(largestPresetWithin(target.permissions));

async function matchPeople(db: ScopedDb, spooled: SpooledExport, options: ImportOptions): Promise<Map<string, { account: Account | null; chosen: boolean }>> {
  const people = [...spooled.people.values()];
  const usernames = [...new Set(people.map((person) => person.username.toLowerCase()).filter(Boolean))];
  const chosenIds = Object.values(options.people ?? {}).filter((id): id is string => typeof id === "string");
  const [byName, chosen] = await Promise.all([
    usernames.length ? db.User.find({ username: { $in: usernames }, kind: { $ne: "machine" } }).select(ACCOUNT_FIELDS).lean<Account[]>() : [],
    chosenIds.length ? db.User.find({ _id: { $in: chosenIds }, kind: { $ne: "machine" } }).select(ACCOUNT_FIELDS).lean<Account[]>() : [],
  ]);
  const named = new Map(byName.map((account) => [account.username, account]));
  const pickable = new Map(chosen.map((account) => [String(account._id), account]));
  const matched = new Map<string, { account: Account | null; chosen: boolean }>();
  for (const person of people) {
    const choice = options.people?.[person.id];
    if (choice === null) {
      matched.set(person.id, { account: null, chosen: true });
    } else if (typeof choice === "string") {
      const account = pickable.get(choice.toLowerCase());
      if (!account) throw new ImportFileError(`${person.username || "A person"} is mapped to an account this organisation does not have`);
      matched.set(person.id, { account, chosen: true });
    } else {
      matched.set(person.id, { account: (person.username && named.get(person.username.toLowerCase())) || null, chosen: false });
    }
  }
  return matched;
}

function leftOut(spooled: SpooledExport): string[] {
  const project = spooled.project;
  const notes: string[] = [];
  for (const [collection, what] of Object.entries(LEFT_OUT)) {
    const count = spooled.counts[collection] ?? 0;
    if (count) notes.push(`${what} (${count.toLocaleString("en-US")})`);
  }
  const webhooks = Array.isArray(project.webhooks) ? project.webhooks.length : 0;
  if (webhooks) notes.push(plural(webhooks, "webhook"));
  const channels = Array.isArray(project.notificationChannels) ? project.notificationChannels.length : 0;
  if (channels) notes.push(plural(channels, "shared chat channel"));
  const pm = isRecord(project.pm) ? project.pm : {};
  const servers = Array.isArray(pm.mcpServers) ? pm.mcpServers.length : 0;
  if (servers) notes.push(plural(servers, "PM agent connection"));
  if (project.repositoryUrl || project.githubRepo || project.gitlabRepo || CONNECTORS.some((connector) => project[connector.target])) {
    const tokens = ["repository", ...CONNECTORS.map((connector) => connector.name)];
    notes.push(`${new Intl.ListFormat("en-US").format(tokens)} tokens: an export carries none, so paste them again in Project settings`);
  }
  if (spooled.crossBoardLinks) notes.push(plural(spooled.crossBoardLinks, "link to a task on another board", "links to tasks on other boards"));
  const autonomy = isRecord(pm.autonomy) ? pm.autonomy : {};
  if (autonomy.dailyReview || autonomy.handleNeedsHumanReview) notes.push("PM agent autonomy, which starts off on the new board");
  const refusedRules = (Array.isArray(project.boardRules) ? project.boardRules.length : 0) - rulesIn(project).length;
  if (refusedRules > 0) notes.push(`${plural(refusedRules, "board rule")} that a board here may not have`);
  const groups = Array.isArray(project.groupRoleMap) ? project.groupRoleMap.length : 0;
  if (groups) notes.push(`${plural(groups, "sign-in group mapping")}: set them again in Project settings, against this organisation's groups`);
  const worker = isRecord(project.worker) ? project.worker : {};
  const policy = isRecord(worker.policy) ? worker.policy : {};
  if (policy.installCommand || policy.buildCommand || policy.testCommand || policy.workingDirectory) {
    notes.push("the workers' install, build and test commands and working directory: set them again in Project settings");
  }
  if (worker.enabled) notes.push("workers, which start off on the new board");
  return notes;
}

async function takenKeys(db: ScopedDb): Promise<Set<string>> {
  const projects = await db.Project.find({}).select("key formerKeys").lean<{ key: string; formerKeys?: string[] }[]>();
  return new Set(projects.flatMap((project) => [project.key, ...(project.formerKeys ?? [])]));
}

export async function planImport(db: ScopedDb, spooled: SpooledExport, options: ImportOptions, dryRun: boolean) {
  const sourceKey = String(spooled.project.key ?? "");
  const key = (options.key ?? sourceKey).trim().toUpperCase();
  const sourceName = String(spooled.project.name ?? "").trim();
  const name = ((options.name ?? "").trim() || sourceName || sourceKey).slice(0, PROJECT_NAME_MAX_LENGTH);
  const keysTaken = await takenKeys(db);
  const matched = await matchPeople(db, spooled, options);
  const relationOf = await targetRelations(db, spooled);
  const roleOf = new Map<string, TargetRelation>();
  for (const grant of spooled.grants) {
    const target = relationOf(grant.relation);
    const held = roleOf.get(grant.subject);
    if (target && (!held || rank(target) < rank(held))) roleOf.set(grant.subject, target);
  }
  const uploads = organisationUploads(db);
  const stored = (await uploads?.bytesStored()) ?? 0;
  const { bytes: limit } = await storageLimitOf(db);

  const keyTaken = keysTaken.has(key);
  const refusal = !isValidProjectKey(key)
    ? PROJECT_KEY_RULE
    : keyTaken
      ? `The key ${key} is already used by another board here; choose another one`
      : limit && stored + spooled.fileBytes > limit
        ? `The board's files take ${formatStorage(spooled.fileBytes)}, and this organisation has ${formatStorage(Math.max(0, limit - stored))} of file storage left`
        : null;

  const counts = spooled.counts;
  const preview: ImportPreview = {
    dryRun,
    exportedAt: spooled.exportedAt?.toISOString() ?? null,
    project: { name, key, sourceKey, keyTaken },
    counts: {
      tasks: counts.Task ?? 0,
      comments: counts.Comment ?? 0,
      history: counts.ActivityLog ?? 0,
      sprints: counts.Sprint ?? 0,
      boardRules: rulesIn(spooled.project).length,
      auditEntries: counts.ProjectAuditLog ?? 0,
      files: counts[FILES] ?? 0,
      fileBytes: spooled.fileBytes,
    },
    people: [...spooled.people.values()]
      .map((person) => {
        const { account, chosen } = matched.get(person.id)!;
        const match = account
          ? { id: String(account._id), username: account.username, fullName: account.fullName, active: isActive(account), chosen }
          : !chosen && person.username === PM_USERNAME
            ? { id: "", username: PM_USERNAME, fullName: "PM Agent", active: false, chosen }
            : null;
        return { ...person, match, role: roleOf.get(person.id)?.label ?? null };
      })
      .sort((a, b) => b.rows - a.rows || a.username.localeCompare(b.username)),
    leftOut: leftOut(spooled),
    storage: { needed: spooled.fileBytes, stored, limit },
    refusal,
  };
  return { preview, key, name, keysTaken, matched, roleOf };
}

async function placeholderName(db: ScopedDb, wanted: string, reserved: Set<string>): Promise<string> {
  const base = isValidUsername(wanted) && !isReservedUsername(wanted) ? wanted : FORMER_MEMBER.username;
  for (let n = 0; ; n++) {
    const candidate = n === 0 ? base : `${base.slice(0, 32 - String(n).length - 1)}-${n}`;
    if (reserved.has(candidate)) continue;
    if (!(await db.User.exists({ username: candidate }))) return candidate;
  }
}

async function discard(db: ScopedDb, project: Types.ObjectId, placeholders: Types.ObjectId[]) {
  await organisationUploads(db)?.discardProject(String(project));
  const tasks = (await db.Task.find({ project }).select("_id").lean()).map((task) => task._id);
  const steps = await Promise.allSettled([
    db.Comment.deleteMany({ task: { $in: tasks } }),
    db.ActivityLog.deleteMany({ project }),
    db.ProjectAuditLog.deleteMany({ project }),
    db.Grant.deleteMany({ objectType: "project", object: project }),
    db.Sprint.deleteMany({ project }),
  ]);
  for (const step of steps) if (step.status === "rejected") console.error("[project-import] a failed import left rows behind", step.reason);
  await db.Task.deleteMany({ project });
  await db.Project.deleteOne({ _id: project });
  if (placeholders.length) await db.User.deleteMany({ _id: { $in: placeholders } });
}

export async function runProjectImport(
  db: ScopedDb,
  importer: Types.ObjectId,
  spooled: SpooledExport,
  options: ImportOptions,
  { dryRun }: { dryRun: boolean }
): Promise<ImportPreview> {
  const plan = await planImport(db, spooled, options, dryRun);
  if (dryRun || plan.preview.refusal) return plan.preview;

  const project = new Types.ObjectId();
  const placeholders: Types.ObjectId[] = [];
  const people = new Map<string, MappedPerson>();
  const grants = new Map<string, TargetRelation>();
  try {
    const reserved = new Set<string>();
    let formerMember: MappedPerson | null = null;
    for (const person of spooled.people.values()) {
      let { account } = plan.matched.get(person.id)!;
      if (!account && !plan.matched.get(person.id)!.chosen && person.username === PM_USERNAME) {
        const pm = await getPmUser(db);
        account = { _id: pm._id, username: pm.username, fullName: pm.fullName, kind: pm.kind };
      }
      if (account) {
        const active = isActive(account);
        const role = plan.roleOf.get(person.id);
        const subject = String(account._id);
        if (active && role && subject !== String(importer)) {
          const held = grants.get(subject);
          if (!held || rank(role) < rank(held)) grants.set(subject, role);
        }
        const unlimited = account.role === "admin" || subject === String(importer);
        people.set(person.id, {
          id: account._id,
          active,
          canRead: active && (unlimited || !!role),
          canWork: active && (unlimited || (!!role && TAKES_ASSIGNMENTS.some((permission) => role.permissions.has(permission)))),
        });
        continue;
      }
      if (person.rows === 0) continue;
      if (!person.username && formerMember) {
        people.set(person.id, formerMember);
        continue;
      }
      const username = await placeholderName(db, person.username.toLowerCase() || FORMER_MEMBER.username, reserved);
      reserved.add(username);
      const fullName = stripControlCharacters(person.fullName).trim().slice(0, FULL_NAME_MAX_LENGTH).trim();
      const created = await db.User.create({
        username,
        fullName: fullName || (person.username ? username : FORMER_MEMBER.fullName),
        email: "",
        role: "member",
        kind: "human",
        deactivatedAt: new Date(),
      });
      placeholders.push(created._id);
      const mapped = { id: created._id, active: false, canRead: false, canWork: false };
      if (!person.username) formerMember = mapped;
      people.set(person.id, mapped);
    }

    const ids = new Map<string, Types.ObjectId>([[spooled.sourceProject, project]]);
    const ctx: RowContext = {
      project,
      key: plan.key,
      sourceKey: plan.preview.project.sourceKey,
      name: plan.name,
      maxTaskNumber: spooled.maxTaskNumber,
      rowIds: spooled.rowIds,
      taskIds: spooled.taskIds,
      sprintIds: spooled.sprintIds,
      keysTaken: plan.keysTaken,
      newId: (hex) => {
        let id = ids.get(hex);
        if (!id) ids.set(hex, (id = new Types.ObjectId()));
        return id;
      },
      person: (hex) => {
        const mapped = people.get(hex);
        if (!mapped) throw new Error("A row names a person the first reading of the file did not");
        return mapped;
      },
    };

    const uploads = organisationUploads(db);
    const writers: Record<string, (rows: Record<string, unknown>[]) => Promise<unknown>> = {
      Sprint: (rows) => db.Sprint.insertMany(rows, { timestamps: false }),
      Task: (rows) => db.Task.insertMany(rows, { timestamps: false }),
      Comment: (rows) => db.Comment.insertMany(rows, { timestamps: false }),
      ActivityLog: (rows) => db.ActivityLog.insertMany(rows, { timestamps: false }),
      ProjectAuditLog: (rows) => db.ProjectAuditLog.insertMany(rows, { timestamps: false }),
      [FILES]: (rows) => uploads!.restoreFiles(rows),
      [CHUNKS]: (rows) => uploads!.restoreChunks(rows),
    };
    let projectRow: Record<string, unknown> | null = null;
    let batch: { collection: string; rows: Record<string, unknown>[] } | null = null;
    const flush = async () => {
      if (batch?.rows.length) await writers[batch.collection](batch.rows);
      batch = null;
    };
    for await (const { collection, document } of spooledRows(spooled.path)) {
      const row = importedRow(collection, document, ctx, spooled.fileIds);
      if (!row) continue;
      if (collection === "Project") {
        projectRow = row;
        continue;
      }
      if (!writers[collection]) continue;
      if (batch && batch.collection !== collection) await flush();
      batch ??= { collection, rows: [] };
      batch.rows.push(row);
      if (batch.rows.length >= WRITE_BATCH) await flush();
    }
    await flush();

    const grantRows = [
      { subject: importer, relation: "owner", objectType: "project", object: project, createdBy: importer, source: "manual" },
      ...[...grants].map(([subject, role]) => ({ subject: new Types.ObjectId(subject), relation: role.relation, objectType: "project", object: project, createdBy: importer, source: "manual" })),
    ];
    const grantees = await db.User.find({ _id: { $in: [...grants.keys()] } }).select("username").lean<{ _id: Types.ObjectId; username: string }[]>();
    const usernameOf = new Map(grantees.map((account) => [String(account._id), account.username]));
    await db.Grant.insertMany(grantRows);
    const importedRules = plan.preview.counts.boardRules;
    await db.ProjectAuditLog.create({
      project,
      user: importer,
      action: "project_imported",
      detail: "",
      lines: [
        `Imported from ${plan.preview.project.sourceKey}, exported ${spooled.exportedAt?.toISOString() ?? "at an unknown time"}`,
        `${plural(plan.preview.counts.tasks, "task")}, ${plural(plan.preview.counts.comments, "comment")}, ${plural(plan.preview.counts.files, "file")}`,
        ...(importedRules > 0 ? [`${plural(importedRules, "board rule")} for its agents`] : []),
        ...(placeholders.length ? [`${plural(placeholders.length, "placeholder account")} for people with no account here`] : []),
        ...[...grants].map(([subject, role]) => `@${usernameOf.get(subject) ?? subject} was given ${role.label}`),
      ],
    });
    await db.Project.insertMany([projectRow!], { timestamps: false });
    return {
      ...plan.preview,
      created: { id: String(project), key: plan.key, placeholders: placeholders.length, grants: grantRows.length },
    };
  } catch (error) {
    await discard(db, project, placeholders).catch((reason) => console.error("[project-import] a failed import could not be taken back", reason));
    throw error;
  }
}
