"use client";

import { useEffect, useState } from "react";
import { OrganisationSuspended } from "@/components/OrganisationSuspended";
import { NotFoundExperience } from "@/components/not-found/NotFoundExperience";
import { ORGANISATION_SUSPENDED_HEADER } from "@/lib/organisation-limit-header";
import { AuthCard, authPrimaryLinkClass } from "@/components/auth/AuthCard";

type HostState = { kind: "organisation" } | { kind: "suspended" } | { kind: "none" | "platform"; signIn: string | null };

function NoOrganisationHere({ kind, signIn }: { kind: "none" | "platform"; signIn: string | null }) {
  if (kind === "none") return <NotFoundExperience kind="organisation" standalone signIn={signIn} />;
  return (
    <AuthCard
      testId="no-organisation-here"
      title="Sign in from the front page"
      lead="This address signs you in to any organisation: start with your e-mail address."
    >
      <a href="/?switch" className={authPrimaryLinkClass}>
        Sign in with your e-mail address
      </a>
    </AuthCard>
  );
}

export function OrganisationHostGate({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<HostState>({ kind: "organisation" });

  useEffect(() => {
    let live = true;
    fetch("/api/auth/instance")
      .then(async (response) => {
        if (!live) return;
        if (response.status === 503 && response.headers.get(ORGANISATION_SUSPENDED_HEADER)) return setState({ kind: "suspended" });
        if (response.status !== 404) return;
        const body = await response.json().catch(() => null);
        if (live && (body?.host === "none" || body?.host === "platform")) setState({ kind: body.host, signIn: body.signIn ?? null });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  if (state.kind === "suspended") return <OrganisationSuspended />;
  if (state.kind === "none" || state.kind === "platform") return <NoOrganisationHere kind={state.kind} signIn={state.signIn} />;
  return <>{children}</>;
}
