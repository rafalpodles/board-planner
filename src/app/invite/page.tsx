"use client";

import type { ProjectRole } from "@/types";
import { FormEvent, Suspense, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { APP_NAME } from "@/lib/brand";
import { useLegalTerms } from "@/hooks/use-legal-terms";
import { TermsCheckbox } from "@/components/legal/TermsCheckbox";
import { ProviderButtons } from "@/components/auth/ProviderButtons";
import { usePasswordSignIn } from "@/hooks/use-password-sign-in";
import { AuthCard, authSecondaryLinkClass } from "@/components/auth/AuthCard";

const MIN_PASSWORD_LENGTH = 8;

interface Invitation {
  email: string;
  role: "admin" | "member";
  boards: { name: string; relation: ProjectRole; roleName: string }[];
  invitedBy: string | null;
  organisation?: string | null;
  address?: string | null;
}

type Lookup =
  | { state: "loading" }
  | { state: "open"; invitation: Invitation }
  | { state: "refused"; message: string }
  | { state: "failed"; message: string };

async function postJson(path: string, body: unknown) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, data };
}

function AcceptForm() {
  const router = useRouter();
  const { user, isLoading, logout, refreshUser } = useAuth();
  const fromUrl = useSearchParams().get("token") ?? "";
  const [token] = useState(fromUrl);
  const [lookup, setLookup] = useState<Lookup>({ state: "loading" });

  const [username, setUsername] = useState("");
  const [fullName, setFullName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [acceptTerms, setAcceptTerms] = useState(false);
  const terms = useLegalTerms();
  const [saving, setSaving] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const passwordSignIn = usePasswordSignIn();

  useEffect(() => {
    if (fromUrl) window.history.replaceState(null, "", "/invite");
  }, [fromUrl]);

  const lookUp = useCallback(() => {
    setLookup({ state: "loading" });
    fetch("/api/invitations/lookup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (res.ok) setLookup({ state: "open", invitation: data as Invitation });
        else if (res.status === 400 && data.reason) setLookup({ state: "refused", message: data.error });
        else setLookup({ state: "failed", message: data.error || "Something went wrong." });
      })
      .catch(() => setLookup({ state: "failed", message: "Something went wrong." }));
  }, [token]);

  useEffect(() => {
    if (token) lookUp();
  }, [token, lookUp]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    setError("");
    if (password !== confirmPassword) {
      setError("The passwords do not match");
      return;
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      setError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
      return;
    }
    setSaving(true);
    try {
      const { ok, data } = await postJson("/api/invitations/accept", {
        token,
        username,
        fullName,
        password,
        acceptTerms,
      });
      if (!ok) {
        setError(data.error || "Something went wrong. Try again.");
        return;
      }
      setAccepted(true);
      await refreshUser();
      router.push(data.landing ? `/setup/agent?project=${encodeURIComponent(data.landing)}&first=1` : "/projects");
    } catch {
      setError("Something went wrong. Try again.");
    } finally {
      setSaving(false);
    }
  }

  if (!token) {
    return (
      <AuthCard
        title="This link is incomplete"
        lead="Open the link from the invitation exactly as it arrived, or ask for a new one."
      />
    );
  }

  if (!accepted && !isLoading && user) {
    return (
      <AuthCard
        title="You are already signed in"
        lead={`You are signed in as ${user.username}. Sign out to accept this invitation with a new account.`}
      >
        <Button onClick={() => logout()} size="lg" className="w-full">
          Sign out
        </Button>
      </AuthCard>
    );
  }

  if (lookup.state === "loading") return null;

  if (lookup.state === "refused") {
    return (
      <AuthCard title="This invitation cannot be used" lead={<p role="alert">{lookup.message}</p>}>
        <p className="text-center text-body">
          <Link href="/login" className={authSecondaryLinkClass}>
            Go to sign in
          </Link>
        </p>
      </AuthCard>
    );
  }

  if (lookup.state === "failed") {
    return (
      <AuthCard title="The invitation could not be loaded" lead={<p role="alert">{lookup.message}</p>}>
        <Button onClick={lookUp} size="lg" className="w-full">
          Try again
        </Button>
      </AuthCard>
    );
  }

  const { invitation } = lookup;

  return (
    <AuthCard
      title={invitation.organisation ? `Join ${invitation.organisation} on ${APP_NAME}` : `Join ${APP_NAME}`}
      lead={
        <p>
          {invitation.invitedBy ?? "An administrator"} invited {invitation.email}
          {invitation.role === "admin" ? " as an administrator" : ""}.
          {invitation.address && <> You&apos;ll sign in at {invitation.address}.</>}
        </p>
      }
    >
      {invitation.boards.length > 0 && (
        <ul className="mb-6 rounded-control border border-border divide-y divide-border text-body">
          {invitation.boards.map((b, i) => (
            <li key={i} className="flex justify-between gap-3 px-3 py-2">
              <span className="truncate">{b.name}</span>
              <span className="text-text-muted shrink-0">
                {b.roleName}
              </span>
            </li>
          ))}
        </ul>
      )}
      {passwordSignIn !== false && (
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
          <Input
            label="Password"
            type="password"
            autoComplete="new-password"
            minLength={MIN_PASSWORD_LENGTH}
            placeholder={`At least ${MIN_PASSWORD_LENGTH} characters`}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          <Input
            label="Confirm password"
            type="password"
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            required
          />
          <TermsCheckbox terms={terms} checked={acceptTerms} onChange={setAcceptTerms} />
          {error && (
            <p role="alert" className="text-body text-danger">
              {error}
            </p>
          )}
          <Button type="submit" size="lg" className="w-full" disabled={saving || accepted || terms === undefined}>
            {saving || accepted ? "Creating your account…" : "Create my account"}
          </Button>
        </form>
      )}
      <div className={passwordSignIn !== false ? "mt-4" : undefined}>
        <ProviderButtons
          intent="invite"
          invitationToken={token}
          verb="Accept with"
          divider={passwordSignIn !== false}
        />
      </div>
    </AuthCard>
  );
}

export default function InvitePage() {
  return (
    <Suspense fallback={null}>
      <AcceptForm />
    </Suspense>
  );
}
