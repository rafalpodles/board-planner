export const FEATURE_KEYS = [
  "ai.pm_agent",
  "ai.task_generation",
  "ai.byok",
  "ai.managed",
  "ai.release_notes",
  "ai.digest",
  "ai.triage",
  "ai.duplicates",
  "integrations.coda",
  "integrations.jira",
  "workers.multiple",
  "identity.sso",
  "reports.insights",
  "email.smtp",
  "roles.custom",
] as const;

export type FeatureKey = (typeof FEATURE_KEYS)[number];

export type Plan = "free" | "pro";

// A plan is a named set of keys and nothing else — "pro" grants every feature that exists.
export const PRO_FEATURES: readonly FeatureKey[] = FEATURE_KEYS;

// Reused by the licence slice: an expired key still works for this long before `can()` turns it off.
export const ENTITLEMENT_GRACE_MS = 14 * 24 * 60 * 60 * 1000;

export interface EntitlementGate {
  entitlements: {
    plan: Plan;
    features: string[];
    expiresAt?: Date | null;
    trial?: boolean;
    subscription?: "renewing" | "ending";
  };
}

export function can(organisation: EntitlementGate, feature: FeatureKey): boolean {
  const { entitlements } = organisation;

  const grace = entitlements.trial || entitlements.subscription === "ending" ? 0 : ENTITLEMENT_GRACE_MS;
  if (entitlements.expiresAt && Date.now() > entitlements.expiresAt.getTime() + grace) {
    return false;
  }

  const granted: readonly string[] =
    entitlements.plan === "pro" ? PRO_FEATURES : entitlements.features;
  return granted.includes(feature);
}
