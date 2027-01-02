import { WebhookEvent, NotificationChannelType, STATUS_LABELS } from "@/types";
import { isAllowedWebhookUrl, WEBHOOK_DESTINATION } from "./url-validation";
import { safeFetch } from "./safe-fetch";
import { OUTBOUND_CONCURRENCY, runBounded } from "./bounded";
import { decryptSecret } from "./encryption";
import { DISCORD_NO_MENTIONS, escapeDiscord, escapeSlack, excerpt } from "./chat-markup";
import { originFor } from "./organisation-host";
import type { ScopedDb } from "@/lib/db-scope";
import { withAiMark } from "@/lib/pm/username";

function authorOf(data: Record<string, unknown> | undefined): string {
  const author = String(data?.author || "unknown");
  return withAiMark(author, author);
}

interface NotificationPayload {
  project: { key: string; name: string };
  task?: { taskKey: string; title: string; status: string };
  data?: Record<string, unknown>;
}

// Encoded, because a key is not constrained to a format: a `|` in it would end Slack's link target
function taskUrlFor(appUrl: string | null, projectKey: string, taskKey?: string): string {
  if (!appUrl || !taskKey) return "";
  return `${appUrl}/projects/${encodeURIComponent(projectKey)}/tasks/${encodeURIComponent(taskKey)}`;
}

function labelOf(status: unknown): string {
  if (!status) return "";
  return STATUS_LABELS[status as keyof typeof STATUS_LABELS] || String(status);
}

function formatSlackPayload(
  event: WebhookEvent,
  payload: NotificationPayload,
  appUrl: string | null
): Record<string, unknown> {
  const { project, task, data } = payload;
  const e = escapeSlack;
  const taskUrl = e(taskUrlFor(appUrl, project.key, task?.taskKey));
  const statusLabel = e(labelOf(task?.status));
  const oldStatus = e(labelOf(data?.oldStatus));
  const stoppedBy = data?.runStoppedBy ? e(String(data.runStoppedBy)) : "";
  const name = e(project.name);
  const key = e(project.key);
  const taskKey = e(task?.taskKey ?? "");
  const title = e(task?.title ?? "");
  const taskRef = taskUrl ? `<${taskUrl}|${taskKey}>` : taskKey;

  switch (event) {
    case "task_created":
      return {
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `*New task created in ${name}*\n${taskRef} ${title}`,
            },
          },
          {
            type: "context",
            elements: [
              { type: "mrkdwn", text: `*Status:* ${statusLabel} | *Project:* ${key}` },
            ],
          },
        ],
      };

    case "status_changed":
      return {
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `*${stoppedBy ? `Run stopped by ${stoppedBy}` : "Task status changed"} in ${name}*\n${taskRef} ${title}`,
            },
          },
          {
            type: "context",
            elements: [
              {
                type: "mrkdwn",
                text: `*${oldStatus}* → *${statusLabel}*`,
              },
            ],
          },
        ],
      };

    case "comment_added":
      return {
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `*New comment in ${name}*\n${taskRef} ${title}`,
            },
          },
          ...(data?.commentBody
            ? [
                {
                  type: "section",
                  text: {
                    type: "mrkdwn",
                    text: e(excerpt(String(data.commentBody), 200)),
                  },
                },
              ]
            : []),
          {
            type: "context",
            elements: [
              {
                type: "mrkdwn",
                text: `*By:* ${e(authorOf(data))} | *Project:* ${key}`,
              },
            ],
          },
        ],
      };

    case "task_linked":
    case "task_unlinked":
      return {
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `*${event === "task_linked" ? "Tasks linked" : "Link removed"} in ${name}*\n${taskRef} ${title}`,
            },
          },
          {
            type: "context",
            elements: [{ type: "mrkdwn", text: e(String(data?.summary ?? "")) }],
          },
        ],
      };

    default:
      return { text: `[${key}] ${event}: ${taskKey} ${title}` };
  }
}

function formatDiscordPayload(
  event: WebhookEvent,
  payload: NotificationPayload,
  appUrl: string | null
): Record<string, unknown> {
  const { project, task, data } = payload;
  const d = escapeDiscord;
  const taskUrl = taskUrlFor(appUrl, project.key, task?.taskKey);
  const statusLabel = d(labelOf(task?.status));
  const oldStatus = d(labelOf(data?.oldStatus));
  const stoppedBy = data?.runStoppedBy ? d(String(data.runStoppedBy)) : "";
  const name = d(project.name);
  const taskKey = d(task?.taskKey ?? "");
  const title = d(task?.title ?? "");

  const colors: Record<WebhookEvent, number> = {
    task_created: 0x22c55e, // green
    status_changed: 0x3b82f6, // blue
    comment_added: 0xf59e0b, // amber
    task_linked: 0x8b5cf6, // violet
    task_unlinked: 0x8b5cf6,
  };

  switch (event) {
    case "task_created":
      return {
        embeds: [
          {
            title: `New task: ${taskKey}`,
            description: title,
            url: taskUrl || undefined,
            color: colors.task_created,
            fields: [
              { name: "Status", value: statusLabel, inline: true },
              { name: "Project", value: name, inline: true },
            ],
          },
        ],
        allowed_mentions: DISCORD_NO_MENTIONS,
      };

    case "status_changed":
      return {
        embeds: [
          {
            title: `${stoppedBy ? `Run stopped by ${stoppedBy}` : "Status changed"}: ${taskKey}`,
            description: title,
            url: taskUrl || undefined,
            color: colors.status_changed,
            fields: [
              {
                name: "Change",
                value: `${oldStatus} → ${statusLabel}`,
                inline: true,
              },
              { name: "Project", value: name, inline: true },
            ],
          },
        ],
        allowed_mentions: DISCORD_NO_MENTIONS,
      };

    case "comment_added": {
      const body = data?.commentBody ? d(excerpt(String(data.commentBody), 200)) : "";
      return {
        embeds: [
          {
            title: `New comment on ${taskKey}`,
            description: body,
            url: taskUrl || undefined,
            color: colors.comment_added,
            fields: [
              { name: "Author", value: d(authorOf(data)), inline: true },
              { name: "Project", value: name, inline: true },
            ],
          },
        ],
        allowed_mentions: DISCORD_NO_MENTIONS,
      };
    }

    case "task_linked":
    case "task_unlinked":
      return {
        embeds: [
          {
            title: `${event === "task_linked" ? "Tasks linked" : "Link removed"}: ${taskKey}`,
            description: d(String(data?.summary ?? title)),
            url: taskUrl || undefined,
            color: colors[event],
            fields: [
              { name: "Related", value: d(String(data?.relatedTaskKey ?? "")), inline: true },
              { name: "Project", value: name, inline: true },
            ],
          },
        ],
        allowed_mentions: DISCORD_NO_MENTIONS,
      };

    default:
      return { content: `[${d(project.key)}] ${event}: ${taskKey} ${title}`, allowed_mentions: DISCORD_NO_MENTIONS };
  }
}

function formatPayload(
  channelType: NotificationChannelType,
  event: WebhookEvent,
  payload: NotificationPayload,
  appUrl: string | null
): Record<string, unknown> {
  switch (channelType) {
    case "slack":
      return formatSlackPayload(event, payload, appUrl);
    case "discord":
      return formatDiscordPayload(event, payload, appUrl);
    default:
      return {};
  }
}

const DISCORD_MAX = 2000;

/**
 * A summary a person chose to post, to every enabled team channel whatever its events. Awaited, unlike an
 * event's notification, so the person is told how many channels took it.
 */
export async function postToTeamChannels(
  db: ScopedDb,
  projectId: string,
  text: { slack: string; discord: string }
): Promise<{ channels: number; delivered: number }> {
  const project = await db.Project.findById(projectId, "notificationChannels").lean();
  const active = (project?.notificationChannels ?? []).filter((ch) => ch.enabled);
  let delivered = 0;
  await runBounded(active, OUTBOUND_CONCURRENCY, async (channel) => {
    let webhookUrl: string;
    try {
      webhookUrl = decryptSecret(channel.webhookUrl, db.organisation);
    } catch {
      console.error(`Project chat webhook could not be decrypted: project ${projectId}, channel "${channel.name}"`);
      return;
    }
    if (!isAllowedWebhookUrl(webhookUrl, WEBHOOK_DESTINATION)) return;
    const body =
      channel.type === "discord"
        ? { content: text.discord.length > DISCORD_MAX ? `${text.discord.slice(0, DISCORD_MAX - 1)}…` : text.discord, allowed_mentions: DISCORD_NO_MENTIONS }
        : { text: escapeSlack(text.slack) };
    const res = await safeFetch(
      webhookUrl,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) },
      WEBHOOK_DESTINATION
    ).catch(() => null);
    if (res?.ok) delivered++;
  });
  return { channels: active.length, delivered };
}

export async function dispatchNotifications(
  db: ScopedDb,
  projectId: string,
  event: WebhookEvent,
  payload: NotificationPayload
): Promise<void> {
  try {
    const project = await db.Project.findById(projectId, "notificationChannels").lean();
    if (!project?.notificationChannels?.length) return;

    const active = project.notificationChannels.filter(
      (ch) => ch.enabled && ch.events.includes(event)
    );
    if (active.length === 0) return;

    const appUrl = await originFor(db);

    void runBounded(active, OUTBOUND_CONCURRENCY, async (channel) => {
      let webhookUrl: string;
      try {
        webhookUrl = decryptSecret(channel.webhookUrl, db.organisation);
      } catch {
        // A rotation that lost the old key leaves an unreadable value; posting the ciphertext at
        // some URL is the only worse answer than saying nothing. Named, because a channel that
        // silently stops delivering is otherwise indistinguishable from a board with nothing to say.
        console.error(
          `Project chat webhook could not be decrypted: project ${projectId}, channel "${channel.name}"`
        );
        return;
      }
      if (!isAllowedWebhookUrl(webhookUrl, WEBHOOK_DESTINATION)) return;
      const body = JSON.stringify(formatPayload(channel.type, event, payload, appUrl));

      await safeFetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(10_000),
      }, WEBHOOK_DESTINATION).catch(() => {
        // Notification delivery failures are silently ignored
      });
    });
  } catch {
    console.warn("Failed to dispatch notifications");
  }
}
