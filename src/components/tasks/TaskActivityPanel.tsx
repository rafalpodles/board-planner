"use client";

import { useState } from "react";
import { Comments } from "./Comments";
import { ActivityTimeline } from "./ActivityTimeline";
import { useMentionablePeople, type Person } from "@/hooks/use-editor-triggers";
import type { ReferenceScope } from "@/lib/task-references";
import type { ApiTaskQuestion } from "@/types";
import { Tabs, TabPanel } from "@/components/ui/Tabs";

interface TaskActivityPanelProps {
  projectId: string;
  scope?: ReferenceScope | null;
  taskId: string;
  /** Bumped when a comment is posted from the phone's bottom bar */
  commentRefreshKey?: number;
  /** Bumped when something outside this panel wrote a history row */
  historyRefreshKey?: number;
  // The board's people, when the caller already holds them, so they are not fetched again
  people?: Person[];
  canComment?: boolean;
  canMakeRules?: boolean;
  /** What agents asked on this task, shown above and so not printed again in a comment */
  questions?: ApiTaskQuestion[];
}

type Tab = "comments" | "history";

export function TaskActivityPanel({
  projectId,
  scope,
  taskId,
  commentRefreshKey = 0,
  historyRefreshKey = 0,
  people: knownPeople,
  canComment = true,
  canMakeRules,
  questions,
}: TaskActivityPanelProps) {
  const fetchedPeople = useMentionablePeople(knownPeople ? null : projectId);
  const people = knownPeople ?? fetchedPeople;
  const [tab, setTab] = useState<Tab>("comments");
  const [commentCount, setCommentCount] = useState<number | null>(null);
  const [historyCount, setHistoryCount] = useState<number | null>(null);
  const [historyRefresh, setHistoryRefresh] = useState(0);

  const tabs: { id: Tab; label: string; count: number | null }[] = [
    { id: "comments", label: "Comments", count: commentCount },
    { id: "history", label: "History", count: historyCount },
  ];

  return (
    <div>
      <Tabs
        label="Task discussion and history"
        idBase="task-panel"
        tabs={tabs}
        value={tab}
        onChange={setTab}
        className="mb-4"
      />

      {/* Both stay mounted: switching tabs must not refetch, lose a half-typed
          comment, or reset the expanded history */}
      <TabPanel idBase="task-panel" id="comments" selected={tab === "comments"}>
        <Comments
          projectId={projectId}
          taskId={taskId}
          scope={scope}
          people={people}
          canComment={canComment}
          canMakeRules={canMakeRules}
          questions={questions}
          refreshKey={commentRefreshKey}
          hideHeading
          onCountChange={setCommentCount}
          onMutated={() => setHistoryRefresh((k) => k + 1)}
        />
      </TabPanel>

      <TabPanel idBase="task-panel" id="history" selected={tab === "history"}>
        <ActivityTimeline
          projectId={projectId}
          taskId={taskId}
          hideHeading
          onCountChange={setHistoryCount}
          // Both only ever go up, so their sum changes whenever either does
          refreshKey={historyRefresh + historyRefreshKey}
          visible={tab === "history"}
          people={people}
        />
      </TabPanel>
    </div>
  );
}
