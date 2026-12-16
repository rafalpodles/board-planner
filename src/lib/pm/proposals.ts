import type { ScopedDb } from "@/lib/db-scope";
import { permissionsIn, type IdentifiedSubject } from "@/lib/grants";
import { PERMISSION_LABELS, type Permission } from "@/lib/permissions";
import { logProjectAudit } from "@/lib/projectAudit";
import { canonicalObjectId } from "@/lib/object-id";
import { refused, type ConfigResult } from "@/lib/board-config/result";
import { addColumn } from "@/lib/board-config/columns";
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

export const PROPOSAL_OPERATIONS: Record<string, OperationKind> = {
  "column.add": {
    permissions: () => ["column.manage"],
    apply: (db, projectId, actor, args) => addColumn(db, projectId, actor, args),
  },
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
  if (proposal.status !== "pending") return refused(`This proposal was already ${proposal.status}`, 409);

  const decided = { decidedBy: person._id, decidedAt: new Date() };

  if (decision === "dismiss") {
    const after = await settle(db, messageId, "pending", { status: "dismissed", ...decided });
    if (!after) return refused("This proposal was decided meanwhile", 409);
    return { ok: true, data: apiProposal(after.proposal)! };
  }

  const operations = proposal.operations as IPmProposalOperation[];
  const unknown = operations.find((op) => !PROPOSAL_OPERATIONS[op.kind]);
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

  for (const [index, op] of operations.entries()) {
    const result = await PROPOSAL_OPERATIONS[op.kind].apply(db, projectId, person, op.args, held);
    if (!result.ok) {
      const done = operations.slice(0, index).map((o) => o.summary);
      const error =
        `${op.summary}: ${result.error}.` +
        (done.length ? ` Applied before it: ${done.join("; ")}.` : " Nothing was changed.");
      const after = await settle(db, messageId, "applying", { status: "failed", error });
      return refused(after?.proposal?.error ?? error, result.status === 404 ? 409 : result.status);
    }
    await db.PmMessage.updateOne(
      { _id: messageId },
      { $set: { [`proposal.operations.${index}.applied`]: true } }
    );
  }

  const after = await settle(db, messageId, "applying", { status: "applied" });
  logProjectAudit(db, projectId, person._id, "settings_updated", [
    "Applied a change the PM agent proposed:",
    ...operations.map((op) => op.summary),
  ]);
  return { ok: true, data: apiProposal(after?.proposal)! };
}
