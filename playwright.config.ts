import { defineConfig, devices } from "@playwright/test";
import { BOOTSTRAP_TOKEN, E2E_ENCRYPTION_KEY, E2E_MONGODB_URI } from "./e2e/seed";
import { devOnlyAddress } from "./e2e/dev-only";
import { GROUPS, WEBKIT_SPECS } from "./e2e/groups";
import { E2E_LICENCE_PUBLIC_KEY, E2E_LICENCE_PULL_KEY, E2E_PLATFORM_REQUEST_KEY } from "./e2e/licence-key";

// 3987, not the usual 3456: a developer's own dev server and other agents share this machine
const PORT = Number(process.env.E2E_PORT ?? 3987);
export const BASE_URL = `http://localhost:${PORT}`;

// The PM agent's model, replaced by a local script. Its own port so the dev server's is free.
const PM_STUB_PORT = Number(process.env.PM_STUB_PORT ?? PORT + 1);
export const PM_STUB_URL = `http://localhost:${PM_STUB_PORT}`;

// AI task generation goes through OpenRouter too, so the same stand-in answers it (it tells the two
// apart by the JSON mode AI Assist asks for), and E2E_PORT+2 is free.
//
// A run owns E2E_PORT through E2E_PORT+9, and every stub derives from that one number so setting
// it reserves the whole block. Giving each stub a default of its own is what makes two operators
// following the same "pick two adjacent numbers" habit collide on a port neither of them typed.

// outbound-delivery.spec.ts verifies a received delivery against it (BP-408)
export const WEBHOOK_SECRET = "e2e-webhook-signing-secret";

// A webhook endpoint on this machine, in its own process: deliveries are sent after the request
// that caused them has answered. Reachable only because `E2E=1` below widens WEBHOOK_DESTINATION.
const WEBHOOK_RECEIVER_PORT = Number(process.env.WEBHOOK_RECEIVER_PORT ?? PORT + 3);
const webhookReceiverUrl = `http://127.0.0.1:${WEBHOOK_RECEIVER_PORT}`;
export const WEBHOOK_RECEIVER_URL = devOnlyAddress("A webhook to this machine", webhookReceiverUrl);

// A mail server on this machine, in its own process for the same reason as the webhook receiver:
// the notification mail is handed over after the request that caused it has already answered. Two
// ports — SMTP for nodemailer, HTTP for the spec that reads what arrived. They end a run's block
// at E2E_PORT+8, and the GitHub stub below takes +9 — so a run now uses the whole block the
// `30000 + N * 10` spacing allows, with nothing spare. Ten apart is still correct and is now exact.
const SMTP_STUB_PORT = Number(process.env.SMTP_STUB_PORT ?? PORT + 7);
const SMTP_STUB_CONTROL_PORT = Number(process.env.SMTP_STUB_CONTROL_PORT ?? PORT + 8);
export const SMTP_STUB_CONTROL_URL = `http://127.0.0.1:${SMTP_STUB_CONTROL_PORT}`;
// What the app is told its mail server is. Exported so a spec can assert the configured branch of
// the mail screen against it, rather than reading an env var the runner process does not have —
// these are set on the dev server below, not on this one. The dev server's environment is built
// from this object rather than from literals beside it, so a spec asserting "Server 127.0.0.1:3994"
// cannot go on passing against a server told something else.
export const SMTP_STUB_HOST = "127.0.0.1";
export const MAIL_SERVER = {
  host: SMTP_STUB_HOST,
  port: SMTP_STUB_PORT,
  user: "e2e",
  from: "Board Planner <noreply@board-planner.test>",
};

// GitHub's REST API, replaced the same way the two model stubs are, so a pull-request sync runs
// end to end for the first time (BP-443). One port: the spec steers it through the same one it
// serves on, since nothing here is fire-and-forget — the sync answers when it is done.
const GITHUB_STUB_PORT = Number(process.env.GITHUB_STUB_PORT ?? PORT + 9);
const githubStubUrl = `http://127.0.0.1:${GITHUB_STUB_PORT}`;
export const GITHUB_STUB_URL = devOnlyAddress("A GitHub on this machine", githubStubUrl);

// MongoDB, through a proxy the suite can cut (e2e/mongo-proxy.mjs). The dev server is pointed at
// the proxy rather than at the database, so a test can take the database away and give it back
// without stopping a mongod other sessions share; seed() keeps talking to the database directly.
const MONGO_PROXY_PORT = Number(process.env.MONGO_PROXY_PORT ?? PORT + 4);
const MONGO_PROXY_CONTROL_PORT = Number(process.env.MONGO_PROXY_CONTROL_PORT ?? PORT + 5);
export const MONGO_PROXY_CONTROL_URL = `http://127.0.0.1:${MONGO_PROXY_CONTROL_PORT}`;

// An external MCP server the PM connects out to, so a spec can drive a real catalogue of tools
// rather than a fixture of one (BP-569).
const MCP_SERVER_STUB_PORT = Number(process.env.MCP_SERVER_STUB_PORT ?? PORT + 6);
const mcpServerStubUrl = `http://127.0.0.1:${MCP_SERVER_STUB_PORT}`;
export const MCP_SERVER_STUB_URL = devOnlyAddress("An MCP server on this machine", mcpServerStubUrl);

// A second full app server, `TRUSTED_PROXY_HOPS` nonzero instead of pinned at 0, so
// proxied-login-throttle.spec.ts can exercise the branch the suite-wide pin otherwise makes
// unreachable (BP-409) without weakening that pin for anything else. The `PORT + 0..9` block above
// is full (see the note at PORT+7), so this deliberately does not live in it — +10000 puts it far
// outside any neighbouring task's own `30000 + N * 10` block instead of trying to fit one more
// port into an already-exact spacing. `E2E_PROXIED_PORT` overrides it if that were ever to collide.
const PROXIED_PORT = Number(process.env.E2E_PROXIED_PORT ?? PORT + 10000);
export const PROXIED_BASE_URL = `http://localhost:${PROXIED_PORT}`;
// Opt-in rather than on for every run: a second Turbopack cold start is real minutes, paid only by
// the job that needs it. CI sets this for the `people` job; running the spec file alone without it
// is what the file's own test.skip() at the top is for.
export const RUN_PROXIED_SERVER = process.env.E2E_PROXIED_SERVER === "1";

// A third, with PASSWORD_SIGN_IN=off (BP-830), for password-sign-in-off.spec.ts. Opt-in for the
// same reason as the proxied server, and outside the PORT + 0..9 block for the same reason.
const PASSWORDLESS_PORT = Number(process.env.E2E_PASSWORDLESS_PORT ?? PORT + 10004);
export const PASSWORDLESS_BASE_URL = `http://localhost:${PASSWORDLESS_PORT}`;
export const RUN_PASSWORDLESS_SERVER = process.env.E2E_PASSWORDLESS_SERVER === "1";
// The same server under a second name, as the OIDC relay (BP-851): providers return there and are
// forwarded to PASSWORDLESS_BASE_URL, so every provider sign-in on this server crosses the relay
export const PASSWORDLESS_RELAY_ORIGIN = `http://127.0.0.1:${PASSWORDLESS_PORT}`;

// A fourth, with ORGANISATION_DOMAIN set (BP-670): organisations on <slug>.organisations.localhost, which
// Chromium resolves to loopback by itself. Opt-in like the two above, in the people job.
export const ORGANISATIONS_PORT = Number(process.env.E2E_ORGANISATIONS_PORT ?? PORT + 10005);
export const ORGANISATION_DOMAIN = "organisations.localhost";
// The licence service, as a server the organisations spec starts itself
export const LICENCE_STUB_PORT = Number(process.env.E2E_LICENCE_STUB_PORT ?? PORT + 10006);
export const ORGANISATIONS_PLATFORM_ORIGIN = `http://${ORGANISATION_DOMAIN}:${ORGANISATIONS_PORT}`;
// Where production keeps the default organisation once organisations live on subdomains (BP-671)
export const ORGANISATIONS_DEFAULT_HOST = `app.${ORGANISATION_DOMAIN}`;
export const RUN_ORGANISATIONS_SERVER = process.env.E2E_ORGANISATIONS_SERVER === "1";
export const ORGANISATIONS_RELAY_ORIGIN = `http://127.0.0.1:${ORGANISATIONS_PORT}`;

// The server production runs instead of `next dev`: a fresh standalone build started as the Docker
// image starts it (scripts/e2e-production-server.mjs, BP-1088). For the specs whose subject only
// exists in production output — the CSP nonce, where dev adds 'unsafe-eval' and scripts of its own
// (BP-313) — and for every spec that needs nothing a production build refuses: it answers what
// `next dev` compiles while the test waits (BP-1333). e2e/servers.ts says which spec runs where; the
// WebKit job (BP-1089) and the worker smoke (BP-1050) run this way too.
export const RUN_AGAINST_PRODUCTION_BUILD = process.env.E2E_PROD === "1";

// The subset in e2e/groups.ts once more in WebKit (BP-1089). Opt-in, so a plain run needs no second
// browser, and because the servers then issue the plain cookie: WebKit keeps no Secure cookie from
// http://localhost, where Chromium does.
export const RUN_WEBKIT = process.env.E2E_WEBKIT === "1";

// A stand-in for the Coda API. `codaHost` is a per-project settings field, not a global env var
// like GITHUB_API_BASE_URL, so this needs no on/off switch of its own — a spec that never types
// this URL into a project's Host field never reaches it. Out-of-band for the same reason the
// proxied server above is: the `PORT + 0..9` block is exactly full (see the note at PORT+7).
const CODA_STUB_PORT = Number(process.env.CODA_STUB_PORT ?? PORT + 10001);
const codaStubUrl = `http://127.0.0.1:${CODA_STUB_PORT}`;
export const CODA_STUB_URL = devOnlyAddress("A Coda on this machine", codaStubUrl);

// A stand-in for Jira Cloud, reached the same way: a board names it as its site (BP-686)
const JIRA_STUB_PORT = Number(process.env.JIRA_STUB_PORT ?? PORT + 10013);
const jiraStubUrl = `http://127.0.0.1:${JIRA_STUB_PORT}`;
export const JIRA_STUB_URL = devOnlyAddress("A Jira on this machine", jiraStubUrl);

// The identity provider for sign-in through OIDC (BP-828), on loopback so the app's
// http-only-on-this-machine rule lets it be plain http
const OIDC_STUB_PORT = Number(process.env.OIDC_STUB_PORT ?? PORT + 10003);
const oidcStubUrl = `http://127.0.0.1:${OIDC_STUB_PORT}`;
export const OIDC_STUB_URL = devOnlyAddress("A sign-in provider on this machine", oidcStubUrl);
export const OIDC_STUB_LABEL = "E2E Identity";
export const OIDC_STUB_ADMIN_GROUP = "e2e-admins";

// GitLab's API, the same way: `gitlabHost` is per-project, so only a project pointed here reaches it.
const GITLAB_STUB_PORT = Number(process.env.GITLAB_STUB_PORT ?? PORT + 10002);
const gitlabStubUrl = `http://127.0.0.1:${GITLAB_STUB_PORT}`;
export const GITLAB_STUB_URL = devOnlyAddress("A GitLab on this machine", gitlabStubUrl);

/** The seeded database's URI with its host swapped for the proxy's; credentials and options ride along. */
function throughMongoProxy(uri: string): string {
  // One host, plain scheme: the proxy is a single TCP pipe, so a host list or an SRV record has
  // no meaning behind it — refused here rather than as 503s from the first test
  if (!/^mongodb:\/\/[^,/]+\/[^?]+/.test(uri)) {
    throw new Error(
      "E2E_MONGODB_URI must be a single-host mongodb:// URI naming a database; mongodb+srv and host lists cannot be proxied"
    );
  }
  const url = new URL(uri.replace(/^mongodb:\/\//, "http://"));
  url.hostname = "127.0.0.1";
  url.port = String(MONGO_PROXY_PORT);
  // Pinned to the address it was given. Against a replica set the driver would otherwise follow
  // the hello's host list straight past the proxy, and the outage test would read 200.
  url.searchParams.set("directConnection", "true");
  return url.toString().replace(/^http:\/\//, "mongodb://");
}

/** Everything the app server needs, parameterised only by the origin it is told it runs at. */
function devServerEnv(origin: string) {
  return {
    // Wins over .env.local, which points at the development database. The test asserts this
    // before it writes anything — see the guard at the top of run-conflict.spec.ts. Through the
    // proxy above, which is what lets mcp-tools.spec.ts take the database away mid-run.
    MONGODB_URI: throughMongoProxy(E2E_MONGODB_URI),
    MONGODB_DB: "",
    // Every link the app builds to itself comes from here; NEXT_PUBLIC_APP_URL is a build-time
    // literal and is left unset so nothing can quietly depend on it again (BP-316, BP-766).
    PUBLIC_ORIGIN: origin,
    // The premise the session and throttle specs are written against, pinned rather than
    // assumed: at 0 the app ignores X-Forwarded-For, so callers have no address and share the
    // anonymous throttle bucket. A machine that happened to export this variable would
    // otherwise move those tests onto the per-address counter (BP-395). The proxied server below
    // overrides this one line — see BP-409 — and touches nothing else here.
    TRUSTED_PROXY_HOPS: "0",
    ...(RUN_WEBKIT ? { COOKIE_ALLOW_INSECURE: "auto", APP_ORIGIN: origin } : {}),
    // Known to day-zero.spec.ts, which claims an empty instance the way an operator does (BP-325)
    BOOTSTRAP_TOKEN,
    // The server's own key, which an organisation that stored none is given where its plan includes it
    // (src/lib/model-keys.ts); the stub never looks at it
    OPENROUTER_API_KEY: "e2e-stub-key",
    OPENROUTER_BASE_URL: `${PM_STUB_URL}/v1`,
    // Effectively never. The scheduler starts with the app (src/instrumentation.ts), and a
    // spec that switches a project's daily review on leaves it on until the next seed() — so
    // at the 5-minute default a tick can land mid-run and spend a real turn in the middle of
    // a spec that is counting them.
    PM_SCHEDULER_TICK_MS: String(24 * 60 * 60 * 1000),
    // Off: a run a minute after boot would land mid-suite and migrate fixtures a spec laid down
    // unmigrated on purpose; data-migrations.spec.ts runs the runner itself
    DATA_MIGRATIONS_AFTER_MS: "0",
    WEBHOOK_SIGNING_SECRET: WEBHOOK_SECRET,
    // The stub above. Without it the sync reaches the real api.github.com, which is why no
    // spec drove one before BP-443.
    GITHUB_API_BASE_URL: githubStubUrl,
    // Off, so a tick cannot re-sync a project mid-spec and overwrite what the spec set up.
    // The specs drive the sync themselves, which is the half a person can see.
    GITHUB_SYNC_TICK_MS: "0",
    // Short, so a spec can watch a token's expiry be announced (BP-1109). A spec that leaves an
    // expiry within the week waits for its notice, so the write cannot land after the next seed
    TOKEN_EXPIRY_TICK_MS: "1500",
    // Off: a round mid-spec would take the changes the spec is about to sync by hand
    JIRA_SYNC_TICK_MS: "0",
    // The mail server above. `isEmailConfigured()` wants all three, and without them the whole
    // e-mail column of the notification grid is unreachable from a browser (BP-465).
    SMTP_HOST: MAIL_SERVER.host,
    SMTP_PORT: String(MAIL_SERVER.port),
    SMTP_USER: MAIL_SERVER.user,
    SMTP_PASS: "e2e",
    SMTP_FROM: MAIL_SERVER.from,
    OIDC_ISSUER: oidcStubUrl,
    OIDC_CLIENT_ID: "board-planner-e2e",
    OIDC_CLIENT_SECRET: "e2e-oidc-secret",
    OIDC_LABEL: OIDC_STUB_LABEL,
    // The GitHub stub is GitHub's sign-in too; its address is not one the site can be derived from
    GITHUB_OAUTH_CLIENT_ID: "board-planner-e2e-github",
    GITHUB_OAUTH_CLIENT_SECRET: "e2e-github-secret",
    GITHUB_OAUTH_BASE_URL: githubStubUrl,
    // Effectively never, for the reason PM_SCHEDULER_TICK_MS is. The digest scheduler starts
    // with the app whenever mail is configured, which it has been for every run since BP-465,
    // and at the 5-minute default it has been ticking all run long ever since — reaching the
    // query on any run after 07:00 Europe/Warsaw, and stopping at `dueDigestDay` before it —
    // unnoticed, because the message it sends carries each row's own title ("TP-7 assigned to
    // you") and not the task title every mail assertion in the suite matches on. Measured at a
    // 3-second tick: `notification-grid-delivery.spec.ts` stays green.
    //
    // `daily-digest.spec.ts` is the file that cannot live with it, and that too is measured:
    // at a 3-second tick both its tests fail, because a background tick claims the day in
    // `lastDigestDay` before the spec asks for one and the trigger then answers "sent 0".
    // Pinned rather than worked around, so the suite has one digest and the spec asked for it.
    DIGEST_TICK_MS: String(24 * 60 * 60 * 1000),
    // Midnight, so a tick that is asked for is due whatever hour CI runs at. The default is
    // 07:00 Europe/Warsaw and `dueDigestDay` answers null before it, which would make the
    // digest spec pass or fail by the clock on the wall.
    DIGEST_HOUR: "0",
    // For the stub's throwaway certificate, and for nothing else: `email.ts` sets `requireTLS`
    // on every port but 465, so the stub has to offer STARTTLS and this run has to accept a
    // certificate no authority signed.
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
    // Storing a project's chat webhook URL needs it (BP-372), and so does the personal one the
    // notification grid offers. Without it those routes answer 503 and the specs that drive
    // them assert a refusal instead of the encryption they exist to prove.
    ENCRYPTION_KEY: E2E_ENCRYPTION_KEY,
    // The suite's own signing key, so licence.spec.ts can sign a key the server accepts. Read only
    // where E2E=1 is too, and never by `next build` output, whose NODE_ENV is inlined.
    E2E_LICENCE_PUBLIC_KEY,
    // Three things now, and two are not cosmetic. It turns off Next's dev indicator, which
    // paints over the bottom-left of every page and takes a real click meant for a bottom
    // sheet's action row (BP-589); it mounts `POST /api/e2e/digest`, which runs a digest tick
    // with nothing authenticating it (`src/lib/e2e-only.ts`, BP-605); and it lets webhooks and
    // chat post to loopback (`WEBHOOK_DESTINATION`, BP-408). So this is not a variable to set on
    // a deployment to quieten the indicator: outside a production build it opens both of those.
    // Only here; a developer running `next dev` by hand gets none of the three.
    E2E: "1",
    NODE_OPTIONS: preloading("keep-idle-connections.cjs", "request-log.cjs"),
  };
}

function preloading(...files: string[]): string {
  const required = files.map((file) => `--require ${JSON.stringify(`${__dirname}/e2e/${file}`)}`);
  return [process.env.NODE_OPTIONS ?? "", ...required].join(" ").trim();
}

type AppEnv = Record<string, string>;

/**
 * An app server, by `next dev` or from the production build. The first production server builds, unless
 * E2E_PREBUILT=1 says the build is there; the others start from what it built, each with its own settings.
 */
function appServer(port: number, url: string, env: AppEnv, { devDistDir }: { devDistDir?: string } = {}) {
  if (!RUN_AGAINST_PRODUCTION_BUILD) {
    return {
      command: `npm run dev -- --port ${port}`,
      url,
      reuseExistingServer: false,
      // Turbopack compiles the board on first request
      timeout: 240_000,
      stdout: "pipe" as const,
      stderr: "pipe" as const,
      env: { ...env, ...(devDistDir ? { NEXT_DIST_DIR: devDistDir } : {}) },
    };
  }
  const builds = port === PORT && process.env.E2E_PREBUILT !== "1";
  return {
    command: `node scripts/e2e-production-server.mjs${builds ? "" : " --start"}`,
    url,
    reuseExistingServer: false,
    timeout: 600_000,
    stdout: "pipe" as const,
    stderr: "pipe" as const,
    // Started the way the image starts it, and without the keep-alive preload, whose
    // keepAliveTimeout of 0 would hide the one the image sets (BP-814)
    env: { ...env, NODE_OPTIONS: preloading("request-log.cjs"), PORT: String(port), NEXT_DIST_DIR: ".next-e2e-prod" },
  };
}

export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/global-setup.ts",
  // Seeding is per test (see run-conflict.spec.ts) so a retry or --repeat-each starts from the
  // same board; teardown only clears what the last run left behind.
  globalTeardown: "./e2e/global-teardown.ts",
  fullyParallel: false,
  workers: 1,
  // Only for transport-level flakiness on a shared runner — a connection reset mid-request has
  // nothing to say about the code. Assertions stay strict, so a real failure still fails twice.
  retries: process.env.CI ? 1 : 0,
  forbidOnly: !!process.env.CI,
  // `stub-crash-reporter` fails a run whose stubs reported a crash; on its own, `list` would
  // leave the line in the log for whoever scrolls back (BP-581)
  // `flaky-reporter` names in the CI summary every test that passed only on retry or on the second pass (BP-1086)
  // `json` is for scripts/second-pass.ts, which picks the files CI's second pass runs
  reporter: [
    ["list"],
    ["./e2e/stub-crash-reporter.ts"],
    ["./e2e/request-log-reporter.ts"],
    ["./e2e/flaky-reporter.ts"],
    ...(process.env.E2E_JSON_REPORT ? [["json", { outputFile: process.env.E2E_JSON_REPORT }] as const] : []),
  ],
  // Kept next to the tests, where e2e/.gitignore covers it — the repo root does not ignore
  // Playwright's default test-results/
  outputDir: "./e2e/.artifacts",
  timeout: 180_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
    // Turbopack compiles /login and the board on first navigation
    navigationTimeout: 90_000,
    actionTimeout: 30_000,
    // No viewport here. Every Chromium project below spreads `devices["Desktop Chrome"]`, whose own
    // viewport wins over anything set at this level — so a width written here is dead, and the
    // 1600x1000 that used to sit in this spot was never what ran (BP-449).
    //
    // The suite runs at Desktop Chrome's 1280x720. Measured at that width, the board's seven
    // columns come to 1496px against a 988px scrollport, so the column strip scrolls
    // horizontally. Nothing is red because Playwright scrolls to whatever it clicks — but a spec
    // that measures geometry is measuring a scrolled board, and should say so.
    //
    // Raising it would not change that: at 1600 the strip is still 1496 against 1308. Seven
    // columns first fit at about 1920, where they also grow past their 200px floor to 217. Any
    // future move to a wider board is a behavioural change to every spec, not a config tidy.
  },
  // One project per group so CI can run them as separate jobs (`--project=board`). A run with no
  // --project runs every group, which is the whole suite and what a local run wants.
  projects: [
    ...Object.entries(GROUPS).map(([name, files]) => ({
      name,
      use: { ...devices["Desktop Chrome"] },
      testMatch: files.map((file) => `${__dirname}/e2e/${file}`),
    })),
    ...(RUN_WEBKIT
      ? [
          {
            name: "webkit",
            use: { ...devices["Desktop Safari"] },
            testMatch: WEBKIT_SPECS.map((file) => `${__dirname}/e2e/${file}`),
          },
        ]
      : []),
  ],
  webServer: [
    {
      // First, so the dev server below never starts against a database it cannot reach
      command: `node e2e/mongo-proxy.mjs`,
      url: `${MONGO_PROXY_CONTROL_URL}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        MONGO_PROXY_PORT: String(MONGO_PROXY_PORT),
        MONGO_PROXY_CONTROL_PORT: String(MONGO_PROXY_CONTROL_PORT),
        E2E_MONGODB_URI,
      },
    },
    {
      // Stands in for OpenRouter so a PM turn runs for free and offline; everything the app does
      // with the answer is the production path
      command: `node e2e/openrouter-stub.mjs`,
      url: `${PM_STUB_URL}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
      env: { PM_STUB_PORT: String(PM_STUB_PORT) },
    },
    {
      command: `node e2e/mcp-server-stub.mjs`,
      url: `${mcpServerStubUrl}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
      env: { MCP_SERVER_STUB_PORT: String(MCP_SERVER_STUB_PORT) },
    },
    {
      command: `node e2e/webhook-receiver.mjs`,
      url: `${webhookReceiverUrl}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
      env: { WEBHOOK_RECEIVER_PORT: String(WEBHOOK_RECEIVER_PORT) },
    },
    {
      command: `node e2e/smtp-stub.mjs`,
      url: `${SMTP_STUB_CONTROL_URL}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        SMTP_STUB_PORT: String(SMTP_STUB_PORT),
        SMTP_STUB_CONTROL_PORT: String(SMTP_STUB_CONTROL_PORT),
      },
    },
    {
      command: `node e2e/github-stub.mjs`,
      url: `${githubStubUrl}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
      env: { GITHUB_STUB_PORT: String(GITHUB_STUB_PORT) },
    },
    {
      command: `node e2e/oidc-stub.mjs`,
      url: `${oidcStubUrl}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
      env: { OIDC_STUB_PORT: String(OIDC_STUB_PORT) },
    },
    {
      command: `node e2e/coda-stub.mjs`,
      url: `${codaStubUrl}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
      env: { CODA_STUB_PORT: String(CODA_STUB_PORT) },
    },
    {
      command: `node e2e/jira-stub.mjs`,
      url: `${jiraStubUrl}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
      env: { JIRA_STUB_PORT: String(JIRA_STUB_PORT) },
    },
    {
      command: `node e2e/gitlab-stub.mjs`,
      url: `${gitlabStubUrl}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: "pipe",
      stderr: "pipe",
      env: { GITLAB_STUB_PORT: String(GITLAB_STUB_PORT) },
    },
    appServer(PORT, BASE_URL, devServerEnv(BASE_URL)),
    // Opt-in (RUN_PROXIED_SERVER): see the constant above. Same app, same seeded database, only
    // TRUSTED_PROXY_HOPS, the compose cookie mode, and its own origin differ; a second `next dev`
    // also needs its own `.next`, since sharing the first one's corrupts both (BP-409).
    ...(RUN_PROXIED_SERVER
      ? [
          appServer(
            PROXIED_PORT,
            PROXIED_BASE_URL,
            {
              ...devServerEnv(PROXIED_BASE_URL),
              TRUSTED_PROXY_HOPS: "1",
              // What docker-compose.yml passes, so compose-cookie.spec.ts signs in the way a
              // plain-HTTP compose deployment does (BP-773)
              COOKIE_ALLOW_INSECURE: "auto",
              // setup-guide-off.spec.ts (BP-1166); no other spec on this server opens a board
              SETUP_GUIDE: "off",
              APP_ORIGIN: PROXIED_BASE_URL,
            },
            { devDistDir: ".next-proxied" }
          ),
        ]
      : []),
    ...(RUN_PASSWORDLESS_SERVER
      ? [
          appServer(
            PASSWORDLESS_PORT,
            PASSWORDLESS_BASE_URL,
            {
              ...devServerEnv(PASSWORDLESS_BASE_URL),
              PASSWORD_SIGN_IN: "off",
              // Every sign-in here is through the provider, which makes it the server that maps
              // a group to the admin role (BP-833). The default seed's one admin is never demoted,
              // but a second admin signing in here without `groups` in the stub's script would be
              OIDC_ADMIN_GROUP: OIDC_STUB_ADMIN_GROUP,
              OIDC_RELAY_ORIGIN: PASSWORDLESS_RELAY_ORIGIN,
              APP_ORIGIN: PASSWORDLESS_BASE_URL,
            },
            { devDistDir: ".next-passwordless" }
          ),
        ]
      : []),
    ...(RUN_ORGANISATIONS_SERVER
      ? [
          appServer(
            ORGANISATIONS_PORT,
            `http://127.0.0.1:${ORGANISATIONS_PORT}`,
            {
              ...devServerEnv(ORGANISATIONS_PLATFORM_ORIGIN),
              ORGANISATION_DOMAIN,
              ORGANISATION_DEFAULT_HOST: ORGANISATIONS_DEFAULT_HOST,
              // Refused at 0 with ORGANISATION_DOMAIN (BP-671). Next adds the socket's own address, so the
              // throttles key on loopback here, and the specs' wipe clears them
              TRUSTED_PROXY_HOPS: "1",
              APP_ORIGIN: ORGANISATIONS_PLATFORM_ORIGIN,
              PLATFORM_REQUEST_KEYS: `${E2E_PLATFORM_REQUEST_KEY.keyId}:${E2E_PLATFORM_REQUEST_KEY.x}`,
              LICENCE_SERVICE_URL: `http://127.0.0.1:${LICENCE_STUB_PORT}`,
              LICENCE_PULL_KEY: JSON.stringify(E2E_LICENCE_PULL_KEY),
              LICENCE_PULL_TICK_MS: "0",
              // Run on demand by /api/e2e/member-sync: a tick in the background would add asks to every spec that counts them
              MEMBER_SYNC_TICK_MS: "0",
              // Off every organisation's host, as login.board-planner.com is (BP-895)
              OIDC_RELAY_ORIGIN: ORGANISATIONS_RELAY_ORIGIN,
            },
            { devDistDir: ".next-organisations" }
          ),
        ]
      : []),
  ],
});
