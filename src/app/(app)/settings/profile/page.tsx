"use client";

import { useState, useEffect, useRef } from "react";
import { useApi } from "@/hooks/use-api";
import { useAuth } from "@/hooks/use-auth";
import { FULL_NAME_MAX_LENGTH } from "@/lib/identifiers";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useToast } from "@/components/ui/Toast";
import Link from "next/link";
import { usePasswordSignIn } from "@/hooks/use-password-sign-in";
import { YourData } from "./YourData";
import { Loading } from "@/components/ui/Spinner";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingRow } from "@/components/settings/SettingRow";
import { useDirtyGroup } from "@/components/settings/settings-context";

export default function ProfilePage() {
  const api = useApi();
  const { user, refreshUser } = useAuth();
  const { toast } = useToast();

  const [email, setEmail] = useState("");
  const [savedEmail, setSavedEmail] = useState("");
  const [fullName, setFullName] = useState("");
  const [savedFullName, setSavedFullName] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  // Changing the address asks for the password, which an account made through a provider lacks
  const [hasPassword, setHasPassword] = useState<boolean | null>(null);
  const passwordSignIn = usePasswordSignIn();
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [pendingEmail, setPendingEmail] = useState("");
  const [confirmed, setConfirmed] = useState<boolean | null>(null);
  const [confirmationSentTo, setConfirmationSentTo] = useState("");
  const [confirming, setConfirming] = useState(false);
  const confirmationStatus = useRef<HTMLDivElement>(null);

  // Trimmed and lowercased the way the server normalises it, so the password prompt does not
  // appear for a stray capital that will not change anything
  const emailChanged = loadFailed ? false : email.trim().toLowerCase() !== savedEmail;
  // Trimmed the way the server normalises it, so trailing whitespace is not a change to refresh
  // the shell over
  const nameChanged = loadFailed ? false : fullName.trim() !== savedFullName;

  // A response can arrive after somebody has started typing — a slow connection, or simply a
  // second request in flight — and applying it then throws their edit away mid-sentence. The
  // baseline still moves, because it is what "changed" is measured against; only the field they
  // are holding is left alone.
  const edited = useRef(false);

  useEffect(() => {
    if (!user) return;
    // Fetch fresh user data
    api
      .get("/api/auth/me")
      .then((data: { email?: string; fullName?: string }) => {
        setSavedEmail(data.email || "");
        setSavedFullName(data.fullName || "");
        if (!edited.current) {
          setEmail(data.email || "");
          setFullName(data.fullName || "");
        }
        setLoaded(true);
      })
      .catch(() => {
        // Without the stored address there is no way to tell a real change from a no-op, and the
        // old behaviour offered Save anyway — which the server refuses, asking for a password
        // there is no field for
        setLoadFailed(true);
        setLoaded(true);
      });
    api
      .get("/api/users/me/identities")
      .then((data: { hasPassword: boolean }) => setHasPassword(data.hasPassword))
      .catch(() => {});
    api
      .get("/api/users/me/email-change")
      .then((data: { pending: { email: string } | null; confirmed: boolean }) => {
        setPendingEmail(data.pending?.email ?? "");
        setConfirmed(data.confirmed);
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function confirmAddress() {
    setConfirming(true);
    try {
      const answer: { sent?: string; confirmed?: boolean } = await api.post("/api/users/me/email-change", {});
      if (answer.confirmed) setConfirmed(true);
      else {
        setConfirmationSentTo(answer.sent ?? savedEmail);
        requestAnimationFrame(() => confirmationStatus.current?.focus());
      }
    } catch (err) {
      toast(err instanceof Error && err.message ? err.message : "Could not send the confirmation link", "error");
    } finally {
      setConfirming(false);
    }
  }

  async function cancelPending() {
    try {
      await api.del("/api/users/me/email-change");
      setPendingEmail("");
    } catch (err) {
      toast(err instanceof Error && err.message ? err.message : "Could not cancel the change", "error");
    }
  }

  async function save() {
    if (!fullName.trim()) {
      toast("Your name cannot be empty", "error");
      return;
    }
    if (emailChanged && !currentPassword.trim()) {
      toast(
        hasPassword === false
          ? "Changing your address needs a password, and this account has none"
          : "Enter your current password to change your address",
        "error"
      );
      return;
    }
    try {
      const saved: { email?: string; pendingEmail?: string } = await api.put("/api/users/me", {
        email,
        fullName,
        ...(emailChanged ? { currentPassword } : {}),
      });
      // A new address waits for its inbox to confirm it, so the field goes back to the one in force
      const inForce = saved.email ?? email.trim().toLowerCase();
      setSavedEmail(inForce);
      setEmail(inForce);
      if (saved.pendingEmail) setPendingEmail(saved.pendingEmail);
      else if (emailChanged) {
        setPendingEmail("");
        setConfirmed(false);
        setConfirmationSentTo("");
      }
      setSavedFullName(fullName.trim());
      setFullName(fullName.trim());
      setCurrentPassword("");
      edited.current = false;
      // The shell renders the name from the cached user, so without this it keeps showing the old
      // one until a full reload — on the one screen where somebody is watching for it to change
      if (nameChanged) await refreshUser();
      toast(
        saved.pendingEmail
          ? `We sent a confirmation link to ${saved.pendingEmail}`
          : "Profile updated",
        "success"
      );
    } catch (err) {
      // The server's own words: "Current password is incorrect" is worth reading, where a generic
      // failure leaves somebody retyping a password that was right
      const message = err instanceof Error ? err.message : "";
      toast(message || "Failed to update profile", "error");
    }
  }

  function discard() {
    setFullName(savedFullName);
    setEmail(savedEmail);
    setCurrentPassword("");
    edited.current = false;
  }

  useDirtyGroup(
    {
      id: "profile-details",
      section: "profile",
      label: "Profile · Details",
      count: Number(nameChanged) + Number(emailChanged),
    },
    { save, discard }
  );

  if (!loaded) {
    return <Loading label="Loading your profile" />;
  }

  return (
    <>
      {loadFailed && (
        <p className="mb-4 rounded-container border border-danger/40 bg-danger/10 p-3 text-sm">
          Your profile could not be loaded, so it cannot be saved from here right now. Reload the
          page to try again.
        </p>
      )}

      <SettingsCard title="Details">
        <div>
          <SettingRow label="Username" hint="Your sign-in name. It cannot change.">
            <p className="pt-0.5 text-sm text-text-muted">{user?.username}</p>
          </SettingRow>

          <SettingRow label="Full Name" hint="How you appear on tasks and comments." htmlFor="fullName">
            <Input
              id="fullName"
              aria-describedby="fullName-hint"
              value={fullName}
              dirty={nameChanged}
              error={nameChanged && !fullName.trim() ? "A name is required." : undefined}
              onChange={(e) => {
                edited.current = true;
                setFullName(e.target.value);
              }}
              maxLength={FULL_NAME_MAX_LENGTH}
              placeholder="How you appear on tasks and comments"
            />
          </SettingRow>

          <SettingRow
            label="Email"
            hint="Where mail and a password reset link reach you."
            htmlFor="email"
          >
            <div className="space-y-2">
              <Input
                id="email"
                type="email"
                value={email}
                dirty={emailChanged}
                readOnly={passwordSignIn === false}
                aria-describedby={passwordSignIn === false ? "email-hint emailByAdmin" : "email-hint"}
                onChange={(e) => {
                  edited.current = true;
                  setEmail(e.target.value);
                }}
                placeholder="your@email.com"
              />
              {passwordSignIn === false && (
                <p id="emailByAdmin" className="text-xs text-text-muted">
                  An administrator changes it.
                </p>
              )}

              <div
                ref={confirmationStatus}
                role="status"
                tabIndex={-1}
                className={confirmationSentTo ? "text-sm text-text-muted [overflow-wrap:anywhere]" : "sr-only"}
              >
                {confirmationSentTo && (
                  <>
                    We sent a confirmation link to <strong>{confirmationSentTo}</strong>. Open it to confirm.
                  </>
                )}
              </div>
              {!emailChanged && savedEmail && !pendingEmail && confirmed === false && !confirmationSentTo && (
                <div className="space-y-2" data-testid="confirm-address">
                  <p className="text-xs text-text-muted">
                    This address is not confirmed yet. We will send a link to it, and following the link proves the
                    address is yours.
                  </p>
                  <Button type="button" variant="secondary" size="sm" onClick={() => void confirmAddress()} disabled={confirming}>
                    {confirming ? "Sending…" : "Confirm This Address"}
                  </Button>
                </div>
              )}
              {!emailChanged && savedEmail && confirmed === true && (
                <p className="text-xs text-text-muted" data-testid="address-confirmed">
                  This address is confirmed.
                </p>
              )}

              {pendingEmail && (
                <div role="status" className="rounded-control border border-border bg-bg-input p-3 text-sm [overflow-wrap:anywhere]">
                  <p>
                    Waiting for <strong>{pendingEmail}</strong> to be confirmed. Open the link we sent there;
                    {savedEmail ? ` until then, ${savedEmail} stays on your account.` : " until then, your account has no address."}
                  </p>
                  <Button type="button" variant="linkMuted" size="sm" onClick={() => void cancelPending()} className="mt-2 underline">
                    Cancel This Change
                  </Button>
                </div>
              )}
            </div>
          </SettingRow>

          {emailChanged && hasPassword === false && (
            <p className="py-3 text-sm text-text-muted">
              Changing your address needs your password, and this account has none. Add one under
              Settings → Security first, or ask an administrator to change the address.
            </p>
          )}
          {emailChanged && hasPassword !== false && (
            <SettingRow
              label="Current Password"
              hint="This address is where a password reset link is sent, so changing it needs your password. The new address gets a link to confirm it, and the current one stays in use until then."
              htmlFor="currentPassword"
            >
              <Input
                id="currentPassword"
                aria-describedby="currentPassword-hint"
                type="password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                autoComplete="current-password"
              />
            </SettingRow>
          )}
        </div>

        <p className="text-xs text-text-muted">
          Which events reach you, and through which channel, is a grid on the{" "}
          <Link href="/settings/notifications" className="underline">
            Notifications
          </Link>{" "}
          page.
        </p>
      </SettingsCard>

      <YourData asksPassword={passwordSignIn !== false && hasPassword !== false} />
    </>
  );
}
