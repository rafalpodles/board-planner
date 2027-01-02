"use client";

import { useEffect, useState, useCallback } from "react";
import { useApi } from "@/hooks/use-api";
import { ApiNotification, NotificationType } from "@/types";
import { Button } from "@/components/ui/Button";
import { timeAgo } from "@/lib/time";
import { projectPath, taskPath } from "@/lib/urls";
import { PageHeader } from "@/components/shell/PageHeader";
import { PageContent } from "@/components/shell/PageContent";
import { Badge } from "@/components/ui/Badge";
import { ListRow, ListRows } from "@/components/ui/ListRow";
import { withAiMark } from "@/lib/pm/username";
import { Loading } from "@/components/ui/Spinner";

const TYPE_LABELS: Record<NotificationType, string> = {
  task_assigned: "Assigned",
  agent_asks: "An agent asks",
  status_changed: "Status changed",
  comment_added: "Comment",
  mentioned: "Mentioned",
  task_created: "New task",
  task_linked: "Dependency",
  board_access: "Board access",
  token_expiring: "Token expiring",
};

export default function NotificationsPage() {
  const api = useApi();
  const [notifications, setNotifications] = useState<ApiNotification[]>([]);
  const [loading, setLoading] = useState(true);
  const [hasMore, setHasMore] = useState(true);

  const loadNotifications = useCallback(
    async (before?: string) => {
      try {
        const url = before
          ? `/api/notifications?limit=30&before=${encodeURIComponent(before)}`
          : "/api/notifications?limit=30";
        const data: ApiNotification[] = await api.get(url);
        if (before) {
          setNotifications((prev) => [...prev, ...data]);
        } else {
          setNotifications(data);
        }
        setHasMore(data.length === 30);
      } catch {
        // silent
      } finally {
        setLoading(false);
      }
    },
    [api]
  );

  useEffect(() => {
    loadNotifications();
  }, [loadNotifications]);

  async function markAllRead() {
    try {
      await api.patch("/api/notifications/read", {});
      setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
    } catch {
      // silent
    }
  }

  function getNotificationHref(n: ApiNotification) {
    const projectRef =
      n.project && typeof n.project === "object" ? n.project.key : n.project;
    const taskRef =
      n.task && typeof n.task === "object" ? n.task.taskNumber : n.task;
    if (n.type === "board_access") return projectRef ? projectPath(projectRef) : "/notifications";
    if (n.type === "token_expiring") return projectRef ? `${projectPath(projectRef)}/settings?section=integrations` : "/notifications";
    if (!projectRef || !taskRef) return "/notifications";
    return taskPath(projectRef, taskRef);
  }

  function markAsRead(n: ApiNotification) {
    if (!n.read) {
      api.patch("/api/notifications/read", { id: n._id }).catch(() => {});
      setNotifications((prev) =>
        prev.map((item) => (item._id === n._id ? { ...item, read: true } : item))
      );
    }
  }

  if (loading) {
    return <Loading label="Loading notifications" />;
  }

  const unread = notifications.filter((n) => !n.read).length;

  return (
    <>
      <PageHeader
        title="Notifications"
        subtitle={unread > 0 ? `${unread} unread` : "All caught up"}
        actions={
          unread > 0 ? (
            <Button size="sm" variant="secondary" onClick={markAllRead}>
              Mark All as Read
            </Button>
          ) : undefined
        }
      />

      <PageContent width="narrow">
        {notifications.length === 0 ? (
          <p className="py-12 text-center text-text-muted">No notifications yet.</p>
        ) : (
          <>
            <ListRows>
              {notifications.map((n) => (
                <ListRow
                  key={n._id}
                  href={getNotificationHref(n)}
                  onClick={() => markAsRead(n)}
                  unread={!n.read}
                  itemKey={n.project && typeof n.project === "object" ? n.project.key : undefined}
                  status={<Badge>{TYPE_LABELS[n.type] || n.type}</Badge>}
                  title={n.title}
                  detail={n.body || undefined}
                  meta={
                    <span className="flex items-center gap-1 whitespace-nowrap">
                      {n.actor && typeof n.actor === "object" && (
                        <span className="max-w-40 truncate">
                          {withAiMark(n.actor.fullName, n.actor.username)} ·
                        </span>
                      )}
                      <span className="shrink-0">{timeAgo(n.createdAt)}</span>
                    </span>
                  }
                />
              ))}
            </ListRows>

            {hasMore && (
              <div className="pt-4 text-center">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    const last = notifications[notifications.length - 1];
                    if (last) loadNotifications(last.createdAt);
                  }}
                >
                  Load More
                </Button>
              </div>
            )}
          </>
        )}
      </PageContent>
    </>
  );
}
