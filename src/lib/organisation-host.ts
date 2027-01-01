import { Types } from "mongoose";
import { connectDB } from "./db";
import { DEFAULT_ORGANISATION_ID } from "./organisation-field";
import { trustedProxyHops } from "./client-ip";
import { Organisation } from "@/models/organisation";
import { selfOrigin } from "./session";
import type { ScopedDb } from "./db-scope";

export const RESERVED_SLUGS = [
  "abuse",
  "account",
  "accounts",
  "admin",
  "api",
  "app",
  "assets",
  "auth",
  "autoconfig",
  "autodiscover",
  "billing",
  "board-planner",
  "boardplanner",
  "cdn",
  "console",
  "dashboard",
  "dev",
  "docs",
  "help",
  "login",
  "mail",
  "mta-sts",
  "platform",
  "postmaster",
  "relay",
  "security",
  "signup",
  "smtp",
  "sso",
  "staging",
  "static",
  "status",
  "support",
  "webmail",
  "www",
];

// Refused to new organisations only. The platform does not answer on them, so one that already holds such a name keeps its address
export const WITHHELD_SLUGS = [
  "agents",
  "blog",
  "checkout",
  "contact",
  "download",
  "downloads",
  "email",
  "hostmaster",
  "imap",
  "invoices",
  "legal",
  "licence",
  "license",
  "mcp",
  "no-reply",
  "noreply",
  "oauth",
  "pay",
  "payments",
  "pricing",
  "register",
  "sign-in",
  "sign-up",
  "signin",
  "webhooks",
  "webmaster",
  "workers",
];

export const slugIsReserved = (slug: string): boolean => RESERVED_SLUGS.includes(slug) || WITHHELD_SLUGS.includes(slug);

export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;

export const isSlug = (label: string): boolean => SLUG_PATTERN.test(label) && label.slice(2, 4) !== "--";

export const SLUG_CACHE_LIMIT = 1_000;

function remember<V>(cache: Map<string, V>, key: string, value: V): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > SLUG_CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
}

const DOMAIN_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function organisationDomain(): string | null {
  const value = process.env.ORGANISATION_DOMAIN?.trim().toLowerCase();
  return value ? value : null;
}

// The host the default organisation keeps when organisations move to subdomains: production stays where its people are
export function defaultOrganisationHost(): string | null {
  const value = process.env.ORGANISATION_DEFAULT_HOST?.trim().toLowerCase();
  return value ? value : null;
}

const hostName = (host: string | null) => (host ?? "").trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");

function relayHostName(): string | null {
  try {
    return process.env.OIDC_RELAY_ORIGIN ? new URL(process.env.OIDC_RELAY_ORIGIN).hostname : null;
  } catch {
    return null;
  }
}

export function assertOrganisationDomainConfig(): void {
  const domain = organisationDomain();
  if (domain !== null && !DOMAIN_PATTERN.test(domain)) {
    throw new Error(
      `ORGANISATION_DOMAIN must be a bare domain such as board-planner.com, with no scheme, port or path; got "${process.env.ORGANISATION_DOMAIN}"`
    );
  }
  const defaultHost = defaultOrganisationHost();
  if (defaultHost !== null) {
    if (domain === null) throw new Error("ORGANISATION_DEFAULT_HOST needs ORGANISATION_DOMAIN: without it every host is the default organisation's");
    const label = defaultHost.endsWith(`.${domain}`) ? defaultHost.slice(0, -domain.length - 1) : null;
    // A label an organisation could take as its slug would make that organisation unreachable
    const relayHost = relayHostName();
    // The relay's host, and login. which will carry it, are the platform's; an organisation must not take them over
    if (!DOMAIN_PATTERN.test(defaultHost) || defaultHost === domain || defaultHost === relayHost || label === "login" || (label !== null && !RESERVED_SLUGS.includes(label))) {
      throw new Error(
        `ORGANISATION_DEFAULT_HOST must be a host outside ORGANISATION_DOMAIN, or one of its reserved names such as app.${domain}, and not login. or the OIDC relay's; got "${process.env.ORGANISATION_DEFAULT_HOST}"`
      );
    }
  }
  const relayHost = relayHostName();
  if (domain !== null && relayHost !== null && relayHost.endsWith(`.${domain}`) && !RESERVED_SLUGS.includes(relayHost.slice(0, -domain.length - 1))) {
    throw new Error(`OIDC_RELAY_ORIGIN on ORGANISATION_DOMAIN must use one of its reserved names, such as login.${domain}, or an organisation could take it`);
  }
  // With no proxy hops every anonymous caller shares one throttle bucket, which one organisation could empty for all
  if (domain !== null && trustedProxyHops() === 0) {
    throw new Error("ORGANISATION_DOMAIN needs TRUSTED_PROXY_HOPS set to the proxies in front of the app: at 0 one organisation's failed sign-ins throttle every organisation");
  }
  if (domain !== null && process.env.OIDC_ADMIN_GROUP?.trim()) {
    throw new Error(
      "OIDC_ADMIN_GROUP cannot be set with ORGANISATION_DOMAIN: one identity provider's group would make its members administrators of every organisation on the instance"
    );
  }
}

export type HostKind = { kind: "organisation"; slug: string } | { kind: "platform" } | { kind: "unknown" };

export function classifyHost(host: string | null, domain: string): HostKind {
  const name = hostName(host);
  if (name === domain) return { kind: "platform" };
  if (!name.endsWith(`.${domain}`)) return { kind: "unknown" };
  const label = name.slice(0, -domain.length - 1);
  if (RESERVED_SLUGS.includes(label)) return { kind: "platform" };
  return isSlug(label) ? { kind: "organisation", slug: label } : { kind: "unknown" };
}

const SLUG_CACHE_MS = 30_000;
type SlugAnswer = { organisation: Types.ObjectId; suspended: boolean } | null;
const slugCache = new Map<string, { answer: SlugAnswer; at: number }>();

async function organisationWithSlug(slug: string): Promise<SlugAnswer> {
  const cached = slugCache.get(slug);
  if (cached && Date.now() - cached.at < SLUG_CACHE_MS) return cached.answer;
  await connectDB();
  const found = await Organisation.findOne({ slug }).select("_id suspendedAt deletedAt").lean();
  const answer = found && !found.deletedAt ? { organisation: found._id, suspended: !!found.suspendedAt } : null;
  remember(slugCache, slug, { answer, at: Date.now() });
  return answer;
}

const slugOfOrganisationCache = new Map<string, { slug: string | null; at: number }>();

async function slugOfOrganisation(organisation: Types.ObjectId): Promise<string | null> {
  const key = organisation.toHexString();
  const cached = slugOfOrganisationCache.get(key);
  if (cached && Date.now() - cached.at < SLUG_CACHE_MS) return cached.slug;
  await connectDB();
  const found = await Organisation.findById(organisation).select("slug deletedAt").lean();
  const slug = found && !found.deletedAt ? (found.slug ?? null) : null;
  remember(slugOfOrganisationCache, key, { slug, at: Date.now() });
  return slug;
}

export function forgetOrganisationSlugs(): void {
  slugCache.clear();
  slugOfOrganisationCache.clear();
}

export async function organisationOrigin(organisation: Types.ObjectId): Promise<string | null> {
  const domain = organisationDomain();
  if (!domain) return selfOrigin();
  const defaultHost = defaultOrganisationHost();
  if (defaultHost && organisation.equals(DEFAULT_ORGANISATION_ID)) return `${platformScheme(domain)}//${defaultHost}${platformPort(domain)}`;
  const slug = await slugOfOrganisation(organisation);
  if (!slug) return null;
  const host = `${slug}.${domain}`;
  const routesBack = classifyHost(host, domain);
  if (routesBack.kind !== "organisation" || routesBack.slug !== slug) return null;
  return `${platformScheme(domain)}//${host}${platformPort(domain)}`;
}

function platformUrl(domain: string): URL | null {
  const platform = selfOrigin();
  if (!platform) return null;
  const url = new URL(platform);
  return url.hostname === domain || url.hostname.endsWith(`.${domain}`) ? url : null;
}

const platformScheme = (domain: string) => platformUrl(domain)?.protocol ?? "https:";
const platformPort = (domain: string) => {
  const port = platformUrl(domain)?.port;
  return port ? `:${port}` : "";
};

export function originOfHost(host: string | null): string | null {
  const domain = organisationDomain();
  if (!domain) return selfOrigin();
  const name = hostName(host);
  if (name !== defaultOrganisationHost() && classifyHost(name, domain).kind === "unknown") return selfOrigin();
  return `${platformScheme(domain)}//${name}${platformPort(domain)}`;
}

export const originFor = (db: ScopedDb): Promise<string | null> => organisationOrigin(db.organisation);

export function platformSignInOrigin(): string | null {
  const domain = organisationDomain();
  return domain ? `${platformScheme(domain)}//login.${domain}${platformPort(domain)}` : null;
}

export type RequestOrganisation =
  | { kind: "organisation"; organisation: Types.ObjectId }
  | { kind: "suspended"; organisation: Types.ObjectId }
  | { kind: "platform" }
  | { kind: "none" };

export function isPlatformHost(host: string | null): boolean {
  const domain = organisationDomain();
  if (!domain) return false;
  const defaultHost = defaultOrganisationHost();
  if (defaultHost && hostName(host) === defaultHost) return false;
  return classifyHost(host, domain).kind === "platform";
}

export async function organisationOfRequest(request: Request): Promise<RequestOrganisation> {
  const domain = organisationDomain();
  if (!domain) return { kind: "organisation", organisation: DEFAULT_ORGANISATION_ID };
  const defaultHost = defaultOrganisationHost();
  if (defaultHost && hostName(request.headers.get("host")) === defaultHost) {
    return { kind: "organisation", organisation: DEFAULT_ORGANISATION_ID };
  }
  const host = classifyHost(request.headers.get("host"), domain);
  if (host.kind === "platform") return { kind: "platform" };
  if (host.kind === "unknown") return { kind: "none" };
  const found = await organisationWithSlug(host.slug);
  if (!found) return { kind: "none" };
  return { kind: found.suspended ? "suspended" : "organisation", organisation: found.organisation };
}
