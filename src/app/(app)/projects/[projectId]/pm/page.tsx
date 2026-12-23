"use client";

import { useParams } from "next/navigation";
import { PmChat } from "@/components/pm/PmChat";

export default function PmChatPage() {
  const { projectId } = useParams<{ projectId: string }>();

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PmChat projectId={projectId} showTitle />
    </div>
  );
}
