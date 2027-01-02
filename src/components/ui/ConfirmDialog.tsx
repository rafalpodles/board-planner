"use client";

import { useEffect, useId, useRef } from "react";
import { HELD_LOOK } from "@/hooks/use-seen";
import { Modal } from "./Modal";
import { Button } from "./Button";
import { DialogActions } from "./DialogActions";

interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  message: string;
  confirmLabel?: string;
  /**
   * What the confirm button says while the write it started is running. Defaults to "Deleting…"
   * because deleting is what this dialog was written for, but it is not the only thing it confirms
   * — a forced *move* asking "Deleting…" describes the wrong act (BP-588 review).
   */
  loadingLabel?: string;
  loading?: boolean;
  /** Just opened under the hand: confirming waits for a moment */
  held?: boolean;
  error?: string;
  /** Where focus lands when what opened the dialog was deleted with its row */
  returnFocusTo?: React.RefObject<HTMLElement | null>;
}

export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  message,
  confirmLabel = "Delete",
  loadingLabel = "Deleting…",
  loading = false,
  held = false,
  error,
  returnFocusTo,
}: ConfirmDialogProps) {
  const messageId = useId();
  const confirmRef = useRef<HTMLButtonElement>(null);

  // A browser takes the focus off a button the moment it is disabled, so a refusal gives it back
  useEffect(() => {
    if (error && !loading && document.activeElement === document.body) confirmRef.current?.focus();
  }, [error, loading]);

  return (
    <Modal open={open} onClose={onClose} closeDisabled={loading} title={title} describedBy={messageId} returnFocusTo={returnFocusTo}>
      {/* What the dialog asks is often the whole point (a count, a consequence): it is the
          description, so it is read with the title rather than left for a reader to find */}
      <p id={messageId} className="text-sm text-text-muted mb-6">{message}</p>
      {error && (
        <p role="alert" className="text-sm text-danger -mt-3 mb-6">
          {error}
        </p>
      )}
      <DialogActions>
        <Button variant="secondary" size="sm" onClick={onClose} disabled={loading}>
          Cancel
        </Button>
        <Button
          ref={confirmRef}
          variant="danger"
          size="sm"
          className={HELD_LOOK}
          onClick={held ? undefined : onConfirm}
          aria-disabled={held || undefined}
          disabled={loading}
        >
          {loading ? loadingLabel : confirmLabel}
        </Button>
      </DialogActions>
    </Modal>
  );
}
