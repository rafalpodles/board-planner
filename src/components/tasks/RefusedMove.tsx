"use client";

import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { DialogActions } from "@/components/ui/DialogActions";
import { Modal } from "@/components/ui/Modal";
import { Textarea } from "@/components/ui/Textarea";
import type { MoveQuestions } from "@/hooks/use-move-question";
import type { BulkMoveResult } from "@/hooks/use-project-board";
import { MAX_OVERRIDE_REASON } from "@/lib/column-rules";
import { rendersBlank } from "@/lib/identifiers";
import { missingItems, workerIn } from "@/lib/move-refusal";
import type { RuleConflict } from "@/types";

interface RefusedByRulesProps {
  conflict: RuleConflict;
  /** Which task, when there is one already */
  taskKey?: string;
  done?: "Moved" | "Created";
  anyway?: string;
  sendingLabel?: string;
  /** Without it the list is all there is: only a role with the permission may go past a column's rules */
  mayOverride: boolean;
  sending: boolean;
  error?: string;
  onOverride: (reason: string) => void;
  onClose: () => void;
  returnFocusTo?: RefObject<HTMLElement | null>;
}

export function RefusedByRules({
  conflict,
  taskKey,
  done = "Moved",
  anyway = "Move Anyway",
  sendingLabel = "Moving…",
  mayOverride,
  sending,
  error,
  onOverride,
  onClose,
  returnFocusTo,
}: RefusedByRulesProps) {
  const [reason, setReason] = useState("");
  const listId = useId();
  const reasonField = useRef<HTMLTextAreaElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const { items, cause } = missingItems(conflict);
  const title = `${taskKey ? `${taskKey} ` : ""}Not ${done}: ${items.length} ${items.length === 1 ? "Thing" : "Things"} Missing`;

  // The field was disabled while the write ran, and goes with the permission: both take the focus from it
  useEffect(() => {
    if (error && !sending) (reasonField.current ?? closeButton.current)?.focus();
  }, [error, sending, mayOverride]);

  return (
    <Modal open onClose={onClose} closeDisabled={sending} title={title} describedBy={listId} returnFocusTo={returnFocusTo}>
      <div id={listId} className="mb-6 space-y-2 text-body">
        <ul className="list-disc space-y-1 pl-5">
          {items.map((item) => (
            <li key={item} className="break-words">
              {item}
            </li>
          ))}
        </ul>
        {cause && <p className="text-text-muted">{cause}</p>}
      </div>
      {mayOverride && (
        <Textarea
          ref={reasonField}
          label="Reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={MAX_OVERRIDE_REASON}
          required
          disabled={sending}
          wrapperClassName="mb-6 w-full"
        />
      )}
      {error && (
        <p role="alert" className="-mt-3 mb-6 text-body text-danger">
          {error}
        </p>
      )}
      <DialogActions>
        <Button ref={closeButton} type="button" variant="secondary" size="sm" onClick={onClose} disabled={sending}>
          {mayOverride ? "Cancel" : "Close"}
        </Button>
        {mayOverride && (
          <Button type="button" size="sm" onClick={() => onOverride(reason.trim())} disabled={sending || rendersBlank(reason)}>
            {sending ? sendingLabel : anyway}
          </Button>
        )}
      </DialogActions>
    </Modal>
  );
}

/** Whatever a refused move has to ask, one question at a time */
export function MoveQuestionDialog({ questions, mayOverride, onCancel }: { questions: MoveQuestions; mayOverride: boolean; onCancel?: () => void }) {
  const { question, sending, error, answer, close } = questions;
  const cancel = () => {
    close();
    onCancel?.();
  };

  if (question?.rules) {
    return (
      <RefusedByRules
        key={question.id}
        taskKey={question.taskKey}
        conflict={question.rules}
        mayOverride={mayOverride}
        sending={sending}
        error={error}
        onOverride={(overrideReason) => answer({ overrideReason })}
        onClose={cancel}
      />
    );
  }
  return (
    <ConfirmDialog
      key={question?.id}
      open={!!question}
      onClose={cancel}
      onConfirm={() => answer({ force: true })}
      loading={sending}
      loadingLabel="Moving…"
      title="This Task Is Being Executed"
      message={question?.run ? `${question.taskKey} is running on ${workerIn(question.run)}. Its work will be lost.` : ""}
      confirmLabel="Move Anyway"
    />
  );
}

export function BulkMoveRefused({ result, onClose }: { result: BulkMoveResult; onClose: () => void }) {
  const listId = useId();
  return (
    <Modal open onClose={onClose} title={`Moved ${result.moved} of ${result.of} Tasks`} describedBy={listId}>
      <ul id={listId} className="mb-6 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-body">
        {result.refused.map(({ taskKey, why }) => (
          <li key={taskKey} className="col-span-2 grid grid-cols-subgrid items-baseline">
            <span className="font-mono text-key text-text-muted">{taskKey}</span>
            <span className="break-words">{why}</span>
          </li>
        ))}
      </ul>
      <DialogActions>
        <Button type="button" variant="secondary" size="sm" onClick={onClose}>
          Close
        </Button>
      </DialogActions>
    </Modal>
  );
}
