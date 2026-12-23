"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/hooks/use-auth";
import { useAuditLog } from "@/hooks/use-audit-log";
import { INSTANCE_AUDIT_PAGE } from "@/lib/audit-page-size";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Button } from "@/components/ui/Button";
import { AuditFilters } from "@/components/audit/AuditFilters";
import { ApiInstanceAuditLog, INSTANCE_AUDIT_ACTIONS } from "@/types";
import { auditActionLabel, auditActor, auditIsNotable } from "@/lib/instance-audit-view";
import { Loading } from "@/components/ui/Spinner";

function NotableIcon() {
  return (
    <svg
      role="img"
      aria-label="Notable"
      data-testid="audit-notable"
      viewBox="0 0 24 24"
      className="h-3.5 w-3.5 shrink-0"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <title>Notable</title>
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </svg>
  );
}

const ACTION_OPTIONS = INSTANCE_AUDIT_ACTIONS.map((action) => ({
  value: action,
  label: action === "worker_command_sent" ? "Worker told to stop or pause" : auditActionLabel({ action, detail: "" }),
}));

export default function InstanceAuditPage() {
  const router = useRouter();
  const { isAdmin, isLoading: authLoading } = useAuth();
  const { rows: logs, more, loading, failed, answered, filters, apply, reload, loadMore } = useAuditLog<ApiInstanceAuditLog>(
    "/api/admin/audit",
    INSTANCE_AUDIT_PAGE
  );

  useEffect(() => {
    if (authLoading) return;
    if (!isAdmin) {
      router.replace("/projects");
      return;
    }
    reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin, authLoading, router]);

  if (authLoading || (isAdmin && !answered)) {
    return <Loading label="Loading the audit log" />;
  }
  if (!isAdmin) return null;

  return (
    <div className="max-w-6xl mx-auto">
      <div className="mb-6">
        <h2 className="text-title-md mb-1">Audit log</h2>
        <p className="text-sm text-text-muted">
          Organisation-wide actions: stopping a machine, enrolling one, committing a project to
          workers, an account created, made an administrator or deleted, and anything that changes
          how an account is signed into: a password set for somebody, a reset by email, or an
          address moved, whether by an administrator or by the account itself. Each project keeps
          its own log of its own settings, under that project.
        </p>
      </div>

      <AuditFilters actions={ACTION_OPTIONS} applied={filters} onApply={apply} exportUrl="/api/admin/audit/export" />

      {logs === null && !failed ? (
        <Loading label="Loading the audit log" />
      ) : logs === null ? (
        // Not the empty state: "nothing recorded yet" is a claim about this instance's history
        <LoadFailed
          testId="instance-audit-error"
          message="Failed to load the audit log."
          onRetry={reload}
        />
      ) : logs.length === 0 ? (
        <p className="text-sm text-text-muted">
          {Object.values(filters).some(Boolean) ? "No entries match these filters." : "Nothing recorded yet."}
        </p>
      ) : (
        <div className="border border-border rounded-lg overflow-hidden">
          <table className="w-full text-xs">
            <tbody>
              {/* Five columns, four of them nowrap, inside an overflow-hidden card: on a phone
                  every row was sliced mid-word with nothing to scroll. Below sm the row is a
                  wrapping block instead, and only the table shape is kept for wider screens. */}
              {logs.map((log) => (
                <tr
                  key={log._id}
                  className="flex flex-wrap gap-x-2 border-b border-border/50 px-3 py-2 last:border-b-0 sm:table-row sm:px-0 sm:py-0"
                >
                  <td className="align-top text-text-muted sm:table-cell sm:whitespace-nowrap sm:px-3 sm:py-2">
                    {new Date(log.createdAt).toLocaleString()}
                  </td>
                  {/* "system" for a machine, matching the project log — a worker spending its
                      enrolment token has no session to attribute the row to */}
                  <td className="align-top font-medium sm:table-cell sm:whitespace-nowrap sm:px-3 sm:py-2">
                    {auditActor(log)}
                  </td>
                  <td className="w-full align-top sm:table-cell sm:w-auto sm:whitespace-nowrap sm:px-3 sm:py-2">
                    <span
                      className={`flex items-center gap-1 ${
                        auditIsNotable(log) ? "text-danger" : "text-text-muted"
                      }`}
                    >
                      {auditIsNotable(log) && <NotableIcon />}
                      {auditActionLabel(log)}
                    </span>
                  </td>
                  <td className="align-top sm:table-cell sm:whitespace-nowrap sm:px-3 sm:py-2">
                    {log.target}
                  </td>
                  {/* w-full + max-w-0 is what lets a cell truncate instead of pushing the table
                      past its container */}
                  <td
                    className="w-full align-top text-text-muted sm:table-cell sm:max-w-0 sm:truncate sm:px-3 sm:py-2"
                    title={log.detail || undefined}
                  >
                    {log.detail}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {logs !== null && failed && (
        <LoadFailed
          testId="instance-audit-more-error"
          variant="row"
          className="mt-3"
          message="Failed to load more of the audit log."
          onRetry={loadMore}
        />
      )}
      {logs !== null && more && !failed && (
        <div className="mt-3 flex justify-center">
          <Button variant="secondary" size="sm" onClick={loadMore} disabled={loading}>
            {loading ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}
    </div>
  );
}
