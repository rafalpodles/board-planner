import { raiseBoardVersion } from "@/lib/board-version";
import type { ScopedDb } from "@/lib/db-scope";
import { permissionsIn, type IdentifiedSubject } from "@/lib/grants";
import { PERMISSION_LABELS, type Permission } from "@/lib/permissions";
import { logProjectAudit } from "@/lib/projectAudit";
import { canonicalObjectId } from "@/lib/object-id";
import { refused, type ConfigResult } from "@/lib/board-config/result";
import { addColumn, renameColumn, replaceColumns } from "@/lib/board-config/columns";
import { addCategory, deleteCategory, updateCategory } from "@/lib/board-config/categories";
import { addField, addFieldOption, deleteField, updateField } from "@/lib/board-config/custom-fields";
import { effectiveColumns, type AnyColumn } from "@/lib/columns";
import { normalizeOptions } from "@/lib/custom-fields";
import { turnRunningFor } from "./turn-lock";
import type { ApiPmProposal, IPmProposal, IPmProposalOperation } from "@/types";

export interface ProposedOperation {
  kind: string;
  args: Record<string, unknown>;
  summary: string;
}

interface OperationKind {
  permissions(args: Record<string, unknown>): Permission[];
  apply(
    db: ScopedDb,
    projectId: string,
    actor: IdentifiedSubject,
    args: Record<string, unknown>,
    held: ReadonlySet<Permission>
  ): Promise<ConfigResult<unknown>>;
}

const NO_LONGER = (what: string) => refused(`The ${what} no longer exists`, 409);

async function columnsNow(db: ScopedDb, projectId: string, columnId: unknown) {
  const project = await db.Project.findById(projectId).select("columns").lean();
  const columns = effectiveColumns(project?.columns as AnyColumn[] | undefined);
  return { columns, index: columns.findIndex((c) => c.id === columnId) };
}

async function fieldNow(db: ScopedDb, projectId: string, fieldId: unknown) {
  const project = await db.Project.findById(projectId).select("customFields").lean();
  return (project?.customFields ?? []).find((f) => String(f._id) === String(fieldId)) ?? null;
}

type OptionRow = { id: string; value: string; color: string; order?: number };
const optionRows = (options: unknown): OptionRow[] =>
  (normalizeOptions(options as never) as OptionRow[])
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((o) => ({ id: o.id, value: o.value, color: o.color }));

const never = async () => false;

export const PROPOSAL_OPERATIONS: Record<string, OperationKind> = {
  "column.add": {
    permissions: () => ["column.manage"],
    apply: (db, projectId, actor, args) => addColumn(db, projectId, actor, args),
  },
  "column.rename": {
    permissions: () => ["column.manage"],
    apply: (db, projectId, actor, args) => renameColumn(db, projectId, actor, String(args.columnId), args.label),
  },
  "column.update": {
    permissions: () => ["column.manage"],
    async apply(db, projectId, actor, args) {
      const { columns, index } = await columnsNow(db, projectId, args.columnId);
      if (index < 0) return NO_LONGER("column");
      const change = args.change as Partial<AnyColumn>;
      return replaceColumns(db, projectId, actor, columns.map((c, i) => (i === index ? { ...c, ...change } : c)));
    },
  },
  "column.move": {
    permissions: () => ["column.manage"],
    async apply(db, projectId, actor, args) {
      const { columns, index } = await columnsNow(db, projectId, args.columnId);
      if (index < 0) return NO_LONGER("column");
      const reordered = [...columns];
      const [moving] = reordered.splice(index, 1);
      reordered.splice(Math.min(Math.max(Number(args.position) - 1, 0), reordered.length), 0, moving);
      return replaceColumns(db, projectId, actor, reordered.map((c, order) => ({ ...c, order })));
    },
  },
  "column.remove": {
    permissions: () => ["column.manage"],
    async apply(db, projectId, actor, args) {
      const { columns, index } = await columnsNow(db, projectId, args.columnId);
      if (index < 0) return NO_LONGER("column");
      return replaceColumns(db, projectId, actor, columns.filter((_, i) => i !== index).map((c, order) => ({ ...c, order })));
    },
  },
  "category.add": {
    permissions: () => ["category.edit"],
    apply: (db, projectId, actor, args) => addCategory(db, projectId, actor, args),
  },
  "category.update": {
    permissions: () => ["category.edit"],
    apply: (db, projectId, actor, args) => updateCategory(db, projectId, actor, args),
  },
  "category.delete": {
    permissions: () => ["category.delete"],
    apply: (db, projectId, actor, args) => deleteCategory(db, projectId, actor, args.name),
  },
  "field.add": {
    permissions: () => ["field.edit"],
    apply: (db, projectId, actor, args) => addField(db, projectId, actor, args),
  },
  "field.update": {
    permissions: () => ["field.edit"],
    apply: (db, projectId, actor, args) =>
      updateField(db, projectId, actor, String(args.fieldId), args.changes as Record<string, unknown>, never),
  },
  "field.delete": {
    permissions: () => ["field.delete"],
    async apply(db, projectId, actor, args) {
      if (!(await fieldNow(db, projectId, args.fieldId))) return NO_LONGER("field");
      return deleteField(db, projectId, actor, String(args.fieldId));
    },
  },
  "option.add": {
    permissions: () => ["field.edit"],
    apply: (db, projectId, actor, args) =>
      addFieldOption(db, projectId, actor, String(args.fieldId), { value: args.value, color: args.color }),
  },
  "option.update": {
    permissions: () => ["field.edit"],
    async apply(db, projectId, actor, args) {
      const field = await fieldNow(db, projectId, args.fieldId);
      const options = optionRows(field?.options);
      if (!field || !options.some((o) => o.id === args.optionId)) return NO_LONGER("option");
      const updated = options.map((o) =>
        o.id === args.optionId
          ? { ...o, ...(typeof args.value === "string" ? { value: args.value } : {}), ...(typeof args.color === "string" ? { color: args.color } : {}) }
          : o
      );
      return updateField(db, projectId, actor, String(args.fieldId), { options: updated }, never);
    },
  },
  "option.remove": {
    permissions: () => ["field.edit", "field.delete"],
    async apply(db, projectId, actor, args, held) {
      const field = await fieldNow(db, projectId, args.fieldId);
      const options = optionRows(field?.options);
      if (!field || !options.some((o) => o.id === args.optionId)) return NO_LONGER("option");
      return updateField(
        db,
        projectId,
        actor,
        String(args.fieldId),
        { options: options.filter((o) => o.id !== args.optionId) },
        async () => held.has("field.delete")
      );
    },
  },
};

/** Adds an operation to an answer's proposal, never to one a person has already decided */
export async function addToProposal(db: ScopedDb, messageId: unknown, op: ProposedOperation): Promise<boolean> {
  const operation = { ...op, applied: false };
  const unproposed: Record<string, unknown> = { _id: messageId, proposal: null };
  const started = await db.PmMessage.updateOne(unproposed, {
    $set: { proposal: { status: "pending", operations: [operation], decidedBy: null, decidedAt: null, error: "" } },
  });
  if (started.matchedCount > 0) return true;
  const pending: Record<string, unknown> = { _id: messageId, "proposal.status": "pending" };
  const added = await db.PmMessage.updateOne(pending, { $push: { "proposal.operations": operation } });
  return added.matchedCount > 0;
}

export const STUCK_APPLYING_MS = 5 * 60 * 1000;

/** A proposal whose apply was cut off by the process stopping, put down as failed with what it did */
export async function settleStuckProposals(db: ScopedDb, projectId: string, userId: string): Promise<void> {
  const stuck: Record<string, unknown> = {
    project: projectId,
    triggeredBy: userId,
    "proposal.status": "applying",
    "proposal.decidedAt": { $lt: new Date(Date.now() - STUCK_APPLYING_MS) },
  };
  for (const message of await db.PmMessage.find(stuck).select("proposal").lean()) {
    const operations = (message.proposal?.operations ?? []) as IPmProposalOperation[];
    const applied = operations.filter((op) => op.applied).map((op) => op.summary);
    const error =
      "The server stopped while applying it. " +
      (applied.length ? `Applied: ${applied.join("; ")}.` : "Nothing was changed.");
    await settle(db, String(message._id), "applying", { status: "failed", error });
  }
}

const STATUS_WORDS: Record<string, string> = {
  applying: "is being applied",
  applied: "was already applied",
  dismissed: "was already dismissed",
  failed: "already failed",
};

export const PROPOSAL_DECISIONS = ["apply", "dismiss"] as const;
export type ProposalDecision = (typeof PROPOSAL_DECISIONS)[number];

export function apiProposal(proposal: IPmProposal | null | undefined): ApiPmProposal | null {
  if (!proposal) return null;
  return {
    status: proposal.status,
    operations: proposal.operations.map((op) => ({ kind: op.kind, summary: op.summary, applied: !!op.applied })),
    decidedBy: proposal.decidedBy ? String(proposal.decidedBy) : null,
    decidedAt: proposal.decidedAt ? new Date(proposal.decidedAt).toISOString() : null,
    error: proposal.error ?? "",
  };
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

async function settle(db: ScopedDb, messageId: string, from: string, set: Record<string, unknown>) {
  const pendingAs: Record<string, unknown> = { _id: messageId, "proposal.status": from };
  return db.PmMessage.findOneAndUpdate(
    pendingAs,
    { $set: Object.fromEntries(Object.entries(set).map(([key, value]) => [`proposal.${key}`, value])) },
    { returnDocument: "after" }
  ).lean();
}

export async function decideProposal(
  db: ScopedDb,
  projectId: string,
  rawMessageId: string,
  person: IdentifiedSubject,
  decision: ProposalDecision
): Promise<ConfigResult<ApiPmProposal>> {
  const messageId = canonicalObjectId(rawMessageId);
  if (!messageId) return refused("No such proposal", 404);

  const message = await db.PmMessage.findOne({
    _id: messageId,
    project: projectId,
    role: "assistant",
    triggeredBy: person._id,
  }).lean();
  const proposal = message?.proposal;
  if (!proposal) return refused("No such proposal", 404);
  if (proposal.status !== "pending") return refused(`This proposal ${STATUS_WORDS[proposal.status] ?? proposal.status}`, 409);
  if (turnRunningFor(projectId, String(person._id))) {
    return refused("The PM agent is still answering; decide once it has finished", 409);
  }

  const decided = { decidedBy: person._id, decidedAt: new Date() };

  if (decision === "dismiss") {
    const after = await settle(db, messageId, "pending", { status: "dismissed", ...decided });
    if (!after) return refused("This proposal was decided meanwhile", 409);
    return { ok: true, data: apiProposal(after.proposal)! };
  }

  const operations = proposal.operations as IPmProposalOperation[];
  const unknown = operations.find((op) => !Object.hasOwn(PROPOSAL_OPERATIONS, op.kind));
  if (unknown) {
    const after = await settle(db, messageId, "pending", {
      status: "failed",
      error: `This change cannot be applied: ${unknown.summary}`,
      ...decided,
    });
    return refused(after?.proposal?.error ?? "This proposal was decided meanwhile", 409);
  }

  const held = new Set(await permissionsIn(db, person, projectId));
  const lacking = [
    ...new Set(operations.flatMap((op) => PROPOSAL_OPERATIONS[op.kind].permissions(op.args)).filter((p) => !held.has(p))),
  ];
  if (lacking.length > 0) {
    return refused(
      `Your role on this board does not let you ${lacking.map((p) => lowerFirst(PERMISSION_LABELS[p])).join(", ")}. Nothing was changed.`,
      403
    );
  }

  const claimed = await settle(db, messageId, "pending", { status: "applying", ...decided });
  if (!claimed) return refused("This proposal was decided meanwhile", 409);

  const failure = (index: number, reason: string) => {
    const done = operations.slice(0, index).map((o) => o.summary);
    return (
      `${operations[index].summary}: ${reason.replace(/\.$/, "")}.` +
      (done.length ? ` Applied before it: ${done.join("; ")}.` : " Nothing was changed.")
    );
  };

  let index = 0;
  try {
    for (; index < operations.length; index++) {
      const op = operations[index];
      const result = await PROPOSAL_OPERATIONS[op.kind].apply(db, projectId, person, op.args, held);
      if (!result.ok) {
        const error = failure(index, result.error);
        // The answer is a refusal, which the project middleware raises nothing for, and this much is on the board
        if (index > 0) await raiseBoardVersion(db, projectId);
        const after = await settle(db, messageId, "applying", { status: "failed", error });
        return refused(after?.proposal?.error ?? error, result.status === 404 ? 409 : result.status);
      }
      await db.PmMessage.updateOne({ _id: messageId }, { $set: { [`proposal.operations.${index}.applied`]: true } });
    }
  } catch (err) {
    await raiseBoardVersion(db, projectId);
    await settle(db, messageId, "applying", { status: "failed", error: failure(index, "the server could not finish it") }).catch(() => null);
    throw err;
  }

  const after = await settle(db, messageId, "applying", { status: "applied" });
  logProjectAudit(db, projectId, person._id, "settings_updated", [
    "Applied a change the PM agent proposed:",
    ...operations.map((op) => op.summary),
  ]);
  return { ok: true, data: apiProposal(after?.proposal)! };
}
