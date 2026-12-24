"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useApi } from "@/hooks/use-api";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/components/ui/Button";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { useToast } from "@/components/ui/Toast";
import { OwnMailServer, type OwnMailServerState } from "@/components/settings/OwnMailServer";
import { Loading } from "@/components/ui/Spinner";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingRow } from "@/components/settings/SettingRow";

type EmailSettings =
  | { managedByPlatform: false; configured: boolean; host: string; port: number; user: string; from: string }
  | { managedByPlatform: true; configured: boolean; from: string };

export default function EmailSettingsPage() {
  const api = useApi();
  const router = useRouter();
  const { user: currentUser, isAdmin, isLoading: authLoading } = useAuth();
  const { toast } = useToast();

  const [settings, setSettings] = useState<EmailSettings | null>(null);
  const [own, setOwn] = useState<OwnMailServerState | null>(null);
  const [failed, setFailed] = useState(false);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<{
    ok: boolean;
    heading: string;
    message: string;
  } | null>(null);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const read: EmailSettings = await api.get("/api/admin/email");
      // Only the cloud has a server of its own to read; self-hosted it is the environment's, shown above
      setOwn(read.managedByPlatform ? await api.get("/api/settings/smtp") : null);
      setSettings(read);
    } catch {
      toast("Failed to read the mail settings", "error");
      // Never the unconfigured state: telling an admin whose SMTP works to set three environment
      // variables and restart is a destructive-adjacent instruction given on no evidence
      setFailed(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (authLoading) return;
    if (!isAdmin) {
      router.replace("/projects");
      return;
    }
    load();
  }, [isAdmin, authLoading, router, load]);

  async function handleTest() {
    setSending(true);
    setResult(null);
    try {
      // A 502 from here is this endpoint reporting a mail server, so it says nothing about whether
      // this instance can reach its own database — the shell used to paint an outage banner over
      // a refusal panel that had just explained itself (BP-607). Its 503 still counts as ours.
      const res: { to: string } = await api.post("/api/admin/email", {}, { relayed: true });
      setResult({ ok: true, heading: `Accepted for delivery to ${res.to}`, message: "" });
    } catch (err) {
      // A refusal by the mail server and a refusal by us are different answers to the question the
      // admin asked, and saying the server refused when it was never contacted sends them to the
      // wrong place to look. Only 502 is the server's own answer.
      const status = (err as { status?: number })?.status;
      setResult({
        ok: false,
        heading: status === 502 ? "The mail server refused it" : "Nothing was sent",
        message: err instanceof Error ? err.message : "The message could not be sent",
      });
    } finally {
      setSending(false);
    }
  }

  if (authLoading || (settings === null && !failed)) {
    return <Loading label="Loading email settings" />;
  }
  if (!isAdmin) return null;

  const source = own?.active
    ? "Sent through your own mail server. This screen shows whether it works."
    : settings?.managedByPlatform
      ? "Sent by the service's own mail server. This screen shows whether it works."
      : "Configured in the environment, not here. This screen shows whether it works.";

  if (failed || settings === null) {
    return (
      <SettingsCard title="Mail Server" description={source}>
        <LoadFailed
          testId="email-settings-error"
          message="Failed to read the mail settings, so this page cannot say whether a mail server is configured."
          onRetry={load}
        />
      </SettingsCard>
    );
  }

  const rows = (pairs: string[][], testId?: string) => (
    <dl className="divide-y divide-border text-sm" data-testid={testId}>
      {pairs.map(([label, value]) => (
        <div key={label} className="flex gap-4 py-2 first:pt-0 last:pb-0">
          <dt className="w-24 shrink-0 text-text-muted sm:w-48">{label}</dt>
          <dd className="min-w-0 break-all">{value}</dd>
        </div>
      ))}
    </dl>
  );

  return (
    <>
      <SettingsCard
        title="Mail Server"
        description={source}
        status={{ label: settings.configured || own?.active ? "Configured" : "Not configured", on: !!(settings.configured || own?.active) }}
      >
        {own?.active ? (
          rows(
            [
              ["Server", `${own.host}:${own.port}`],
              ["Username", own.user],
              ["From", own.fromName ? `${own.fromName} <${own.fromAddress}>` : own.fromAddress],
            ],
            "email-own-server"
          )
        ) : settings.managedByPlatform && !settings.configured ? (
          <div className="text-sm">
            <p className="font-medium">Mail is not available on this service yet.</p>
            <p className="mt-1 text-text-muted">Until it is, no email is sent.</p>
          </div>
        ) : settings.configured ? (
          rows(
            settings.managedByPlatform
              ? [
                  ["Server", "Provided by the service"],
                  ["From", settings.from],
                ]
              : [
                  ["Server", `${settings.host}:${settings.port}`],
                  ["Username", settings.user],
                  ["From", settings.from],
                ]
          )
        ) : (
          <div className="text-sm">
            <p className="font-medium">No mail server is configured.</p>
            <p className="mt-1 text-text-muted">
              Set <code>SMTP_HOST</code>, <code>SMTP_USER</code> and <code>SMTP_PASS</code> in the
              environment, then restart. Until then no email is sent.
            </p>
          </div>
        )}

        <SettingRow
          label="Test Message"
          hint={currentUser?.email ? `It goes to ${currentUser.email}, the address on your profile.` : undefined}
        >
          <Button
            variant="secondary"
            onClick={handleTest}
            disabled={sending || !settings.configured || !currentUser?.email}
          >
            {sending ? "Sending…" : "Send a Test Message"}
          </Button>
          {/* Naming the address is also how the page stops offering a button that can only fail:
              without one the server refuses, and a round trip to learn that is a round trip wasted */}
          {!currentUser?.email && (
            <p className="mt-2 text-sm text-text-muted">
              Add an address to{" "}
              <Link href="/settings/profile" className="underline">
                your profile
              </Link>{" "}
              first; the test goes there and nowhere else.
            </p>
          )}

          {result && (
            <div
              role={result.ok ? "status" : "alert"}
              className={`mt-4 rounded-control border p-4 text-sm ${
                result.ok ? "border-border" : "border-danger"
              }`}
            >
              <p className={result.ok ? "font-medium" : "font-medium text-danger"}>{result.heading}</p>
              {result.message && (
                <p className="mt-1 break-words text-text-muted">{result.message}</p>
              )}
              {result.ok && (
                <p className="mt-1 text-text-muted">
                  If it does not arrive, check the spam folder and your mail provider&apos;s logs.
                </p>
              )}
            </div>
          )}
        </SettingRow>
      </SettingsCard>

      {own && (
        <OwnMailServer
          state={own}
          onSaved={(answer) => {
            setOwn(answer);
            // A delivery result is about the server it went through, which this save may have replaced
            setResult(null);
          }}
        />
      )}
    </>
  );
}
