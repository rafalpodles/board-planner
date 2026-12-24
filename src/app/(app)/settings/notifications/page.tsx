"use client";

import { useState, useEffect, useId } from "react";
import { useApi } from "@/hooks/use-api";
import { useAuth } from "@/hooks/use-auth";
import { useToast } from "@/components/ui/Toast";
import {
  mailUnavailable,
  MailAvailability,
  NotificationMatrixEditor,
} from "@/components/settings/NotificationMatrix";
import { NotificationMatrix, PERSONAL_CHAT_KINDS, PersonalChatKind } from "@/types";
import { Loading } from "@/components/ui/Spinner";
import { Switch } from "@/components/ui/Switch";
import { Input } from "@/components/ui/Input";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingRow } from "@/components/settings/SettingRow";
import { useDirtyGroup } from "@/components/settings/settings-context";
import { useDraft } from "@/hooks/use-draft";


function messageOf(err: unknown, fallback: string): string {
  const message = err instanceof Error ? err.message.trim() : "";
  return message || fallback;
}

interface Loaded {
  defaults: NotificationMatrix;
  chat: { kind: PersonalChatKind | ""; configured: boolean };
  email?: MailAvailability;
}

export default function NotificationsPage() {
  const api = useApi();
  const { user, refreshUser } = useAuth();
  const { toast } = useToast();

  const delivery = useDraft<{ matrix: NotificationMatrix | null; chatKind: PersonalChatKind | ""; webhookUrl: string }>({
    matrix: null,
    chatKind: "",
    webhookUrl: "",
  });
  const digest = useDraft({ emailDigest: false });
  const [chatConfigured, setChatConfigured] = useState(false);
  const [mail, setMail] = useState<MailAvailability | undefined>();
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  const { matrix, chatKind, webhookUrl } = delivery.value;
  const unavailable = mailUnavailable(mail);
  const mailHintId = useId();

  // Delivery needs both a service and an address; either alone sends nothing and says nothing
  const chatReady = !!chatKind && (chatConfigured || !!webhookUrl.trim());

  useEffect(() => {
    if (!user) return;
    // React runs a mount effect twice under Strict Mode, so a second read is already in flight
    // when the first one paints the screen, and without the flag the slower answer lands on top
    // of whatever has been ticked or typed since, and the save then carries the server's values
    // as the reader's (BP-465).
    let ignore = false;
    Promise.all([
      api.get("/api/users/me/notifications"),
      api.get("/api/auth/me"),
    ])
      .then(([prefs, me]: [Loaded, { emailDigest?: boolean }]) => {
        if (ignore) return;
        delivery.commit({ matrix: prefs.defaults, chatKind: prefs.chat.kind, webhookUrl: "" });
        setChatConfigured(prefs.chat.configured);
        setMail(prefs.email);
        digest.commit({ emailDigest: me.emailDigest ?? false });
      })
      .catch(() => {
        if (!ignore) setLoadFailed(true);
      })
      .finally(() => {
        if (!ignore) setLoaded(true);
      });
    return () => {
      ignore = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useDirtyGroup(
    { id: "notifications-delivery", section: "notifications", label: "Notifications · Delivery", count: delivery.count },
    {
      save: async () => {
        const next = delivery.value;
        if (!next.matrix) return;
        try {
          await api.put("/api/users/me/notifications", {
            defaults: next.matrix,
            chat: {
              kind: next.chatKind,
              // A blank field on a screen that already has a webhook means "leave it alone", not
              // "delete it" — the stored value never comes back here to be resent
              webhookUrl: next.webhookUrl.trim() || (chatConfigured ? "__kept__" : ""),
            },
          });
          delivery.commit({ ...next, webhookUrl: "" });
          setChatConfigured(chatConfigured || !!next.webhookUrl.trim());
          toast("Notification settings saved", "success");
        } catch (err) {
          // The server's refusals name what to do — "connect Slack or Discord first", "that service
          // needs its own webhook address". Swallowing them left every one reading as a shrug.
          toast(messageOf(err, "Failed to save notification settings"), "error");
        }
      },
      discard: delivery.discard,
    }
  );

  useDirtyGroup(
    { id: "notifications-digest", section: "notifications", label: "Notifications · Digest", count: digest.count },
    {
      save: async () => {
        const next = digest.value;
        try {
          await api.put("/api/users/me", next);
          digest.commit(next);
          await refreshUser();
        } catch (err) {
          toast(messageOf(err, "Failed to save preference"), "error");
        }
      },
      discard: digest.discard,
    }
  );

  if (loadFailed || (loaded && !matrix)) {
    return (
      <p className="rounded-container border border-danger/40 bg-danger/10 p-3 text-sm">
        Your notification settings could not be loaded, so they cannot be saved from here right
        now. Reload the page to try again.
      </p>
    );
  }

  if (!loaded || !matrix) {
    return <Loading label="Loading notification settings" />;
  }

  return (
    <>
      <SettingsCard title="When to tell you">
        <NotificationMatrixEditor
          value={matrix}
          onChange={(next) => delivery.set("matrix", next)}
          chatDisabled={!chatReady}
          chatDisabledHint="Connect Slack or Discord below before sending anything there."
          emailUnavailable={unavailable}
          emailHintId={mailHintId}
        />
      </SettingsCard>

      <SettingsCard title="E-mail digest">
        <SettingRow
          label="Daily digest"
          hint="One message each morning listing what you have not read yet, instead of a mail per event. Password and account-security notices are never held back."
        >
          <Switch
            label="Collect the e-mail column into one daily digest"
            checked={digest.value.emailDigest}
            dirty={digest.isDirty("emailDigest")}
            disabled={!!unavailable}
            describedBy={unavailable ? mailHintId : undefined}
            onChange={(next) => digest.set("emailDigest", next)}
          />
        </SettingRow>
      </SettingsCard>

      <SettingsCard
        title="Your chat connection"
        description="A webhook of your own, for the messages addressed to you. A project can also post to a shared team channel; that is set up in the project's Integrations page and is not affected by anything here."
      >
        <div>
          <SettingRow label="Service" hint="Where your messages go. Choose it again to disconnect.">
            <div className="flex gap-2">
              {PERSONAL_CHAT_KINDS.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  aria-pressed={chatKind === kind}
                  onClick={() => {
                    const next = chatKind === kind ? "" : kind;
                    delivery.set("chatKind", next);
                    // The ticks stay: with nothing connected they simply do not deliver, and they
                    // start working again if a webhook comes back. Clearing the address field matters
                    // though — it is about to be hidden, and sending one for no service is refused.
                    if (!next) delivery.set("webhookUrl", "");
                  }}
                  className={`focus-ring min-h-11 rounded-control border px-3 text-sm capitalize transition-colors sm:min-h-9 ${
                    chatKind === kind
                      ? "border-primary bg-primary/10"
                      : "border-border hover:border-primary"
                  }`}
                >
                  {kind}
                </button>
              ))}
            </div>
          </SettingRow>

          {chatKind && (
            <SettingRow
              label="Webhook address"
              hint={chatConfigured ? "Stored, and never shown again. Type a new one to replace it." : undefined}
              htmlFor="personalWebhook"
            >
              <Input
                id="personalWebhook"
                aria-describedby={chatConfigured ? "personalWebhook-hint" : undefined}
                type="url"
                value={webhookUrl}
                dirty={delivery.isDirty("webhookUrl")}
                onChange={(e) => delivery.set("webhookUrl", e.target.value)}
                placeholder={
                  chatConfigured
                    ? "A webhook is stored. Type a new one to replace it"
                    : chatKind === "slack"
                      ? "https://hooks.slack.com/services/..."
                      : "https://discord.com/api/webhooks/..."
                }
              />
            </SettingRow>
          )}
        </div>
      </SettingsCard>
    </>
  );
}
