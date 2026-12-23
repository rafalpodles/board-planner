"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/Button";
import { AuthCard, authSecondaryLinkClass } from "@/components/auth/AuthCard";

function tokenFromFragment(): string {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "";
}

export default function ConfirmEmailPage() {
  const [token, setToken] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState("");
  const held = useRef<string | null>(null);

  // In the fragment, so it never reaches a server log or a Referer; off the address bar once held
  // Read once: an effect that runs twice would find the address bar already cleared
  useEffect(() => {
    if (held.current === null) held.current = tokenFromFragment();
    setToken(held.current);
    if (held.current) window.history.replaceState(null, "", "/confirm-email");
  }, []);

  async function confirm() {
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/auth/confirm-email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "Something went wrong. Try again.");
        return;
      }
      setConfirmed(data.email);
    } catch {
      setError("Something went wrong. Try again.");
    } finally {
      setSaving(false);
    }
  }

  if (token === null) return null;

  if (!token) {
    return (
      <AuthCard
        title="This link is incomplete"
        lead="Open the link from the email exactly as it arrived, or change the address again from your profile."
      />
    );
  }

  if (confirmed) {
    return (
      <AuthCard
        role="status"
        title="Address confirmed"
        lead={`${confirmed} is now the address on your account. Password reset links go there from now on.`}
      >
        <p className="text-center text-body">
          <Link href="/login" className={authSecondaryLinkClass}>
            Sign in
          </Link>
        </p>
      </AuthCard>
    );
  }

  return (
    <AuthCard
      title="Confirm this email address"
      lead="Once confirmed, it is the address on your account and receives password reset links."
    >
      {error && (
        <p role="alert" className="mb-4 text-center text-body text-danger">
          {error}
        </p>
      )}
      <Button onClick={() => void confirm()} size="lg" className="w-full" disabled={saving}>
        {saving ? "Confirming…" : "Confirm this address"}
      </Button>
    </AuthCard>
  );
}
