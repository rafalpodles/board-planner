import { Types } from "mongoose";
import { BOARD_RULES_MAX, parseBoardRule } from "@/lib/board-rule-text";

type Row = Record<string, unknown>;

const FILES = "uploads.files";
const CHUNKS = "uploads.chunks";
const HEX = /^[0-9a-f]{24}$/i;
const UPLOAD_LINK = /\/api\/uploads\/([0-9a-f]{24})/gi;

const isRecord = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);
const isObjectId = (v: unknown): v is Types.ObjectId => isRecord(v) && (v as { _bsontype?: string })._bsontype === "ObjectId";
const hexOf = (v: unknown): string | null => (isObjectId(v) ? v.toHexString() : typeof v === "string" && HEX.test(v) ? v.toLowerCase() : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const record = (v: unknown): Row => (isRecord(v) ? v : {});

export interface MappedPerson {
  id: Types.ObjectId;
  // A placeholder or a machine only keeps a name on history
  active: boolean;
  canRead: boolean;
  canWork: boolean;
}

export interface RowContext {
  project: Types.ObjectId;
  key: string;
  sourceKey: string;
  name: string;
  maxTaskNumber: number;
  rowIds: Set<string>;
  taskIds: Set<string>;
  sprintIds: Set<string>;
  newId: (hex: string) => Types.ObjectId;
  person: (hex: string) => MappedPerson;
  keysTaken: Set<string>;
}

/** The board's rules that may come across: checked as if they were written here */
export function rulesIn(project: Row): (Row & { text: string })[] {
  const taken = new Set<string>();
  return list(project.boardRules)
    .flatMap((each) => {
      const parsed = parseBoardRule(record(each).text);
      if (!parsed.ok || taken.has(parsed.text)) return [];
      taken.add(parsed.text);
      return [{ ...record(each), text: parsed.text }];
    })
    .slice(0, BOARD_RULES_MAX);
}

export function personRefs(collection: string, document: Row): string[] {
  const refs: unknown[] = [];
  switch (collection) {
    case "Project":
      refs.push(document.createdBy, document.owner, ...list(document.savedViews).map((view) => record(view).owner));
      refs.push(...rulesIn(document).flatMap((rule) => [rule.author, rule.editedBy]));
      break;
    case "Task":
      refs.push(
        document.assignee,
        document.assignedBy,
        document.pmAssignedFor,
        document.archivedBy,
        document.createdBy,
        record(document.decision).decidedBy,
        ...list(document.watchers)
      );
      break;
    case "Comment":
      refs.push(document.author, ...list(document.reactions).map((reaction) => record(reaction).user));
      break;
    case "ActivityLog":
    case "ProjectAuditLog":
      refs.push(document.user);
      break;
    case FILES:
      refs.push(record(document.metadata).uploadedBy);
      break;
  }
  return refs.map(hexOf).filter((ref): ref is string => ref !== null);
}

function remapped(value: unknown, ctx: RowContext, files: Set<string>): unknown {
  if (value === null || value === undefined || value instanceof Date) return value;
  if (isObjectId(value)) {
    const hex = value.toHexString();
    return ctx.rowIds.has(hex) ? ctx.newId(hex) : value;
  }
  if (typeof value === "string") {
    if (HEX.test(value) && ctx.rowIds.has(value.toLowerCase())) return ctx.newId(value.toLowerCase()).toHexString();
    return value.replace(UPLOAD_LINK, (link, hex: string) => (files.has(hex.toLowerCase()) ? `/api/uploads/${ctx.newId(hex.toLowerCase()).toHexString()}` : link));
  }
  if (Array.isArray(value)) return value.map((item) => remapped(item, ctx, files));
  if (isRecord(value)) {
    if ((value as { _bsontype?: string })._bsontype) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, remapped(item, ctx, files)]));
  }
  return value;
}

const personId = (ctx: RowContext, value: unknown) => {
  const hex = hexOf(value);
  return hex ? ctx.person(hex).id : null;
};

const idIf = (ctx: RowContext, value: unknown, may: (person: MappedPerson) => boolean) => {
  const hex = hexOf(value);
  if (!hex) return null;
  const mapped = ctx.person(hex);
  return may(mapped) ? mapped.id : null;
};

function uniqueIds(ids: (Types.ObjectId | null)[]): Types.ObjectId[] {
  const seen = new Set<string>();
  return ids.filter((id): id is Types.ObjectId => id !== null && !seen.has(id.toHexString()) && !!seen.add(id.toHexString()));
}

function importedProject(source: Row, { boardVersion: _boardVersion, ...row }: Row, ctx: RowContext): Row {
  const pm = record(row.pm);
  const worker = record(row.worker);
  const policy = record(worker.policy);
  const formerKeys = [ctx.sourceKey, ...list(source.formerKeys)].filter((key): key is string => typeof key === "string" && !!key && key !== ctx.key && !ctx.keysTaken.has(key));
  const counter = typeof row.taskCounter === "number" ? row.taskCounter : 0;
  return {
    ...row,
    _id: ctx.project,
    key: ctx.key,
    name: ctx.name,
    taskCounter: Math.max(counter, ctx.maxTaskNumber),
    formerKeys: [...new Set(formerKeys)],
    createdBy: personId(ctx, source.createdBy),
    ...(source.owner !== undefined && { owner: personId(ctx, source.owner) }),
    webhooks: [],
    notificationChannels: [],
    pm: { ...pm, mcpServers: [], autonomy: { ...record(pm.autonomy), dailyReview: false, handleNeedsHumanReview: false, lastReviewSlot: "" } },
    worker: {
      enabled: false,
      ...(worker.lockedByInstance === true && { lockedByInstance: true }),
      agent: null,
      policy: Object.fromEntries(["baseBranch", "taskTimeoutMs", "runCeilingMs"].filter((field) => policy[field] !== undefined).map((field) => [field, policy[field]])),
      policyOverrides: list(worker.policyOverrides).filter((field) => field === "baseBranch" || field === "taskTimeoutMs" || field === "runCeilingMs"),
    },
    githubConnection: {},
    gitlabConnection: {},
    githubWebhook: null,
    savedViews: list(row.savedViews).flatMap((view, index) => {
      const owner = hexOf(record(list(source.savedViews)[index]).owner);
      const mapped = owner ? ctx.person(owner) : null;
      if (!mapped || (!mapped.active && !record(view).shared)) return [];
      return [{ ...record(view), owner: mapped.id }];
    }),
    groupRoleMap: [],
    boardRules: rulesIn(source).map(({ text, author, createdAt, editedBy, editedAt }) => ({
      _id: new Types.ObjectId(),
      text,
      author: personId(ctx, author),
      createdAt: createdAt instanceof Date ? createdAt : new Date(),
      editedBy: personId(ctx, editedBy),
      editedAt: editedAt instanceof Date ? editedAt : null,
    })),
  };
}

function importedTask(source: Row, row: Row, ctx: RowContext): Row {
  const assignee = idIf(ctx, source.assignee, (person) => person.canWork);
  const sprint = hexOf(source.sprint);
  const parent = hexOf(source.recurringParentId);
  const { execution: _execution, hold: _hold, holdTakenBack: _holdTakenBack, triage: _triage, question: _question, earlierQuestions: _earlier, sentBack: _sentBack, ...kept } = row;
  return {
    ...kept,
    assignee,
    assignedBy: assignee ? personId(ctx, source.assignedBy) : null,
    pmAssignedFor: assignee ? idIf(ctx, source.pmAssignedFor, (person) => person.canWork) : null,
    watchers: uniqueIds(list(source.watchers).map((watcher) => idIf(ctx, watcher, (person) => person.canRead))),
    createdBy: personId(ctx, source.createdBy),
    archivedBy: personId(ctx, source.archivedBy),
    agent: null,
    decision: null,
    sprint: sprint && ctx.sprintIds.has(sprint) ? ctx.newId(sprint) : null,
    recurringParentId: parent && ctx.taskIds.has(parent) ? ctx.newId(parent) : null,
    blockedBy: list(source.blockedBy).flatMap((blocker) => {
      const hex = hexOf(blocker);
      return hex && ctx.taskIds.has(hex) ? [ctx.newId(hex)] : [];
    }),
    relations: list(source.relations).flatMap((relation) => {
      const hex = hexOf(record(relation).task);
      return hex && ctx.taskIds.has(hex) ? [{ ...record(relation), task: ctx.newId(hex) }] : [];
    }),
  };
}

// Null for a row that does not come across as it is: a grant is made from the plan, not copied
export function importedRow(collection: string, source: Row, ctx: RowContext, files: Set<string>): Row | null {
  const { organisation: _organisation, __v: _version, ...rest } = remapped(source, ctx, files) as Row;
  switch (collection) {
    case "Project":
      return importedProject(source, rest, ctx);
    case "Task":
      return importedTask(source, rest, ctx);
    case "Comment": {
      const { sourceDetail: _detail, editedSource: _editedSource, editedSourceDetail: _editedDetail, ...withoutOrigin } = rest;
      return {
        ...withoutOrigin,
        // What the file says of a comment's origin is its author's word, and a claim trusts "web-ui" (BP-1266)
        source: "import",
        author: personId(ctx, source.author),
        reactions: list(source.reactions).map((reaction) => ({ ...record(reaction), user: personId(ctx, record(reaction).user) })),
      };
    }
    case "ActivityLog":
      return { ...rest, project: ctx.project, user: personId(ctx, source.user) };
    case "ProjectAuditLog":
      return { ...rest, user: personId(ctx, source.user) };
    case FILES: {
      const uploader = hexOf(record(source.metadata).uploadedBy);
      return { ...rest, metadata: { ...record(rest.metadata), project: ctx.project, uploadedBy: uploader ? ctx.person(uploader).id.toHexString() : "" } };
    }
    case CHUNKS:
    case "Sprint":
      return rest;
    default:
      return null;
  }
}
