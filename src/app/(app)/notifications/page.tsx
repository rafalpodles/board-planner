"use client";

import { useEffect, useState, useCallback } from "react";
import Link from "next/link";
import { useApi } from "@/hooks/use-api";
import { ApiNotification, NotificationType } from "@/types";
import { Button } from "@/components/ui/Button";
import { timeAgo } from "@/lib/time";
import { projectPath, taskPath } from "@/lib/urls";
import { PageHeader } from "@/components/shell/PageHeader";
import { withAiMark } from "@/lib/pm/username";

const TYPE_LABELS: Record<NotificationType, string> = {
  task_assigned: "Assigned",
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
    return (
      <div className="flex justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-2 border-primary border-t-transparent" />
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto w-full">
      <PageHeader
        title="Notifications"
        subtitle={
          notifications.filter((n) => !n.read).length > 0
            ? `${notifications.filter((n) => !n.read).length} unread`
            : "All caught up"
        }
        actions={
          notifications.some((n) => !n.read) ? (
            <Button size="sm" variant="secondary" onClick={markAllRead}>
              Mark all as read
            </Button>
          ) : undefined
        }
      />

      {notifications.length === 0 ? (
        <p className="text-text-muted text-center py-12">No notifications yet.</p>
      ) : (
        <div className="space-y-1">
          {notifications.map((n) => (
            <Link
              key={n._id}
              href={getNotificationHref(n)}
              onClick={() => markAsRead(n)}
              className={`w-full text-left px-4 py-3 rounded-lg hover:bg-bg-hover transition-colors flex items-start gap-3 block ${
                !n.read ? "bg-primary/5" : ""
              }`}
            >
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 mb-0.5">
                  <span className={`text-sm ${!n.read ? "font-medium text-text" : "text-text-muted"}`}>
                    {n.title}
                  </span>
                  {!n.read && <span className="w-2 h-2 rounded-full bg-primary shrink-0" />}
                </div>
                {n.body && (
                  <p className="text-xs text-text-muted truncate">{n.body}</p>
                )}
                <p className="text-xs text-text-muted mt-1">
                  <span className="inline-block bg-bg-input px-1.5 py-0.5 rounded text-caption mr-1.5">
                    {TYPE_LABELS[n.type] || n.type}
                  </span>
                  {n.actor && typeof n.actor === "object" ? withAiMark(n.actor.fullName, n.actor.username) : ""}
                  {" \u00b7 "}
                  {timeAgo(n.createdAt)}
                  {n.project && typeof n.project === "object" && (
                    <span className="ml-1.5">{n.project.key}</span>
                  )}
                </p>
              </div>
            </Link>
          ))}

          {hasMore && (
            <div className="text-center pt-4">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  const last = notifications[notifications.length - 1];
                  if (last) loadNotifications(last.createdAt);
                }}
              >
                Load more
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
