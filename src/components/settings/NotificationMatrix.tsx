"use client";

import { useOrganisation } from "@/hooks/use-organisation";
import { mailOff } from "@/lib/cloud-copy";
import { useId } from "react";
import Link from "next/link";
import { NOTIFICATION_TYPES, NotificationMatrix, NotificationType } from "@/types";
import { Switch } from "@/components/ui/Switch";

const ROW_LABEL: Record<NotificationType, string> = {
  task_assigned: "A task is assigned to you",
  mentioned: "Somebody mentions you",
  agent_asks: "An agent asks a question on a task you follow",
  status_changed: "A task you follow changes column",
  comment_added: "A task you follow gets a comment",
  task_linked: "A task you follow gains or loses a dependency",
  board_access: "You are added to a board, or your role on one changes",
  token_expiring: "A GitHub or GitLab token on a board you own expires within a week",
  // Replaced on the project screen, where "a board" has an answer — see PROJECT_ROW_LABEL
  task_created: "Anybody creates a task on a board",
};

/** The rows whose wording depends on which screen the grid is on. */
const PROJECT_ROW_LABEL: Partial<Record<NotificationType, string>> = {
  task_created: "Anybody creates a task on this board",
  board_access: "Your role on this board changes",
  token_expiring: "This board's GitHub or GitLab token expires within a week",
};

const OFF = { inApp: false, email: false, chat: false };

export interface MailAvailability {
  server: boolean;
  address: boolean;
}

export type MailUnavailable = "server" | "address";

export function mailUnavailable(mail: MailAvailability | undefined): MailUnavailable | undefined {
  if (!mail) return undefined;
  if (!mail.server) return "server";
  if (!mail.address) return "address";
  return undefined;
}

function MailHint({ reason, withDigest }: { reason: MailUnavailable; withDigest: boolean }) {
  const cloud = useOrganisation().organisation?.cloud === true;
  if (reason === "server") return <>{mailOff(cloud, withDigest)}</>;
  return (
    <>
      Add an e-mail address to{" "}
      <Link href="/settings/profile" className="underline">
        your profile
      </Link>{" "}
      to get {withDigest ? "these and the daily digest" : "these"} by e-mail.
    </>
  );
}

const COLUMNS = [
  { key: "inApp", label: "In App" },
  { key: "email", label: "E-mail" },
  { key: "chat", label: "Chat" },
] as const;

export function NotificationMatrixEditor({
  value,
  onChange,
  disabled = false,
  chatDisabled = false,
  chatDisabledHint,
  emailUnavailable,
  emailHintId,
  scope = "global",
}: {
  value: NotificationMatrix;
  onChange: (next: NotificationMatrix) => void;
  disabled?: boolean;
  /** No personal webhook configured: ticking the column would deliver nowhere, which fails silently */
  chatDisabled?: boolean;
  chatDisabledHint?: string;
  /** No mail server on the instance, or no address on the account: the column would send nothing */
  emailUnavailable?: MailUnavailable;
  /** For a control outside the grid that the same hint explains, like the digest box */
  emailHintId?: string;
  /** Which board the grid is being read against, for the rows that say "a board" otherwise */
  scope?: "global" | "project";
}) {
  const ownHintId = useId();
  const mailHintId = emailHintId ?? `${ownHintId}-mail`;
  const chatHintId = `${ownHintId}-chat`;
  const emailDisabled = !!emailUnavailable;
  const showChatHint = chatDisabled && !!chatDisabledHint;

  const labelOf = (type: NotificationType) =>
    (scope === "project" && PROJECT_ROW_LABEL[type]) || ROW_LABEL[type];

  function toggle(type: NotificationType, column: (typeof COLUMNS)[number]["key"]) {
    // Optional: a grid saved before a row existed has no entry for it, and a click must not be
    // the way that is discovered. The server fills the gap; this is the belt to that brace.
    onChange({ ...value, [type]: { ...OFF, ...value[type], [column]: !value[type]?.[column] } });
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border">
            <th className="py-2 pr-4 text-left text-meta font-medium text-text-muted">Tell Me When</th>
            {COLUMNS.map((c) => (
              <th key={c.key} className="w-20 py-2 text-center text-meta font-medium text-text-muted">
                {c.label}
                {c.key === "chat" && chatDisabled && (
                  <span className="block text-caption font-normal">not connected</span>
                )}
                {c.key === "email" && emailDisabled && (
                  <span className="block text-caption font-normal">unavailable</span>
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {NOTIFICATION_TYPES.map((type) => (
            <tr key={type} className="border-b border-border last:border-0">
              <td className="py-2.5 pr-4">{labelOf(type)}</td>
              {COLUMNS.map((c) => {
                const off =
                  disabled ||
                  (c.key === "chat" && chatDisabled) ||
                  (c.key === "email" && emailDisabled);
                const describedBy =
                  c.key === "email" && emailDisabled
                    ? mailHintId
                    : c.key === "chat" && showChatHint
                      ? chatHintId
                      : undefined;
                return (
                  <td key={c.key} className="py-2.5 text-center">
                    <span className="inline-flex">
                      <Switch
                        label={`${labelOf(type)}: ${c.label}`}
                        labelHidden
                        checked={!!value[type]?.[c.key]}
                        disabled={off}
                        describedBy={describedBy}
                        onChange={() => toggle(type, c.key)}
                      />
                    </span>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>

      {emailUnavailable && (
        <p id={mailHintId} className="mt-3 text-xs text-text-muted">
          <MailHint reason={emailUnavailable} withDigest={scope === "global"} />
        </p>
      )}
      {showChatHint && (
        <p id={chatHintId} className="mt-3 text-xs text-text-muted">
          {chatDisabledHint}
        </p>
      )}
    </div>
  );
}
