"use client";

import { FormEvent, Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { APP_NAME } from "@/lib/brand";
import { useLegalTerms } from "@/hooks/use-legal-terms";
import { TermsCheckbox } from "@/components/legal/TermsCheckbox";
import { AuthCard, authSecondaryLinkClass } from "@/components/auth/AuthCard";

interface Held {
  email: string;
  name: string;
  provider: string;
}

function SsoSignUp() {
  const router = useRouter();
  const { refreshUser } = useAuth();
  const [held, setHeld] = useState<Held | null>(null);
  const [failure, setFailure] = useState("");
  const [username, setUsername] = useState("");
  const [fullName, setFullName] = useState("");
  const [error, setError] = useState("");
  const [acceptTerms, setAcceptTerms] = useState(false);
  const terms = useLegalTerms();
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    fetch("/api/auth/oidc/signup")
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setFailure(data.error || "Something went wrong. Sign in again.");
          return;
        }
        setHeld(data as Held);
        setFullName((data as Held).name);
      })
      .catch(() => setFailure("Something went wrong. Sign in again."));
  }, []);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/auth/oidc/signup", {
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
      router.push("/projects");
    } catch {
      setError("Something went wrong. Try again.");
      setSaving(false);
    }
  }

  if (failure) {
    return (
      <AuthCard title="This sign-up cannot be finished" lead={<p role="alert">{failure}</p>}>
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
      lead={`${held.provider} confirmed ${held.email}. Choose your username to finish. You will see boards once somebody adds you to one.`}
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

export default function SsoSignUpPage() {
  return (
    <Suspense fallback={null}>
      <SsoSignUp />
    </Suspense>
  );
}
