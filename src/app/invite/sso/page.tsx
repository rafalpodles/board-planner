"use client";

import type { ProjectRole } from "@/types";
import { FormEvent, Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { APP_NAME } from "@/lib/brand";
import { useLegalTerms } from "@/hooks/use-legal-terms";
import { TermsCheckbox } from "@/components/legal/TermsCheckbox";
import { AuthCard, authSecondaryLinkClass } from "@/components/auth/AuthCard";
import { usePasswordSignIn } from "@/hooks/use-password-sign-in";

const REFUSALS: Record<string, string> = {
  invitation: "This invitation can no longer be used. Ask whoever invited you for a new one.",
  unverified: "Your provider has not confirmed your address, so it cannot accept this invitation.",
  mismatch: "Your provider signed you in with a different address from the one invited. Use the invited address at the provider, adding and verifying it there if need be, or open the invitation link again and choose a password.",
  // The same, on an instance where nobody chooses a password
  mismatch_no_password: "Your provider signed you in with a different address from the one invited. Use the invited address at the provider, adding and verifying it there if need be, then open the invitation link again.",
  linked: "That sign-in already belongs to an account here. Sign in with it instead.",
  failed: "Signing in with that provider did not work. Open the invitation link again to try again.",
};

interface Held {
  email: string;
  role: "admin" | "member";
  boards: { name: string; relation: ProjectRole; roleName: string }[];
  invitedBy: string | null;
  provider: string;
}

function SsoAcceptance() {
  const router = useRouter();
  const { refreshUser } = useAuth();
  const refusedFor = useSearchParams().get("error");
  const [held, setHeld] = useState<Held | null>(null);
  const passwordSignIn = usePasswordSignIn();
  const [fetchFailure, setFailure] = useState("");
  const refusal = !refusedFor
    ? ""
    : refusedFor === "mismatch" && passwordSignIn === false
      ? REFUSALS.mismatch_no_password
      : (REFUSALS[refusedFor] ?? REFUSALS.invitation);
  const failure = refusal || fetchFailure;
  const [username, setUsername] = useState("");
  const [fullName, setFullName] = useState("");
  const [error, setError] = useState("");
  const [acceptTerms, setAcceptTerms] = useState(false);
  const terms = useLegalTerms();
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (refusedFor) return;
    fetch("/api/invitations/sso")
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (res.ok) setHeld(data as Held);
        else setFailure(data.error || "Something went wrong. Open the invitation link again.");
      })
      .catch(() => setFailure("Something went wrong. Open the invitation link again."));
  }, [refusedFor]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/invitations/sso", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, fullName, acceptTerms }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "Something went wrong. Try again.");
        setSaving(false);
        return;
      }
      await refreshUser();
      router.push(data.landing ? `/setup/agent?project=${encodeURIComponent(data.landing)}&first=1` : "/projects");
    } catch {
      setError("Something went wrong. Try again.");
      setSaving(false);
    }
  }

  if (failure) {
    return (
      <AuthCard title="This invitation cannot be accepted this way" lead={<p role="alert">{failure}</p>}>
        <p className="text-center text-body">
          <Link href="/login" className={authSecondaryLinkClass}>
            Go to sign in
          </Link>
        </p>
      </AuthCard>
    );
  }
  if (!held) return null;

  return (
    <AuthCard
      title={`Join ${APP_NAME}`}
      lead={`${held.provider} confirmed ${held.email}. Choose your username to finish.`}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <Input
          label="Username"
          autoComplete="username"
          autoFocus
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          required
        />
        <Input
          label="Full name"
          autoComplete="name"
          value={fullName}
          onChange={(e) => setFullName(e.target.value)}
          required
        />
        <TermsCheckbox terms={terms} checked={acceptTerms} onChange={setAcceptTerms} />
        {error && (
          <p role="alert" className="text-body text-danger">
            {error}
          </p>
        )}
        <Button type="submit" size="lg" className="w-full" disabled={saving || terms === undefined}>
          {saving ? "Creating your account…" : "Create my account"}
        </Button>
      </form>
    </AuthCard>
  );
}

export default function SsoAcceptancePage() {
  return (
    <Suspense fallback={null}>
      <SsoAcceptance />
    </Suspense>
  );
}
