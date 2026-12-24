"use client";

import { FormEvent, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { PasswordSignInOff } from "@/components/auth/PasswordSignInOff";
import { AuthCard, authSecondaryLinkClass } from "@/components/auth/AuthCard";
import { usePasswordSignIn } from "@/hooks/use-password-sign-in";
import { APP_NAME } from "@/lib/brand";

export default function ForgotPasswordPage() {
  const [identifier, setIdentifier] = useState("");
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  const passwordSignIn = usePasswordSignIn();

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError("");
    setSending(true);
    try {
      const res = await fetch("/api/auth/forgot", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ identifier }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error || "Something went wrong. Try again.");
        return;
      }
      setSent(true);
    } catch {
      setError("Something went wrong. Try again.");
    } finally {
      setSending(false);
    }
  }

  if (passwordSignIn === false) return <PasswordSignInOff />;

  const backToSignIn = (
    <p className="mt-6 text-center text-body">
      <Link href="/login" className={authSecondaryLinkClass}>
        Back to Sign In
      </Link>
    </p>
  );

  if (sent) {
    return (
      <AuthCard
        role="status"
        title="Check Your Email"
        // Deliberately says nothing about whether the account exists — a sign-in screen that
        // refuses to confirm an account would be pointless if this screen confirmed it
        lead="If that account exists and has an email address, a link is on its way. The link works once and expires in an hour."
      >
        {/* The one dead end the uniform answer creates: an account with no address waits for a
            message that is never coming, and must not be told why. This is the way out. */}
        <p className="text-center text-body text-text-muted">
          Nothing arrived? Ask an administrator to set a password for you.
        </p>
        {backToSignIn}
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Forgot Your Password?" lead={`${APP_NAME} will email you a link to set a new password.`}>
      <form onSubmit={handleSubmit} className="space-y-4">
        <Input
          label="Username or Email"
          autoComplete="username"
          autoFocus
          value={identifier}
          onChange={(e) => setIdentifier(e.target.value)}
          required
        />

        {error && (
          <p role="alert" className="text-body text-danger">
            {error}
          </p>
        )}

        <Button type="submit" size="lg" className="w-full" disabled={sending || !identifier.trim()}>
          {sending ? "Sending…" : "Send the Link"}
        </Button>
      </form>
      {backToSignIn}
    </AuthCard>
  );
}
