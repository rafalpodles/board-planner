/**
 * Starts a built image the way docs and README tell people to, `docker compose up` with this
 * repository's docker-compose.yml, and takes it through its first minutes: the setup code from the
 * log, the first account, a sign-in, /api/version and a static file (BP-1089).
 *
 *   docker build -t ghcr.io/rafalpodles/board-planner:smoke --build-arg GIT_SHA=<sha> .
 *   BOARD_PLANNER_VERSION=smoke EXPECTED_SHA=<sha> node scripts/smoke-image.ts
 *
 * Runs with no `npm ci`, so it imports nothing outside Node.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

const PROJECT = "board-planner-image-smoke";
const PORT = process.env.APP_PORT || "3000";
const START_TIMEOUT_MS = 120_000;
const REQUEST_TIMEOUT_MS = 10_000;

export function setupCodeIn(log: string): string | null {
  return /enter this setup code: ([0-9a-f]{32})\b/.exec(log)?.[1] ?? null;
}

async function call(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...init });
}

async function expectStatus(response: Response, status: number, what: string): Promise<Response> {
  if (response.status === status) return response;
  throw new Error(`${what} answered ${response.status}, not ${status}: ${(await response.text()).slice(0, 500)}`);
}

export async function waitUntilUnclaimed(origin: string, timeoutMs: number, everyMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "no answer";
  while (Date.now() < deadline) {
    try {
      const response = await call(`${origin}/api/auth/instance`);
      const body = await response.text();
      last = `${response.status} ${body.slice(0, 200)}`;
      if (response.status === 200 && JSON.parse(body).unclaimed === true) return;
    } catch (error) {
      last = String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
  throw new Error(`the instance did not come up with no account in ${timeoutMs} ms; last answer: ${last}`);
}

export async function firstSignIn(origin: string, setupCode: string, expectedSha: string): Promise<void> {
  const page = await (await expectStatus(await call(`${origin}/login`), 200, "/login")).text();
  const script = /\/_next\/static\/[^"'\\\s]+\.js/.exec(page)?.[0];
  if (!script) throw new Error("/login names no script under /_next/static");
  await expectStatus(await call(`${origin}${script}`), 200, script);

  await expectStatus(await call(`${origin}/api/version`), 401, "/api/version before a sign-in");

  const post = (path: string, body: object) =>
    call(`${origin}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify(body),
    });
  const credentials = { username: "smokeadmin", password: randomBytes(12).toString("hex") };
  const account = { ...credentials, fullName: "Smoke Admin", setupCode };
  await expectStatus(await post("/api/users", account), 201, "creating the first account");
  const login = await expectStatus(await post("/api/auth/login", credentials), 200, "signing in");
  const cookie = login.headers
    .getSetCookie()
    .map((header) => header.split(";")[0])
    .find((pair) => /bp_session=cps_/.test(pair));
  if (!cookie) throw new Error("signing in set no session cookie");

  const version = await expectStatus(await call(`${origin}/api/version`, { headers: { cookie } }), 200, "/api/version");
  const { sha } = (await version.json()) as { sha: string };
  if (sha !== expectedSha) throw new Error(`/api/version says it runs ${sha}, not ${expectedSha}`);
}

function compose(args: string[], capture = false) {
  // A checkout's own .env would name its database and setup code
  const result = spawnSync("docker", ["compose", "--env-file", "/dev/null", "-p", PROJECT, ...args], {
    cwd: join(import.meta.dirname, ".."),
    encoding: "utf8",
    stdio: capture ? "pipe" : "inherit",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

async function main(): Promise<number> {
  const expectedSha = process.env.EXPECTED_SHA;
  if (!process.env.BOARD_PLANNER_VERSION || !expectedSha) {
    console.log("::error title=Image smoke::BOARD_PLANNER_VERSION and EXPECTED_SHA are both required");
    return 1;
  }
  const origin = `http://localhost:${PORT}`;
  try {
    if (compose(["up", "-d", "--no-build"]).status !== 0) throw new Error("docker compose up failed");
    await waitUntilUnclaimed(origin, START_TIMEOUT_MS);
    const code = setupCodeIn(compose(["logs", "--no-color", "app"], true).stdout);
    if (!code) throw new Error("the app's log names no setup code: the instrumentation hook did not run");
    await firstSignIn(origin, code, expectedSha);
    console.log(`The image started, took its first account and signed it in; it runs ${expectedSha}`);
    return 0;
  } catch (error) {
    compose(["ps", "-a"]);
    compose(["logs", "--no-color", "--tail", "200"]);
    console.log(`::error title=Image smoke::${error instanceof Error ? error.message : error}`);
    return 1;
  } finally {
    compose(["down", "-v"]);
  }
}

if (import.meta.main) process.exit(await main());
