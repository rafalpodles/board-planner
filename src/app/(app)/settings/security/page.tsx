"use client";

import { useOrganisation } from "@/hooks/use-organisation";
import { noPasswordNoMail } from "@/lib/cloud-copy";
import { useCallback, useEffect, useState, FormEvent } from "react";
import Link from "next/link";
import { useApi } from "@/hooks/use-api";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useToast } from "@/components/ui/Toast";
import { LinkedIdentity, SignInMethods } from "@/components/settings/SignInMethods";
import { ProviderButtons } from "@/components/auth/ProviderButtons";
import { usePasswordSignIn } from "@/hooks/use-password-sign-in";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingRow } from "@/components/settings/SettingRow";

const LINK_RESULTS: Record<string, { tone: "success" | "error"; text: string }> = {
  linked: { tone: "success", text: "Linked. You can now sign in with it." },
  taken: { tone: "error", text: "That sign-in already belongs to another account here." },
  failed: { tone: "error", text: "Linking did not work. Try again." },
};

const MIN_PASSWORD_LENGTH = 8;

export default function SecurityPage() {
  const api = useApi();
  const cloud = useOrganisation().organisation?.cloud === true;
  const { toast } = useToast();

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [methods, setMethods] = useState<{
    hasPassword: boolean;
    passwordSignIn: boolean;
    mailWorks?: boolean;
    identities: LinkedIdentity[];
  } | null>(null);
  const [methodsFailed, setMethodsFailed] = useState(false);
  const [linkPassword, setLinkPassword] = useState("");
  const passwordSignIn = usePasswordSignIn();

  const readMethods = useCallback(() => {
    api
      .get("/api/users/me/identities")
      .then((loaded) => {
        setMethods(loaded);
        setMethodsFailed(false);
      })
      .catch(() => setMethodsFailed(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    readMethods();
  }, [readMethods]);

  // Said once: the answer leaves the address before it is shown, so neither a second effect run
  // nor a reload repeats it
  useEffect(() => {
    const result = LINK_RESULTS[new URLSearchParams(window.location.search).get("link") ?? ""];
    if (!result) return;
    window.history.replaceState(null, "", "/settings/security");
    toast(result.text, result.tone);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A password proves nothing once password sign-in is off, so linking asks for none
  const asksPassword = !!methods && methods.hasPassword && methods.passwordSignIn !== false;
  const providersSection = methods && (
    <>
      <SignInMethods identities={methods.identities} onChanged={readMethods} />
      <ProviderButtons
        intent="link"
        verb="Link"
        divider={false}
        exclude={methods.identities.map((i) => i.provider)}
        extraBody={asksPassword ? { currentPassword: linkPassword } : undefined}
        wrap={(buttons) => (
          <SettingsCard
            title={methods.identities.length === 0 ? "Sign-in providers" : "Link another provider"}
            description="Sign in here with an account you already have elsewhere."
          >
            <div className="sm:max-w-[420px]">{buttons}</div>
          </SettingsCard>
        )}
        before={
          asksPassword && (
            <Input
              id="linkPassword"
              type="password"
              autoComplete="current-password"
              label="Your password, to link a provider"
              value={linkPassword}
              onChange={(e) => setLinkPassword(e.target.value)}
            />
          )
        }
      />
    </>
  );

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);

    if (newPassword !== confirmPassword) {
      setError("The new passwords do not match");
      return;
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      setError(`New password must be at least ${MIN_PASSWORD_LENGTH} characters`);
      return;
    }

    setSaving(true);
    try {
      await api.put("/api/users/me/password", { currentPassword, newPassword });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      toast("Password changed", "success");
      readMethods();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to change password");
    } finally {
      setSaving(false);
    }
  }

  // The password form does not depend on this read, so a failed one costs only the providers part
  const providersPart = methodsFailed ? (
    <p role="alert" className="text-sm text-danger">
      Could not load your sign-in providers. Reload the page to try again.
    </p>
  ) : (
    providersSection
  );
  if (!methods && !methodsFailed) return null;
  // Not offered from a failed read where passwords sign nobody in: the form would only be refused
  if (methodsFailed && passwordSignIn === false) return providersPart;

  if (methods?.passwordSignIn === false) return providersSection;

  if (methods && !methods.hasPassword) {
    return (
      <>
        <SettingsCard title="Password">
          <p className="max-w-[66ch] text-sm text-text-muted">
            {methods.mailWorks === false ? (
              <>{noPasswordNoMail(cloud)}</>
            ) : (
              <>
                This account has no password. To add one, use{" "}
                <Link href="/forgot" className="underline">
                  Forgot your password
                </Link>
                ; the link goes to your address.
              </>
            )}{" "}
            Setting a password unlinks your providers; link them again here afterwards.
          </p>
        </SettingsCard>
        {providersSection}
      </>
    );
  }

  return (
    <>
      <SettingsCard
        title="Change password"
        description={`You stay signed in on this device. Every other device, API token, connected app such as Claude Code, and machine you enrolled is signed out and has to be set up again.${
          methods?.identities.length ? " Your sign-in providers are unlinked too." : ""
        }`}
      >
        <form onSubmit={handleSubmit}>
          <SettingRow label="Current password" htmlFor="currentPassword">
            <Input
              id="currentPassword"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              required
            />
          </SettingRow>

          <SettingRow label="New password" htmlFor="newPassword">
            <Input
              id="newPassword"
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              required
              minLength={MIN_PASSWORD_LENGTH}
              aria-describedby="newPasswordHint"
            />
            <p id="newPasswordHint" className="mt-1 text-xs text-text-muted">
              At least {MIN_PASSWORD_LENGTH} characters.
            </p>
          </SettingRow>

          <SettingRow label="Confirm new password" htmlFor="confirmPassword">
            <Input
              id="confirmPassword"
              type="password"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              required
            />
          </SettingRow>

          {error && <p role="alert" className="text-sm text-danger">{error}</p>}

          <div className="flex justify-end pt-3">
            <Button type="submit" disabled={saving || !currentPassword || !newPassword}>
              {saving ? "Changing…" : "Change password"}
            </Button>
          </div>
        </form>
      </SettingsCard>
      {providersPart}
    </>
  );
}
