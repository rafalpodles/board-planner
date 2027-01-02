"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";

interface StopControlProps {
  label: string;
  title: string;
  message: string;
  /** What the button in the dialog says while the request is under way. */
  busyLabel?: string;
  /** Why it cannot be used here. The button stays, disabled, with this beside it. */
  unavailable?: string;
  onStop: () => Promise<void>;
  /** What was refused may already be over, so whatever draws this reads again. */
  onRefusalSeen?: () => void;
}

export function StopControl({ label, title, message, busyLabel = "Stopping…", unavailable, onStop, onRefusalSeen }: StopControlProps) {
  const reasonId = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function confirm() {
    setBusy(true);
    setError("");
    try {
      await onStop();
      setOpen(false);
    } catch (err) {
      const answered = err instanceof Error && typeof (err as Error & { status?: unknown }).status === "number";
      setError((answered && err.message) || "That did not go through. Try again.");
    } finally {
      setBusy(false);
    }
  }

  function close() {
    setOpen(false);
    if (error) onRefusalSeen?.();
    setError("");
  }

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <Button
        variant="secondary"
        size="sm"
        disabled={!!unavailable}
        aria-describedby={unavailable ? reasonId : undefined}
        onClick={() => setOpen(true)}
      >
        {label}
      </Button>
      {unavailable && (
        <p id={reasonId} className="min-w-0 flex-1 basis-60 text-meta text-text-muted">
          {unavailable}
        </p>
      )}
      <ConfirmDialog
        open={open}
        onClose={close}
        onConfirm={confirm}
        title={title}
        message={message}
        confirmLabel={label}
        loadingLabel={busyLabel}
        loading={busy}
        error={error}
      />
    </div>
  );
}
