"use client";

import { useEffect, useState, FormEvent } from "react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { APP_NAME } from "@/lib/brand";
import { latinFold } from "@/lib/identifiers";
import { useLegalTerms } from "@/hooks/use-legal-terms";
import { TermsCheckbox } from "@/components/legal/TermsCheckbox";
import { acquisitionFromLanding, acquisitionQuery, type Acquisition } from "@/lib/acquisition";
import { AuthCard, authPrimaryLinkClass, authSecondaryLinkClass } from "@/components/auth/AuthCard";

interface Organisation {
  id: string;
  name: string;
  origin: string;
  ssoOnly?: boolean;
}

type Step =
  | { name: "email" }
  | { name: "code"; email: string }
  | { name: "organisations"; email: string; organisations: Organisation[]; passwordSignIn: boolean }
  | { name: "password"; email: string; organisation: Organisation; organisations: Organisation[]; passwordSignIn: boolean }
  | { name: "create"; email: string; organisations: Organisation[]; passwordSignIn: boolean };

const slugFrom = (name: string) =>
  latinFold(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-+|-+$/g, "");

async function send(path: string, method: string, body?: unknown) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, data };
}

const hostOf = (origin: string) => new URL(origin).host;

function withAcquisition(path: string, acquisition: Acquisition | null): string {
  const query = acquisitionQuery(acquisition);
  if (!query) return path;
  return `${path}${path.includes("?") ? "&" : "?"}${query}`;
}

function RememberCheckbox({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <div className="flex items-start gap-2 text-body" data-testid="remember-organisation">
      <input
        id="remember-organisation"
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        aria-describedby="remember-organisation-note"
        className="mt-1 h-4 w-4 shrink-0"
      />
      <div>
        <label htmlFor="remember-organisation" className="font-semibold">Next time you go straight to this organisation.</label>
        <p id="remember-organisation-note" className="text-meta text-text-muted">
          Saves this decision in a cookie on this device.
        </p>
      </div>
    </div>
  );
}

export function PlatformSignIn({
  signingUp = false,
  canSignUp = true,
  ownDomains = [],
}: {
  signingUp?: boolean;
  canSignUp?: boolean;
  ownDomains?: string[];
}) {
  const [step, setStep] = useState<Step>({ name: "email" });
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [domain, setDomain] = useState("");
  const [orgName, setOrgName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [fullName, setFullName] = useState("");
  const [username, setUsername] = useState("");
  const [acceptTerms, setAcceptTerms] = useState(false);
  const [remember, setRemember] = useState(false);
  const [forgotten, setForgotten] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [acquisition, setAcquisition] = useState<Acquisition | null>(null);
  const terms = useLegalTerms();

  useEffect(() => {
    setRemember(false);
  }, [step]);

  useEffect(() => {
    setSwitching(new URLSearchParams(window.location.search).has("switch"));
    setAcquisition(acquisitionFromLanding(window.location.search, document.referrer, [window.location.hostname, ...ownDomains]));
  }, []);

  const forget = () =>
    void run(async () => {
      const { ok } = await send("/api/sign-in/remembered", "DELETE");
      if (!ok) return setError("Could not forget the organisation. Try again.");
      setForgotten(true);
    });

  async function run(work: () => Promise<void>) {
    setError("");
    setBusy(true);
    try {
      await work();
    } catch {
      setError("Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  function backToEmail() {
    setCode("");
    setUsername("");
    setPassword("");
    setError("");
    setStep({ name: "email" });
  }

  const submitEmail = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const { ok, data } = await send("/api/sign-in/start", "POST", { email });
      if (!ok) return setError(data.error ?? "Could not send a code.");
      setCode("");
      setStep({ name: "code", email: email.trim().toLowerCase() });
    });
  };

  const submitCode = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const { ok, data } = await send("/api/sign-in/verify", "POST", { code });
      if (data.restart) {
        backToEmail();
        return setError(data.error);
      }
      if (!ok) return setError(data.error ?? "That code did not work.");
      const organisations: Organisation[] = data.organisations ?? [];
      const passwordSignIn = data.passwordSignIn !== false;
      setDomain(data.domain ?? "");
      if (signingUp) {
        startCreating(data.email, organisations, passwordSignIn);
      } else if (organisations.length === 1) {
        setStep({ name: "password", email: data.email, organisation: organisations[0], organisations, passwordSignIn });
      } else {
        setStep({ name: "organisations", email: data.email, organisations, passwordSignIn });
      }
    });
  };

  const submitPassword = (e: FormEvent) => {
    e.preventDefault();
    if (step.name !== "password") return;
    void run(async () => {
      const { ok, data } = await send("/api/sign-in/password", "POST", {
        organisation: step.organisation.id,
        password,
        remember,
      });
      if (data.restart) {
        backToEmail();
        return setError(data.error);
      }
      if (!ok) return setError(data.error ?? "Could not sign in.");
      window.location.assign(data.location);
    });
  };

  function startCreating(email: string, organisations: Organisation[], passwordSignIn: boolean) {
    setError("");
    setPassword("");
    if (!username) {
      setUsername(
        latinFold(email.split("@")[0].split("+")[0])
          .toLowerCase()
          .replace(/[^a-z0-9._-]/g, "")
          .replace(/^[._-]+/, "")
          .slice(0, 32)
      );
    }
    setStep({ name: "create", email, organisations, passwordSignIn });
  }

  const createFromHere = () => {
    if (step.name !== "organisations" && step.name !== "password") return;
    startCreating(step.email, step.organisations, step.passwordSignIn);
  };

  const signInInstead = () => {
    if (step.name !== "create") return;
    setError("");
    setStep(
      step.organisations.length === 1
        ? { name: "password", email: step.email, organisation: step.organisations[0], organisations: step.organisations, passwordSignIn: step.passwordSignIn }
        : { name: "organisations", email: step.email, organisations: step.organisations, passwordSignIn: step.passwordSignIn }
    );
  };

  const heading =
    signingUp && (step.name === "email" || step.name === "code" || step.name === "create")
      ? "Create Your Organisation"
      : step.name === "create"
        ? "Create an Organisation"
        : `Sign In to ${APP_NAME}`;

  const submitCreate = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const { ok, data } = await send("/api/sign-in/organisation", "POST", { name: orgName, slug, fullName, username, password, acceptTerms, remember, acquisition });
      if (data.restart) {
        backToEmail();
        return setError(data.error);
      }
      if (!ok) return setError(data.error ?? "Could not create the organisation.");
      window.location.assign(data.location);
    });
  };

  return (
    <AuthCard testId="platform-sign-in" title={heading}>
      {error && (
        <p role="alert" data-testid="sign-in-error" className="mb-4 rounded-control border border-danger/40 bg-danger/10 p-3 text-body">
          {error}
        </p>
      )}

      {step.name === "email" && (
        <form onSubmit={submitEmail} className="space-y-4">
          <Input
            label="E-mail Address"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="email"
            required
            autoFocus
          />
          <Button type="submit" size="lg" className="w-full" disabled={busy}>
            {busy ? "Sending…" : "Continue"}
          </Button>
          {canSignUp && (
            <p className="text-center text-body text-text-muted">
              {signingUp ? "Already have an account? " : "New here? "}
              <a href={withAcquisition(signingUp ? "/" : "/?start", acquisition)} className="focus-ring underline">
                {signingUp ? "Sign In" : "Create an Organisation"}
              </a>
            </p>
          )}
          {switching && (
            <div className="border-t border-border pt-3 text-body">
              {forgotten ? (
                <p role="status" data-testid="remembered-forgotten">Nothing is remembered on this device any more.</p>
              ) : (
                <button type="button" onClick={forget} disabled={busy} className="focus-ring min-h-[44px] w-full text-text-muted underline">
                  Stop Opening My Last Organisation Automatically
                </button>
              )}
            </div>
          )}
        </form>
      )}

      {step.name === "code" && (
        <form onSubmit={submitCode} className="space-y-4">
          <p className="text-body">
            We sent a code to <strong className="break-all">{step.email}</strong>.
          </p>
          <Input
            label="Code"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
            inputMode="numeric"
            autoComplete="one-time-code"
            required
            autoFocus
          />
          <Button type="submit" size="lg" className="w-full" disabled={busy || code.length !== 6}>
            {busy ? "Checking…" : "Continue"}
          </Button>
          <button type="button" onClick={backToEmail} className="focus-ring min-h-11 w-full text-body text-text-muted underline sm:min-h-0">
            Use Another E-mail Address
          </button>
        </form>
      )}

      {step.name === "organisations" && (
        <div className="space-y-3">
          {step.organisations.length === 0 ? (
            <p className="text-body" data-testid="no-organisations">
              No organisation has confirmed <strong className="break-all">{step.email}</strong> as an account&apos;s
              address. If you have an account, sign in on your organisation&apos;s own address and confirm your
              e-mail there.
            </p>
          ) : (
            <>
              <p className="text-body">Choose an organisation:</p>
              <ul className="space-y-2" data-testid="organisation-choices">
                {step.organisations.map((organisation) => (
                  <li key={organisation.id}>
                    <button
                      type="button"
                      onClick={() => {
                        setPassword("");
                        setError("");
                        setStep({ name: "password", email: step.email, organisation, organisations: step.organisations, passwordSignIn: step.passwordSignIn });
                      }}
                      className="focus-ring flex min-h-[44px] w-full min-w-0 flex-col items-start rounded-control border border-border px-4 py-2 text-left hover:bg-bg-hover"
                    >
                      <span className="w-full truncate text-body font-medium">{organisation.name}</span>
                      <span className="w-full truncate text-meta text-text-muted">{hostOf(organisation.origin)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {step.passwordSignIn && (
            <Button type="button" size="lg" variant={step.organisations.length === 0 ? "primary" : "secondary"} className="w-full" onClick={createFromHere}>
              Create an Organisation
            </Button>
          )}
          <button type="button" onClick={backToEmail} className="focus-ring min-h-11 w-full text-body text-text-muted underline sm:min-h-0">
            Use Another E-mail Address
          </button>
        </div>
      )}

      {step.name === "create" && (
        <form onSubmit={submitCreate} className="space-y-4" data-testid="create-organisation">
          <p className="text-body break-words">
            A new organisation, with <strong className="break-all">{step.email}</strong> as its first administrator.
          </p>
          <Input
            label="Organisation Name"
            value={orgName}
            maxLength={80}
            onChange={(e) => {
              setOrgName(e.target.value);
              if (!slugEdited) setSlug(slugFrom(e.target.value));
            }}
            required
            autoFocus
          />
          <div>
            <Input
              label="Organisation Address"
              value={slug}
              maxLength={40}
              onChange={(e) => {
                setSlugEdited(true);
                setSlug(e.target.value.toLowerCase());
              }}
              aria-describedby="organisation-address-hint"
              autoCapitalize="none"
              spellCheck={false}
              required
            />
            <p id="organisation-address-hint" className="mt-1 break-all text-meta text-text-muted">
              {slug ? `${slug}.${domain}` : `Letters, digits and hyphens, then .${domain}`}
            </p>
          </div>
          <Input label="Your Name" value={fullName} maxLength={80} onChange={(e) => setFullName(e.target.value)} autoComplete="name" required />
          <Input label="Username" value={username} maxLength={32} onChange={(e) => setUsername(e.target.value.toLowerCase())} autoComplete="username" required />
          <Input label="Password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required />
          <TermsCheckbox terms={terms} checked={acceptTerms} onChange={setAcceptTerms} />
          <RememberCheckbox checked={remember} onChange={setRemember} />
          <Button type="submit" size="lg" className="w-full" disabled={busy || terms === undefined}>
            {busy ? "Creating…" : "Create the Organisation"}
          </Button>
          {signingUp ? (
            <>
              {step.organisations.length > 0 && (
                <button type="button" onClick={signInInstead} className="focus-ring min-h-11 w-full text-body text-text-muted underline sm:min-h-0">
                  {step.organisations.length === 1 ? `Sign In to ${step.organisations[0].name} Instead` : "Sign In to One of Your Organisations Instead"}
                </button>
              )}
              <button type="button" onClick={backToEmail} className="focus-ring min-h-11 w-full text-body text-text-muted underline sm:min-h-0">
                Use Another E-mail Address
              </button>
            </>
          ) : (
            <button type="button" onClick={signInInstead} className="focus-ring min-h-11 w-full text-body text-text-muted underline sm:min-h-0">
              Back
            </button>
          )}
        </form>
      )}

      {step.name === "password" && (!step.passwordSignIn || step.organisation.ssoOnly) && (
        <div className="space-y-3">
          <p className="text-body break-words">
            <strong>{step.organisation.name}</strong> signs in through its own page.
          </p>
          <a
            href={`${step.organisation.origin}/login`}
            className={authPrimaryLinkClass}
          >
            Continue on {hostOf(step.organisation.origin)}
          </a>
          <button type="button" onClick={backToEmail} className="focus-ring min-h-11 w-full text-body text-text-muted underline sm:min-h-0">
            Use Another E-mail Address
          </button>
        </div>
      )}

      {step.name === "password" && step.passwordSignIn && !step.organisation.ssoOnly && (
        <form onSubmit={submitPassword} className="space-y-4">
          <p className="text-body break-words">
            Signing in to <strong>{step.organisation.name}</strong>{" "}
            <span className="text-text-muted">({hostOf(step.organisation.origin)})</span> as{" "}
            <strong className="break-all">{step.email}</strong>.
          </p>
          <Input
            label="Password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            required
            autoFocus
          />
          <p className="text-meta text-text-muted" data-testid="sso-hint">
            Used your company&apos;s single sign-on before? Choose Sign In Another Way. If it has stopped and you have no password, use Forgot Password to set one.
          </p>
          <RememberCheckbox checked={remember} onChange={setRemember} />
          <Button type="submit" size="lg" className="w-full" disabled={busy}>
            {busy ? "Signing in…" : "Sign In"}
          </Button>
          <p className="flex flex-wrap justify-between gap-2 text-body">
            <a href={`${step.organisation.origin}/login`} className={authSecondaryLinkClass}>
              Sign In Another Way
            </a>
            <a href={`${step.organisation.origin}/forgot`} className={authSecondaryLinkClass}>
              Forgot Password?
            </a>
          </p>
          {step.organisations.length > 1 && (
            <button
              type="button"
              onClick={() => setStep({ name: "organisations", email: step.email, organisations: step.organisations, passwordSignIn: step.passwordSignIn })}
              className="focus-ring min-h-11 w-full text-body text-text-muted underline sm:min-h-0"
            >
              Choose Another Organisation
            </button>
          )}
          <button type="button" onClick={backToEmail} className="focus-ring min-h-11 w-full text-body text-text-muted underline sm:min-h-0">
            Use Another E-mail Address
          </button>
          <button type="button" onClick={createFromHere} className="focus-ring min-h-11 w-full text-body text-text-muted underline sm:min-h-0">
            Create Another Organisation
          </button>
        </form>
      )}
    </AuthCard>
  );
}
