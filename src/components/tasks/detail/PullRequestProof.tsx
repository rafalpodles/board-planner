"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/Button";
import { timeAgo } from "@/lib/time";
import type { ApiCheckReport, ApiLinkedPR, ApiPullRequestProof, ProofObjection } from "@/types";

const short = (commit: string) => commit.slice(0, 7);

const LOOK = {
  proven: { label: "Proven", glyph: "✓", tone: "text-success" },
  waiting: { label: "Not Proven Yet", glyph: "●", tone: "text-warning" },
  refused: { label: "Not Proven", glyph: "✕", tone: "text-danger" },
  notProven: { label: "Not Proven", glyph: null, tone: "" },
};

const refusedIn = ({ checks, refusedBy }: ApiCheckReport) =>
  refusedBy !== undefined || (checks ?? []).some(({ result }) => result === "refused");

const AGAINST: Partial<Record<ProofObjection, string>> = {
  checkRefused: "a check refused it",
  runRefused: "the agent's run was refused",
  newerCommit: "a run has a newer commit",
  laterRunRefused: "a later run was refused",
  fork: "it is from a fork",
  headRepositoryGone: "its fork is gone",
  tooManyRuns: "there are too many runs to check",
};

const GREEN_ONLY: ProofObjection[] = ["nothingRan", "ciIncomplete", "passNotRecorded"];

function FirstObjection({ proof: { ci, against } }: { proof: ApiPullRequestProof }) {
  const reason = against.map((objection) => AGAINST[objection]).find(Boolean);
  if (!reason) return null;
  const passed = ci === "success" && !GREEN_ONLY.some((objection) => against.includes(objection));
  return `, ${passed ? "but" : "and"} ${reason}`;
}

function CiLink({ href, children }: { href: string | null; children: string }) {
  if (!href) return children;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`${children} (opens in a new tab)`}
      className="focus-ring rounded text-primary underline"
    >
      {children}
    </a>
  );
}

function WhatCiSaid({ proof, provider }: { proof: ApiPullRequestProof; provider: ApiLinkedPR["provider"] }) {
  const { state, commit, ci, ciUrl, failedCheck, waitingFor, against } = proof;
  if (state === null) return "the board has not read it yet";
  if (provider === "gitlab") return "GitLab CI is not read";
  if (!commit || !ci) return "latest commit unknown";
  if (ci === "none") return `no CI result for ${short(commit)}`;
  if (ci === "unknown") return `CI not read for ${short(commit)}`;
  if (waitingFor) return `waiting for "${waitingFor}" on ${short(commit)}`;
  if (ci === "failure" && failedCheck) {
    return (
      <>
        CI failed in <CiLink href={ciUrl}>{failedCheck}</CiLink> on {short(commit)}
      </>
    );
  }
  if (against.includes("nothingRan")) {
    return (
      <>
        <CiLink href={ciUrl}>nothing ran in CI</CiLink> on {short(commit)}
      </>
    );
  }
  if (against.includes("ciIncomplete")) {
    return (
      <>
        <CiLink href={ciUrl}>no full pass from CI</CiLink> on {short(commit)}
      </>
    );
  }
  return (
    <>
      <CiLink href={ciUrl}>{{ success: "CI passed", failure: "CI failed", running: "CI is running" }[ci]}</CiLink> on {short(commit)}
      {against.includes("passNotRecorded") && ", details not recorded"}
    </>
  );
}

export function ReportedBy({ fromWorker, machine, owner, at }: Pick<ApiCheckReport, "fromWorker" | "machine" | "owner" | "at">) {
  const sender = !fromWorker ? "Posted by a person" : machine ? `${machine} (${owner ?? "no owner"})` : "Removed machine";
  return (
    <>
      {sender} · <time dateTime={at}>{timeAgo(at)}</time>
    </>
  );
}

function Report({ report }: { report: ApiCheckReport }) {
  const { commit, standing, checks, refusedBy, fromWorker } = report;
  const counts = standing === "current" && fromWorker;
  return (
    <li data-testid="check-report" className="flex flex-col gap-0.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
        {standing === "outOfDate" && <span className="font-medium text-warning">Out of Date</span>}
        {standing === "newer" && <span className="font-medium text-warning">Newer Commit</span>}
        {refusedBy !== undefined && (
          <span className="min-w-0 break-words font-medium text-danger">
            <span aria-hidden>✕</span> Run Refused{refusedBy && `: ${refusedBy}`}
          </span>
        )}
        {checks === null && refusedBy === undefined && <span className="font-medium">Not Reported</span>}
        {checks?.length === 0 && <span className="font-medium">No Result</span>}
        {checks?.map(({ name, result }, at) => (
          <span key={`${at}-${name}`} className="min-w-0 break-words">
            <span aria-hidden className={result === "refused" ? "text-danger" : counts ? "text-success" : "text-text-muted"}>
              {result === "refused" ? "✕" : "✓"}
            </span>{" "}
            {name} <span className={result === "refused" ? "font-medium text-danger" : "sr-only"}>{result}</span>
          </span>
        ))}
      </div>
      <p className="break-words text-text-muted">
        {commit ? <span className="font-mono">{short(commit)}</span> : "No commit named"} · <ReportedBy {...report} />
      </p>
    </li>
  );
}

/** Under a pull request: whether the commit that would be merged is proven, then who reported what about it. */
export function PullRequestProof({
  proof,
  provider,
  expectsReports,
}: {
  proof: ApiPullRequestProof;
  provider?: ApiLinkedPR["provider"];
  expectsReports: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  const heading = useId();
  const { verdict, against, reports, omitted = 0 } = proof;
  if (verdict === null && reports.length === 0) return null;

  const failed = proof.ci === "failure" || against.includes("checkRefused") || against.includes("runRefused");
  const look = LOOK[verdict === "notProven" && failed ? "refused" : (verdict ?? "notProven")];

  const comparable = reports.filter(({ standing }) => standing !== "outOfDate");
  const shown = comparable.length > 0 ? comparable : reports.slice(0, 1);
  const older = reports.slice(shown.length);
  const olderRefused = older.filter(refusedIn).length;

  return (
    <div data-testid="pr-proof" data-verdict={verdict ?? "closed"} className="flex flex-col gap-1.5 px-3 pb-2 text-xs">
      {verdict && (
        <p className="break-words">
          {look.glyph && (
            <>
              <span aria-hidden className={look.tone}>
                {look.glyph}
              </span>{" "}
            </>
          )}
          <span className="font-semibold">{look.label}</span>
          <span className="text-text-muted">
            : <WhatCiSaid proof={proof} provider={provider} />
            <FirstObjection proof={proof} />
          </span>
        </p>
      )}
      {(reports.length > 0 || expectsReports) && (
        <div className="flex flex-col gap-1.5 sm:flex-row sm:gap-3">
          <span id={heading} className="shrink-0 text-text-muted">Agent Checks</span>
          {reports.length === 0 ? (
            <span className="font-medium">Not Reported</span>
          ) : (
            <div className="flex min-w-0 flex-col items-start gap-1.5">
              <ul aria-labelledby={heading} className="flex flex-col gap-1.5">
                {[...shown, ...(showAll ? older : [])].map((report, at) => (
                  <Report key={at} report={report} />
                ))}
              </ul>
              {older.length > 0 && (
                <Button type="button" variant="linkMuted" size="sm" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
                  {showAll ? "Hide" : "Show"} {older.length} Out of Date{olderRefused > 0 && `, ${olderRefused} Refused`}
                </Button>
              )}
              {omitted > 0 && <p className="text-text-muted">{omitted} more</p>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
