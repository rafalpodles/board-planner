"use client";

import type { CSSProperties } from "react";
import { Button } from "@/components/ui/Button";
import { ApiProjectCategory, ApiUserSummary, PRIORITY_LABELS } from "@/types";
import { categoryAccent } from "@/lib/category-colors";
import { Avatar, PriorityBars } from "./atoms";
import type { TaskDraft } from "./useTaskEditor";

interface MobileSummaryProps {
  draft: TaskDraft;
  assignee: ApiUserSummary | undefined;
  categories: ApiProjectCategory[];
  onOpenDetails: () => void;
}

const CHIP =
  "inline-flex items-center gap-1.5 rounded-full border border-border px-2.5 py-1.5 text-xs";

/** The handful of fields worth seeing without opening the sheet */
export function MobileSummary({
  draft,
  assignee,
  categories,
  onOpenDetails,
}: MobileSummaryProps) {
  return (
    <div className="flex flex-wrap gap-2 lg:hidden">
      <span className={CHIP}>
        <PriorityBars priority={draft.priority} />
        {PRIORITY_LABELS[draft.priority]}
      </span>
      <span
        className={`${CHIP} chip chip-custom border-transparent`}
        style={
          {
            "--chip":
              categoryAccent(categories, draft.category),
          } as CSSProperties
        }
      >
        {draft.category}
      </span>
      <span className={CHIP} data-testid="mobile-assignee-chip">
        <Avatar name={assignee?.fullName} username={assignee?.username} size={18} />
        {assignee ? assignee.fullName : "Unassigned"}
      </span>
      <Button type="button" variant="link" size="sm" onClick={onOpenDetails} className="self-center">
        All Details
      </Button>
    </div>
  );
}
