import { connectDB } from "@/lib/db";
import { type ScopedDb, organisationOf, scopedForRequest } from "@/lib/db-scope";
import { passwordSignInFor } from "@/lib/password-sign-in";
import { providersFor } from "@/lib/oidc/providers";
import { getClientIp, verifyCredentials } from "@/lib/auth";
import {
  buildSessionCookie,
  checkProvenance,
  createSession,
  legacySessionCookies,
  readSessionCookie,
  resolveSession,
} from "@/lib/session";
import {
  isRateLimited,
  lockoutKey,
  recordFailedAttempt,
  sourceKey,
  withLockout,
} from "@/lib/rate-limit";
import { accessibleProjectIds } from "@/lib/grants";
import { notifyCredentialCreated } from "@/lib/security-mail";
import { markClientUsed } from "@/lib/oauth-clients";
import {
  randomToken,
  readFormBody,
  sha256,
  isValidRedirectUri,
  AUTH_CODE_TTL_SECONDS,
} from "@/lib/oauth";
import { IOAuthClient, IOAuthConsent, IUser } from "@/types";
import { APP_NAME } from "@/lib/brand";
import { NONCE_HEADER } from "@/lib/csp";
import { hostNotFound } from "@/lib/middleware";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CONSENT_TTL_SECONDS = 600; // 10 min to log in + pick projects
const CONSENTS_PER_WINDOW = 60;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface AuthParams {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  responseType: string;
  scope: string;
}

function readParamsFromQuery(sp: URLSearchParams): AuthParams {
  return {
    clientId: sp.get("client_id") || "",
    redirectUri: sp.get("redirect_uri") || "",
    state: sp.get("state") || "",
    codeChallenge: sp.get("code_challenge") || "",
    codeChallengeMethod: sp.get("code_challenge_method") || "",
    responseType: sp.get("response_type") || "",
    scope: sp.get("scope") || "mcp",
  };
}

function readParamsFromForm(form: FormData): AuthParams {
  return {
    clientId: String(form.get("client_id") || ""),
    redirectUri: String(form.get("redirect_uri") || ""),
    state: String(form.get("state") || ""),
    codeChallenge: String(form.get("code_challenge") || ""),
    codeChallengeMethod: String(form.get("code_challenge_method") || ""),
    responseType: String(form.get("response_type") || ""),
    scope: String(form.get("scope") || "mcp"),
  };
}

function inlineScript(source: string, nonce: string | null): string {
  return `<script${nonce ? ` nonce="${escapeHtml(nonce)}"` : ""}>${source}</script>`;
}

function htmlPage(body: string, status = 200, head = ""): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${head}<title>${APP_NAME} | Authorise</title><style>
      :root{color-scheme:dark;--bg:#141415;--card:#202023;--input:#26262a;--hover:#26262a;--border:rgba(237,237,237,.1);--text:#ededed;--muted:#a1a1a6;--primary:#60a5fa;--solid:#2563eb;--solid-hover:#1d4ed8;--on-solid:#ffffff;--danger:#f87171;--warning:#fbbf24}
      @media (prefers-color-scheme: light){:root{color-scheme:light;--bg:#fafafa;--card:#ffffff;--input:#f0f0f1;--hover:#ececee;--border:rgba(23,23,23,.12);--text:#171717;--muted:#525252;--primary:#1d4ed8;--danger:#b91c1c;--warning:#92400e}}
      body{font-family:Geist,ui-sans-serif,system-ui,sans-serif;font-size:14px;line-height:20px;background:var(--bg);color:var(--text);display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;padding:40px 16px;box-sizing:border-box;-webkit-font-smoothing:antialiased}
      .auth{width:100%;max-width:400px}
      .mark{display:block;width:40px;height:40px;margin:0 auto 24px}
      .card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:32px;box-sizing:border-box;overflow-wrap:anywhere}
      h1{font-size:24px;line-height:32px;font-weight:600;margin:0;text-align:center}.sub{color:var(--muted);margin:8px 0 24px;text-align:center}
      label[for]{display:block;font-weight:500;margin:16px 0 4px;color:var(--muted)}
      input[type=text],input[type=password]{width:100%;box-sizing:border-box;min-height:44px;padding:8px 12px;background:var(--input);border:1px solid var(--border);border-radius:8px;color:var(--text);font:inherit}
      button{width:100%;min-height:48px;margin-top:24px;padding:12px 24px;border:1px solid transparent;border-radius:8px;font:inherit;font-size:16px;line-height:24px;font-weight:500;cursor:pointer;transition:background-color .15s}
      .primary{background:var(--solid);color:var(--on-solid)}.primary:hover{background:var(--solid-hover)}
      .secondary{background:transparent;color:var(--text);border-color:var(--border)}.secondary:hover{background:var(--hover)}
      button:focus-visible,a:focus-visible,input:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
      /* Authorise is first in the markup so implicit submission (Enter) activates it rather
         than the destructive button; the visual order is restored here (BP-383 review). */
      .row{display:flex;flex-direction:row-reverse;gap:8px}
      .err{background:color-mix(in srgb,var(--danger) 10%,transparent);border:1px solid color-mix(in srgb,var(--danger) 40%,transparent);color:var(--text);padding:12px;border-radius:8px;margin-bottom:16px}
      .app{color:var(--text);font-weight:600}
      .mode{display:flex;align-items:center;gap:8px;min-height:44px;box-sizing:border-box;margin:8px 0;cursor:pointer;border:1px solid var(--border);border-radius:8px;padding:10px 12px}
      .mode:has(input:checked){border-color:var(--primary);background:color-mix(in srgb,var(--primary) 10%,transparent)}
      .projects{margin-top:8px;border:1px solid var(--border);border-radius:8px;padding:6px 12px;max-height:220px;overflow-y:auto}
      .projects[data-ignored=true]{opacity:.4}
      .proj{display:flex;align-items:center;gap:8px;padding:6px 0;cursor:pointer}
      @media (max-width: 639px){.proj{min-height:44px;box-sizing:border-box}}
      .projects[data-ignored=true] .proj{cursor:not-allowed}
      /* A disabled control dispatches no click and bubbles nothing, so without this the square
         itself, the thing a person aims at, is the one dead spot in the list (BP-383 review). */
      .projects[data-ignored=true] input{pointer-events:none}
      a{color:var(--primary)}
      .key{color:var(--muted);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:16px}
      .hint{color:var(--muted);font-size:12px;line-height:16px;margin:12px 0 0}
      .dest{background:var(--input);border:1px solid var(--border);border-radius:8px;padding:12px;margin:0 0 16px;font-size:12px;line-height:16px;color:var(--muted)}
      .dest b{display:block;color:var(--text);font-weight:600;margin-bottom:4px}
      .dest code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;line-height:20px;color:var(--text);word-break:break-all}
      .warn{background:color-mix(in srgb,var(--warning) 10%,transparent);border:1px solid color-mix(in srgb,var(--warning) 40%,transparent);color:var(--text);padding:12px;border-radius:8px;font-size:12px;line-height:16px;margin-bottom:16px}
      input[type=radio],input[type=checkbox]{accent-color:var(--solid)}
    </style></head><body><main class="auth" data-auth-card><img class="mark" src="/logo.svg" alt="${APP_NAME}" width="40" height="40"><div class="card">${body}</div></main></body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        // These pages carry a live consent ticket, the account's username, the list of every board
        // it can reach, and finally the authorization code. next.config.ts scopes no-store to
        // /api/*, so without this a shared cache is free to hand one person's ticket to the next
        // (BP-383 review).
        "cache-control": "private, no-store",
        vary: "Cookie",
      },
    }
  );
}

function errorPage(message: string, status = 400): Response {
  return htmlPage(`<h1>Authorisation error</h1><p class="sub">${escapeHtml(message)}</p>`, status);
}

function hiddenFields(p: AuthParams): string {
  return [
    ["client_id", p.clientId],
    ["redirect_uri", p.redirectUri],
    ["state", p.state],
    ["code_challenge", p.codeChallenge],
    ["code_challenge_method", p.codeChallengeMethod],
    ["response_type", p.responseType],
    ["scope", p.scope],
  ]
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${escapeHtml(v)}">`)
    .join("");
}

// The one fact that lets somebody notice they are on an attacker's authorization: the whole
// flow happens on the real domain with a real certificate, and the client name is free text
// the client chose for itself.
function provenance(clientName: string, redirectUri: string): string {
  const label = clientName ? escapeHtml(clientName) : "An application";
  return `
    <div class="dest">
      <b>Sends your authorisation to</b>
      <code>${escapeHtml(originOf(redirectUri))}</code>
    </div>
    <div class="warn">
      ${label} registered itself with this ${APP_NAME} instance. Nobody has reviewed it. Continue only if
      you started this yourself and recognise the address above.
    </div>`;
}

function originOf(redirectUri: string): string {
  try {
    return new URL(redirectUri).origin;
  } catch {
    return redirectUri;
  }
}

async function loginForm(db: ScopedDb, p: AuthParams, clientName: string, error?: string): Promise<Response> {
  const label = clientName ? escapeHtml(clientName) : "An application";
  if (!(await passwordSignInFor(db))) {
    // Signed in at the instance's own sign-in page, with a provider, and brought back here
    return htmlPage(`
    <h1>Sign in to ${APP_NAME}</h1>
    <p class="sub"><span class="app">${label}</span> wants to access your ${APP_NAME} account.</p>
    ${provenance(clientName, p.redirectUri)}
    <form method="get" action="/login">
      <input type="hidden" name="next" value="${escapeHtml(authorizeHref(p))}">
      <button class="primary" type="submit">Sign in to continue</button>
    </form>`);
  }
  return htmlPage(`
    <h1>Sign in to ${APP_NAME}</h1>
    <p class="sub"><span class="app">${label}</span> wants to access your ${APP_NAME} account.</p>
    ${provenance(clientName, p.redirectUri)}
    ${error ? `<div class="err">${escapeHtml(error)}</div>` : ""}
    <form method="post" action="/oauth/authorize">
      <input type="hidden" name="phase" value="login">
      ${hiddenFields(p)}
      <label for="u">Username</label>
      <input id="u" type="text" name="username" autocomplete="username" autofocus required>
      <label for="p">Password</label>
      <input id="p" type="password" name="password" autocomplete="current-password" required>
      <button class="primary" type="submit">Continue</button>
    </form>${
      // An account made through a provider has no password to type here (BP-840)
      (await providersFor(db)).length > 0
        ? `
    <form method="get" action="/login">
      <input type="hidden" name="next" value="${escapeHtml(authorizeHref(p))}">
      <button class="secondary" type="submit">Sign in with a provider instead</button>
    </form>`
        : ""
    }`);
}

// Picking "All projects" leaves the checkbox list standing, and a list you can still tick while it
// is being ignored reads as a broken control rather than an inactive one (BP-383).
const CONSENT_SCRIPT = `
  (function () {
    var form = document.getElementById("consent");
    if (!form) return;
    var all = form.querySelector('input[name="access"][value="all"]');
    var limited = form.querySelector('input[name="access"][value="limited"]');
    if (!all || !limited || limited.disabled) return;
    var list = document.getElementById("projects");
    var boxes = list ? list.querySelectorAll('input[name="projects"]') : [];
    function sync() {
      if (list) list.setAttribute("data-ignored", String(all.checked));
      Array.prototype.forEach.call(boxes, function (box) { box.disabled = all.checked; });
    }
    Array.prototype.forEach.call(form.querySelectorAll('input[name="access"]'), function (radio) {
      radio.addEventListener("change", sync);
    });
    // A disabled checkbox fires nothing, so the way back from "All projects" is a click anywhere on
    // the list it deactivated.
    if (list) list.addEventListener("click", function () {
      if (all.checked) { limited.checked = true; sync(); }
    });
    // Restoring a page from history reinstates the radios without firing "change", so a page that
    // ran sync() only at parse time came back with "All projects" picked and the list live again.
    window.addEventListener("pageshow", sync);
    sync();
  })();`;

function consentForm(
  ticket: string,
  clientName: string,
  redirectUri: string,
  projects: { _id: string; name: string; key: string }[],
  nonce: string | null,
  options: { signedInAs?: string; switchAccountHref?: string; error?: string } = {}
): Response {
  const label = clientName ? escapeHtml(clientName) : "An application";
  // With nothing to select, "Only selected projects" is a dead end — but the way out is not to
  // pre-tick the widest credential this account can issue. The choice stays unmade (BP-383 review).
  const empty = projects.length === 0;
  const rows = projects
    .map(
      (p) => `<label class="proj"><input type="checkbox" name="projects" value="${escapeHtml(p._id)}">
        <span>${escapeHtml(p.name)}</span><span class="key">${escapeHtml(p.key)}</span></label>`
    )
    .join("");
  const identity = options.signedInAs
    ? `<p class="hint">Signed in as <b>${escapeHtml(options.signedInAs)}</b>${
        options.switchAccountHref
          ? ` · <a href="${escapeHtml(options.switchAccountHref)}">use a different account</a>`
          : ""
      }</p>`
    : "";
  return htmlPage(`
    <h1>Grant access</h1>
    <p class="sub">Choose what <span class="app">${label}</span> may access.</p>
    ${provenance(clientName, redirectUri)}
    ${options.error ? `<div class="err">${escapeHtml(options.error)}</div>` : ""}
    <form id="consent" method="post" action="/oauth/authorize">
      <input type="hidden" name="phase" value="consent">
      <input type="hidden" name="ticket" value="${escapeHtml(ticket)}">
      <label class="mode"><input type="radio" name="access" value="limited"${
        empty ? " disabled" : " checked"
      }> Only selected projects</label>
      <label class="mode"><input type="radio" name="access" value="all"> All projects: full account access</label>
      <div class="projects" id="projects" data-ignored="${empty}">${
        rows || '<span class="key">No projects</span>'
      }</div>
      <p class="hint">${
        empty
          ? "This account can reach no boards, so a limited connection would have nothing in it."
          : "If you pick specific projects, this connection is limited to them (tasks, comments, sprints) and cannot perform admin actions."
      }</p>
      <div class="row">
        <button class="primary" type="submit" name="decision" value="allow">Authorise</button>
        <button class="secondary" type="submit" name="decision" value="deny">Deny</button>
      </div>
    </form>
    ${identity}
    ${inlineScript(CONSENT_SCRIPT, nonce)}`);
}

// The authorization has to leave this origin, and a form submission cannot: `form-action 'self'` is
// enforced across the redirect chain, so the 302 this used to answer with was blocked by the
// browser — the whole flow died at the Authorize button with a CSP error and no navigation
// (BP-383). A navigation the page performs itself is not a form submission, so no directive covers
// it. Both mechanisms are declared and they do not collide: the script runs during parsing, while
// the zero-second refresh cannot start its timer until the frame completes, so location.replace
// wins and cancels it — measured as exactly one request at the client. The link covers the case
// where neither ran.
function returnToClient(
  target: string,
  clientName: string,
  nonce: string | null,
  headline = "Authorised"
): Response {
  // Checked when the row was written, and checked again here, at the point where
  // location.replace would run a `javascript:` URI in this origin rather than ignore it the way
  // a Location header does. A check at write time goes stale; this one cannot.
  if (!isValidRedirectUri(target)) {
    return errorPage("This client's redirect address is not a web address.");
  }

  const href = escapeHtml(target);
  const label = clientName ? escapeHtml(clientName) : "the application";
  return htmlPage(
    `<h1>${headline}</h1>
    <p class="sub">Returning you to ${label}…</p>
    <p class="hint"><a id="return" href="${href}">Continue</a> if nothing happens.</p>
    ${inlineScript('location.replace(document.getElementById("return").href);', nonce)}`,
    200,
    `<meta http-equiv="refresh" content="0;url=${href}">`
  );
}

async function validateClientAndRedirect(db: ScopedDb, p: AuthParams): Promise<IOAuthClient | null> {
  if (!p.clientId || !p.redirectUri) return null;
  // Registration's rule, applied again to what registration stored. Rows written before BP-302
  // accepted http on any host and nothing purged them — and the consent page now hands the code to
  // the client by navigating there itself, where a `javascript:` URI would run in THIS origin
  // rather than being ignored the way a Location header is (BP-383 review).
  if (!isValidRedirectUri(p.redirectUri)) return null;
  const client = await db.OAuthClient.findOne({ clientId: p.clientId });
  if (!client) return null;
  if (!client.redirectUris.includes(p.redirectUri)) return null;
  return client;
}

async function accessibleProjects(db: ScopedDb, user: IUser): Promise<{ _id: string; name: string; key: string }[]> {
  const accessible = await accessibleProjectIds(db, user);
  const filter = accessible === null ? {} : { _id: { $in: accessible } };
  const projects = await db.Project.find(filter).select("_id name key").sort({ key: 1 }).lean();
  return projects.map((p) => ({ _id: String(p._id), name: p.name as string, key: p.key as string }));
}

// Only the browser session counts here. A Bearer token belongs to an application, and an
// application must not be able to authorize itself a second credential.
async function browserSession(req: Request): Promise<{ sessionId: string; userId: string } | null> {
  const token = readSessionCookie(req.headers.get("cookie"));
  if (!token) return null;
  const session = await resolveSession(token);
  if (!session) return null;
  return { sessionId: String(session.sessionId), userId: String(session.userId) };
}

// Keyed on the account and nothing else. An address is the wrong dimension twice over: with no
// proxy hop configured getClientIp returns null for everybody, which is one bucket for the whole
// instance — and behind a proxy it is one bucket per NAT, so a single caller can shut the consent
// screen for every colleague sharing the egress. The account is in hand here; use it.
function consentKey(userId: string): string {
  return sourceKey(`user:${userId}`, "oauth_consent");
}

async function issueTicket(db: ScopedDb, p: AuthParams, user: IUser, sessionId: string): Promise<string> {
  const ticket = randomToken("cpct_");
  await db.OAuthConsent.create({
    ticketHash: sha256(ticket),
    clientId: p.clientId,
    user: user._id,
    session: sessionId,
    redirectUri: p.redirectUri,
    codeChallenge: p.codeChallenge,
    state: p.state,
    scope: p.scope,
    expiresAt: new Date(Date.now() + CONSENT_TTL_SECONDS * 1000),
  });
  return ticket;
}

// A consent row holds everything the authorization started with except response_type and
// code_challenge_method, of which this endpoint accepts exactly one value each.
function paramsOfConsent(consent: IOAuthConsent): AuthParams {
  return {
    clientId: consent.clientId,
    redirectUri: consent.redirectUri,
    state: consent.state,
    codeChallenge: consent.codeChallenge,
    codeChallengeMethod: "S256",
    responseType: "code",
    scope: consent.scope,
  };
}

function authorizeHref(p: AuthParams, extra: Record<string, string> = {}): string {
  const sp = new URLSearchParams({
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    code_challenge: p.codeChallenge,
    code_challenge_method: p.codeChallengeMethod,
    response_type: p.responseType,
    scope: p.scope,
    ...extra,
  });
  if (p.state) sp.set("state", p.state);
  return `/oauth/authorize?${sp.toString()}`;
}

// `prompt=login` is how OpenID Connect says "ask again anyway", and it is what the consent screen's
// own "use a different account" link comes back with.
function switchAccountHref(p: AuthParams): string {
  return authorizeHref(p, { prompt: "login" });
}

export async function GET(req: Request) {
  const db = await scopedForRequest(req);
  if (!db) return hostNotFound();
  await connectDB();
  const query = new URL(req.url).searchParams;
  const p = readParamsFromQuery(query);

  const client = await validateClientAndRedirect(db, p);
  if (!client) return errorPage("Unknown client or unregistered redirect_uri.");
  if (p.responseType !== "code") return errorPage("Unsupported response_type (only 'code').");
  if (!p.codeChallenge || p.codeChallengeMethod !== "S256") {
    return errorPage("PKCE required: code_challenge with code_challenge_method=S256.");
  }

  // Signing in again while a session cookie is sitting right there is a password prompt that
  // proves nothing the cookie has not already proven (BP-383). The consent screen still stands:
  // what is being asked for is the grant, not the identity.
  if (query.get("prompt") !== "login") {
    const session = await browserSession(req);
    const found = session ? await db.User.findById(session.userId) : null;
    const user = found && !found.deactivatedAt ? found : null;
    if (session && user) {
      // A GET that writes a row is a GET that can be looped. It is keyed on the account rather
      // than the address: getClientIp returns null unless a proxy hop is configured, so an
      // address key would be one bucket for the whole instance, and a single caller could hold
      // the consent screen shut for everybody (BP-383 review).
      if (await isRateLimited(consentKey(session.userId), CONSENTS_PER_WINDOW)) {
        return errorPage("Too many authorisation attempts on this account. Try again later.", 429);
      }
      await recordFailedAttempt(consentKey(session.userId));

      return consentForm(
        await issueTicket(db, p, user, session.sessionId),
        client.clientName,
        p.redirectUri,
        await accessibleProjects(db, user),
        req.headers.get(NONCE_HEADER),
        { signedInAs: user.username, switchAccountHref: switchAccountHref(p) }
      );
    }
  }

  return loginForm(db, p, client.clientName);
}

export async function POST(req: Request) {
  const db = await scopedForRequest(req);
  if (!db) return hostNotFound();
  // What this closes is CSRF from somebody's browser: a page on another origin auto-submitting this
  // form, where the victim's cookies ride along and `Sec-Fetch-Site` is a forbidden header the page
  // cannot forge. The login route has refused that for a while; this endpoint verifies a credential
  // and grants a consent, and did not.
  //
  // What it does NOT close, despite reaching the same throttle counters as the login route under the
  // same keys: a script spending somebody else's lockout budget. A script sets `Sec-Fetch-Site`
  // itself, so the refusal costs it one header — the same reasoning /oauth/register already records
  // about its own guard. The aimable lockout is answered in rate-limit.ts, by giving it an exit.
  //
  // The consent and login forms are served by the GET above, from this instance's own origin, so a
  // genuine submission is same-origin — verified in a real browser across all three entry paths.
  // The cross-site step of the flow is that initial GET, which checkProvenance ignores because it
  // only inspects mutating methods.
  if (!checkProvenance(req).ok) {
    // 403, matching provenanceRefusal everywhere else: a 400 here is indistinguishable from
    // "Unknown client" and "PKCE required", which makes cross-site attempts unalertable in an
    // access log.
    return errorPage(
      "This form was submitted from another site, so it was refused. Start again from this instance.",
      403
    );
  }

  await connectDB();
  const form = await readFormBody(req);
  if (!form) return errorPage("This form was submitted with a body that is not a form.");
  const phase = String(form.get("phase") || "login");

  if (phase === "consent") {
    return handleConsent(db, req, form);
  }

  // --- Login phase ---
  const p = readParamsFromForm(form);
  const client = await validateClientAndRedirect(db, p);
  if (!client) return errorPage("Unknown client or unregistered redirect_uri.");
  if (p.responseType !== "code") return errorPage("Unsupported response_type (only 'code').");
  if (!p.codeChallenge || p.codeChallengeMethod !== "S256") {
    return errorPage("PKCE required: code_challenge with code_challenge_method=S256.");
  }

  if (!(await passwordSignInFor(db))) return loginForm(db, p, client.clientName);
  const username = String(form.get("username") || "");
  const password = String(form.get("password") || "");
  const clientIp = getClientIp(req);
  const { lockedOut, result: user } = await withLockout(
    lockoutKey(db.organisation, clientIp ?? "-", username),
    () => verifyCredentials(db, username, password),
    clientIp ? sourceKey(clientIp) : undefined
  );
  if (lockedOut) {
    return loginForm(db, p, client.clientName, "Too many failed attempts. Try again later.");
  }
  if (!user) return loginForm(db, p, client.clientName, "Invalid username or password.");

  // Post/Redirect/Get. The consent page must not be a POST result: no-store keeps it out of the
  // back/forward cache, so Back re-fetches — and re-fetching a POST replays the password from the
  // browser's own buffer, handing the next person at a shared machine a fresh consent screen on
  // this account. A GET entry has nothing to replay, and it is the path that mints a
  // session-bound ticket, so no ticket is unbound any more (BP-383 review).
  const session = await createSession({
    userId: user._id,
    organisation: organisationOf(user),
    userAgent: req.headers.get("user-agent"),
    ip: clientIp,
  });
  // Headers, not an object literal: a second `set-cookie` key would collapse into the first, and
  // this has to clear the cookie under the name this instance is not using, exactly as
  // /api/auth/login does.
  const headers = new Headers({
    location: authorizeHref(p),
    "cache-control": "private, no-store",
  });
  headers.append("set-cookie", buildSessionCookie(session.token, session.absoluteExpiresAt, req));
  for (const stale of legacySessionCookies(req)) headers.append("set-cookie", stale);
  return new Response(null, { status: 303, headers });
}

async function handleConsent(db: ScopedDb, req: Request, form: FormData): Promise<Response> {
  const nonce = req.headers.get(NONCE_HEADER);
  const ticket = String(form.get("ticket") || "");
  // Only "all" is the wide grant. Absent, misspelt, or anything a hand-built form put there is the
  // narrow one: an authorization decision must not fail open on a value nobody recognises.
  const wide = String(form.get("access") || "") === "all";
  const selected = form.getAll("projects").map((v) => String(v));

  const consent = await db.OAuthConsent.findOne({ ticketHash: sha256(ticket) });
  if (!consent || consent.expiresAt.getTime() < Date.now()) {
    return errorPage("Your session expired. Please start the authorisation again.");
  }

  // The ticket is the whole authority here, and it is minted on a GET and rendered into a page a
  // browser will restore from history. Whoever redeems it must be the session it was issued to —
  // unconditionally, so a row that carries no session (one written before this rule) is refused
  // rather than waved through.
  const holder = await browserSession(req);
  if (!consent.session || !holder || holder.sessionId !== String(consent.session)) {
    await db.OAuthConsent.deleteOne({ _id: consent._id });
    return errorPage("This authorisation belongs to a different sign-in. Start it again.", 403);
  }

  const client = await db.OAuthClient.findOne({ clientId: consent.clientId });
  if (!client || !client.redirectUris.includes(consent.redirectUri)) {
    await db.OAuthConsent.deleteOne({ _id: consent._id });
    return errorPage("Client is no longer valid.");
  }

  const user = await db.User.findById(consent.user);
  if (!user) {
    await db.OAuthConsent.deleteOne({ _id: consent._id });
    return errorPage("Account no longer exists.");
  }

  // RFC 6749 §4.1.2.1: refusing is an answer the client is owed, not a dead end in the browser.
  // Only an explicit allow grants, for the same reason only an explicit "all" widens.
  if (String(form.get("decision") || "") !== "allow") {
    const refused = await db.OAuthConsent.deleteOne({ _id: consent._id });
    if (refused?.deletedCount !== 1) {
      return errorPage("This authorisation was already completed. Start it again.");
    }
    const denied = new URL(consent.redirectUri);
    denied.searchParams.set("error", "access_denied");
    if (consent.state) denied.searchParams.set("state", consent.state);
    return returnToClient(denied.toString(), client.clientName, nonce, "Not authorised");
  }

  let allowedProjects: string[] = [];
  let scopeLabel = "every board this account can reach";
  if (!wide) {
    const accessible = await accessibleProjects(db, user);
    const accessibleIds = new Set(accessible.map((p) => p._id));
    allowedProjects = [...new Set(selected)].filter((id) => accessibleIds.has(id));
    scopeLabel = accessible
      .filter((p) => allowedProjects.includes(p._id))
      .map((p) => p.key)
      .join(", ");
    if (allowedProjects.length === 0) {
      // This branch re-renders without consuming the ticket, and costs more than the GET that
      // issued it, so it answers to the same budget.
      await recordFailedAttempt(consentKey(String(consent.user)));
      return consentForm(ticket, client.clientName, consent.redirectUri, accessible, nonce, {
        signedInAs: user.username,
        switchAccountHref: switchAccountHref(paramsOfConsent(consent)),
        error: accessible.length
          ? "Select at least one project, or choose “All projects”."
          : "This account can reach no boards, so full account access is the only connection available.",
      });
    }
  }

  // The delete is the claim, not a tidy-up: two submissions of one ticket that interleave between
  // the read above and here would otherwise mint two independently redeemable codes.
  const claimed = await db.OAuthConsent.deleteOne({ _id: consent._id });
  if (claimed?.deletedCount !== 1) {
    return errorPage("This authorisation was already completed. Start it again.");
  }

  // Before the code exists, and not swallowed: a client left unapproved is one the TTL or a flood
  // removes later, and every token issued to it would die with it (BP-1030). Nothing is granted
  // yet, so failing here costs the person one more click.
  if (!(await markClientUsed(db, consent.clientId))) return errorPage("Client is no longer valid.");

  const code = randomToken("cpac_");
  await db.OAuthCode.create({
    codeHash: sha256(code),
    clientId: consent.clientId,
    user: user._id,
    redirectUri: consent.redirectUri,
    codeChallenge: consent.codeChallenge,
    scope: consent.scope,
    allowedProjects,
    expiresAt: new Date(Date.now() + AUTH_CODE_TTL_SECONDS * 1000),
  });

  // The grant outlives this browser window, so it is worth a line in an inbox the account holder
  // reads even when the authorization happened somewhere they were not looking.
  void notifyCredentialCreated({
    organisation: db.organisation,
    email: user.email,
    username: user.username,
    kind: "oauth",
    name: client.clientName,
    scope: scopeLabel,
  });

  const url = new URL(consent.redirectUri);
  url.searchParams.set("code", code);
  if (consent.state) url.searchParams.set("state", consent.state);

  return returnToClient(url.toString(), client.clientName, nonce);
}
