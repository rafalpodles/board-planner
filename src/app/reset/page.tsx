"use client";

import { FormEvent, Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { PasswordSignInOff } from "@/components/auth/PasswordSignInOff";
import { AuthCard, authSecondaryLinkClass } from "@/components/auth/AuthCard";
import { usePasswordSignIn } from "@/hooks/use-password-sign-in";

const MIN_PASSWORD_LENGTH = 8;

function ResetForm() {
  const router = useRouter();
  const fromUrl = useSearchParams().get("token") ?? "";
  const [token] = useState(fromUrl);

  // Off the address bar as soon as it is held: same-origin requests send the full URL in Referer
  // under this app's referrer policy, so the token would reach the proxy's access log, and it
  // would sit in browser history and on screen during a screen share.
  useEffect(() => {
    if (fromUrl) window.history.replaceState(null, "", "/reset");
  }, [fromUrl]);

  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError("");

    if (newPassword !== confirmPassword) {
      setError("The passwords do not match");
      return;
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      setError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
      return;
    }

    setSaving(true);
    try {
      const res = await fetch("/api/auth/reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, newPassword }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error || "Something went wrong. Try again.");
        return;
      }
      setDone(true);
    } catch {
      setError("Something went wrong. Try again.");
    } finally {
      setSaving(false);
    }
  }

  const askForANewLink = (
    <p className="mt-6 text-center text-body">
      <Link href="/forgot" className={authSecondaryLinkClass}>
        Ask for a new link
      </Link>
    </p>
  );

  if (!token) {
    return (
      <AuthCard
        title="This link is incomplete"
        lead="Open the link from the email exactly as it arrived, or ask for a new one."
      >
        {askForANewLink}
      </AuthCard>
    );
  }

  if (done) {
    return (
      <AuthCard
        role="status"
        title="Your password is set"
        // "Every other session" would be wrong here — nobody is signed in on this screen, and
        // whoever knew the old password has just been signed out too, which is usually the point
        lead="You have been signed out everywhere (every device, API token, connected app such as Claude Code, and machine you enrolled) and your sign-in providers were unlinked. Sign in with your new password and set those up again."
      >
        <Button onClick={() => router.push("/login")} size="lg" className="w-full">
          Sign in
        </Button>
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Choose a new password">
      <form onSubmit={handleSubmit} className="space-y-4">
        <Input
          label="New password"
          type="password"
          autoComplete="new-password"
          autoFocus
          minLength={MIN_PASSWORD_LENGTH}
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          required
        />
        <Input
          label="Confirm new password"
          type="password"
          autoComplete="new-password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          required
        />

        {error && (
          <p role="alert" className="text-body text-danger">
            {error}
          </p>
        )}

        <Button type="submit" size="lg" className="w-full" disabled={saving || !newPassword}>
          {saving ? "Setting…" : "Set the password"}
        </Button>
      </form>
      {askForANewLink}
    </AuthCard>
  );
}

export default function ResetPasswordPage() {
  const passwordSignIn = usePasswordSignIn();
  if (passwordSignIn === false) return <PasswordSignInOff />;
  return (
    <Suspense fallback={null}>
      <ResetForm />
    </Suspense>
  );
}
