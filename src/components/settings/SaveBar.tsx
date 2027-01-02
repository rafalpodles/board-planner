"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toast";
import { saveAllGroups } from "@/lib/save-groups";
import { DirtyGroup } from "./settings-context";

// The slide's duration-200, twice over: the fallback for a close that runs no transition at all
const SLID_AWAY_AFTER_MS = 400;

interface SaveBarProps {
  pending: DirtyGroup[];
  total: number;
  onGoToSection: (section: string) => void;
}

export function SaveBar({ pending, total, onGoToSection }: SaveBarProps) {
  const [saving, setSaving] = useState(false);
  const { toast } = useToast();
  const open = total > 0;
  const first = pending[0];

  // Hold the last real summary so the bar doesn't read "0 unsaved changes" while it slides away
  const shown = useRef({ total: 0, label: "", section: "", more: 0 });
  if (open) {
    shown.current = {
      total,
      label: first?.label ?? "",
      section: first?.section ?? "",
      more: pending.length - 1,
    };
  }
  const view = shown.current;

  // The held summary is for the slide only: clipped to nothing, it still reads as pending work (BP-738)
  const [slidAway, setSlidAway] = useState(!open);
  if (open && slidAway) setSlidAway(false);

  useEffect(() => {
    if (open || slidAway) return;
    const timer = setTimeout(() => setSlidAway(true), SLID_AWAY_AFTER_MS);
    return () => clearTimeout(timer);
  }, [open, slidAway]);

  async function saveAll() {
    setSaving(true);
    try {
      const failed = await saveAllGroups(pending);
      if (failed.length > 0) {
        toast(`Could not save ${failed.join(", ")}`, "error");
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    // Sticky inside the content column, not fixed across the viewport: the bar belongs to
    // the settings it saves, and a fixed one runs under the sidebar. max-height rather
    // than a transform so a closed bar reserves no space in the flow.
    <div
      // Only while it is open, unlike the phone comment bar: this one is always mounted and
      // collapses to `max-h-0`, so declaring the strip unconditionally would push the PM launcher
      // up on every settings page for ever (BP-593)
      data-pinned-bottom-bar={open ? "" : undefined}
      className={`sticky bottom-0 z-40 overflow-hidden transition-[max-height] duration-200
        ${open ? "max-h-56" : "max-h-0 pointer-events-none"}`}
      aria-hidden={!open}
      inert={!open}
      onTransitionEnd={(e) => {
        if (!open && e.target === e.currentTarget) setSlidAway(true);
      }}
    >
      {/* Padded so the card floats clear of the bottom edge — flush against it, the frame
          reads as cut off and whatever scrolls past shows below it */}
      {!slidAway && (
        <div className="px-0.5 pb-3 pt-2">
          <div className="flex w-full flex-wrap items-center gap-3 rounded-xl border border-warning/45 bg-bg-card px-4 py-3 sm:px-6">
            <span className="h-2 w-2 shrink-0 rounded-full bg-warning" />
            <div className="text-sm">
              {view.total === 1
                ? "1 unsaved change"
                : `${view.total} unsaved changes`}
              {view.label && (
                <div className="max-sm:py-3.5">
                  <Button
                    type="button"
                    variant="linkMuted"
                    size="sm"
                    className="text-left"
                    onClick={() => onGoToSection(view.section)}
                  >
                    {view.label}
                    {view.more > 0 ? ` and ${view.more} more` : ""}
                  </Button>
                </div>
              )}
            </div>
            {/* -ml-3 takes back the gap, or beside a long label it wraps onto a row of its own */}
            <span className="-ml-3 flex-1" />
            {/* Together, so a bar too narrow for one row moves both to the left of the next one,
                clear of the raised PM launcher; split, Discard stayed at the right under it (BP-783) */}
            <div className="flex flex-wrap gap-3">
              <Button
                size="sm"
                variant="secondary"
                className="whitespace-nowrap"
                disabled={saving || !open}
                onClick={() => pending.forEach((g) => g.discard())}
              >
                Discard
              </Button>
              <Button size="sm" className="whitespace-nowrap" disabled={saving || !open} onClick={saveAll}>
                {saving ? "Saving…" : "Save Changes"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
