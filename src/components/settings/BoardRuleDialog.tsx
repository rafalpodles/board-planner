"use client";

import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { useApi } from "@/hooks/use-api";
import { Button } from "@/components/ui/Button";
import { DialogActions } from "@/components/ui/DialogActions";
import { Modal } from "@/components/ui/Modal";
import { Textarea } from "@/components/ui/Textarea";
import { useToast } from "@/components/ui/Toast";
import { parseBoardRule } from "@/lib/board-rule-text";
import { rulesNotFollowed } from "@/lib/outdated-workers-text";
import type { ApiBoardRule, ApiBoardRules } from "@/types";

interface BoardRuleDialogProps {
  projectId: string;
  title: string;
  /** The rule being changed; absent for a new one */
  rule?: Pick<ApiBoardRule, "_id" | "text">;
  /** What a new rule starts as */
  draft?: string;
  onSaved?: (answer: ApiBoardRules) => void;
  /** The server refused, so the list on screen may be out of date */
  onRefused?: () => void;
  onClose: () => void;
  /** Where focus lands when what opened the dialog is gone */
  returnFocusTo?: RefObject<HTMLElement | null>;
}

export function BoardRuleDialog({ projectId, title, rule, draft = "", onSaved, onRefused, onClose, returnFocusTo }: BoardRuleDialogProps) {
  const api = useApi();
  const { toast } = useToast();
  const [text, setText] = useState(rule?.text ?? draft);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const aboutId = useId();
  const errorId = useId();
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const parsed = parseBoardRule(text);
  const nothingToSave = !text.trim() || (parsed.ok && parsed.text === rule?.text);

  // Not autoFocus: that runs before the dialog notes where the focus came from, so it could not give it back
  useEffect(() => fieldRef.current?.focus(), []);

  async function save() {
    if (saving || nothingToSave) return;
    if (!parsed.ok) return setError(parsed.error);
    setSaving(true);
    setError("");
    const address = `/api/projects/${projectId}/board-rules`;
    try {
      const answer: ApiBoardRules = rule
        ? await api.put(`${address}/${rule._id}`, { text: parsed.text, was: rule.text })
        : await api.post(address, { text: parsed.text });
      const done = rule ? "Rule changed" : "Rule added";
      const notFollowed = !onSaved && rulesNotFollowed(answer.outdatedWorkers);
      toast(notFollowed ? `${done}. ${notFollowed}` : done, notFollowed ? "info" : "success");
      onSaved?.(answer);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error && reason.message ? reason.message : "The rule was not saved. Try again.");
      setSaving(false);
      onRefused?.();
    }
  }

  return (
    <Modal open onClose={onClose} title={title} closeDisabled={saving} describedBy={aboutId} returnFocusTo={returnFocusTo}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <p id={aboutId} className="mb-3 text-body text-text-muted">
          Every agent on this board follows it.
        </p>
        <Textarea
          ref={fieldRef}
          aria-label="Rule"
          aria-invalid={!!error}
          aria-describedby={error ? errorId : undefined}
          value={text}
          rows={4}
          onChange={(event) => {
            setText(event.target.value);
            setError("");
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            save();
          }}
        />
        {error && (
          <p id={errorId} role="alert" className="mt-2 text-body text-danger wrap-anywhere">
            {error}
          </p>
        )}
        <DialogActions className="mt-4">
          <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={saving || nothingToSave}>
            {saving ? "Saving…" : rule ? "Save" : "Add Rule"}
          </Button>
        </DialogActions>
      </form>
    </Modal>
  );
}
