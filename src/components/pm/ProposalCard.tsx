"use client";

import { useState } from "react";
import { useApi } from "@/hooks/use-api";
import { emitBoardRefresh } from "@/lib/board-refresh";
import { Button } from "@/components/ui/Button";
import type { ApiPmProposal } from "@/types";

const OUTCOME: Record<ApiPmProposal["status"], string> = {
  pending: "Awaiting your confirmation",
  applying: "Applying…",
  applied: "Applied",
  dismissed: "Dismissed",
  failed: "Not applied",
};

export function ProposalCard({
  projectId,
  messageId,
  proposal,
  onDecided,
}: {
  projectId: string;
  messageId: string;
  proposal: ApiPmProposal;
  onDecided: (proposal: ApiPmProposal) => void;
}) {
  const api = useApi();
  const [busy, setBusy] = useState<"apply" | "dismiss" | null>(null);
  const [refusal, setRefusal] = useState("");

  async function decide(decision: "apply" | "dismiss") {
    setBusy(decision);
    setRefusal("");
    try {
      const decided: ApiPmProposal = await api.post(`/api/projects/${projectId}/pm/proposals/${messageId}`, { decision });
      onDecided(decided);
      if (decided.status === "applied") emitBoardRefresh(projectId);
    } catch (err) {
      setRefusal(err instanceof Error ? err.message : "Could not reach the server");
      const status = (err as { status?: number }).status;
      if (status !== 403) {
        const data = await api.get(`/api/projects/${projectId}/pm/messages?limit=50`).catch(() => null);
        const fresh = data?.messages?.find((m: { _id: string }) => m._id === messageId)?.proposal;
        if (fresh) onDecided(fresh);
        if (fresh?.status === "failed" && fresh.operations.some((op: { applied: boolean }) => op.applied)) {
          emitBoardRefresh(projectId);
        }
      }
    } finally {
      setBusy(null);
    }
  }

  const pending = proposal.status === "pending";
  const several = proposal.operations.length > 1;

  return (
    <section
      aria-label="Proposed board change"
      data-proposal-status={proposal.status}
      className="mt-2 rounded-lg border border-border bg-bg-input px-3 py-2"
    >
      <p className="text-xs font-medium text-text">
        {several ? `Proposed Board Changes (${proposal.operations.length})` : "Proposed Board Change"}
      </p>
      <ul className="mt-1 space-y-0.5 text-sm text-text">
        {proposal.operations.map((op, i) => (
          <li key={i} className="flex gap-1.5">
            <span aria-hidden className="text-text-muted">
              {op.applied ? "✓" : "•"}
            </span>
            <span className="min-w-0 break-words">{op.summary}</span>
          </li>
        ))}
      </ul>
      {pending ? (
        <>
          {several && <p className="mt-1 text-xs text-text-muted">Applied together, in this order.</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" onClick={() => decide("apply")} disabled={busy !== null}>
              {busy === "apply" ? "Applying…" : several ? "Apply All" : "Apply"}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => decide("dismiss")} disabled={busy !== null}>
              Dismiss
            </Button>
          </div>
        </>
      ) : (
        <p className="mt-1 text-xs text-text-muted" role="status">
          {OUTCOME[proposal.status]}
        </p>
      )}
      {proposal.status === "failed" && proposal.error && (
        <p className="mt-1 text-xs text-danger break-words">{proposal.error}</p>
      )}
      {refusal && proposal.status === "pending" && (
        <p className="mt-1 text-xs text-danger break-words" role="alert">
          {refusal}
        </p>
      )}
    </section>
  );
}
