import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { firstSignIn, setupCodeIn, waitUntilUnclaimed } from "./smoke-image";

const CODE = "0123456789abcdef0123456789abcdef";
const SHA = "a".repeat(40);
const ACCOUNTS = "POST /api/users";
const SCRIPT = "/_next/static/chunks/main.js";

type Answer = { status: number; body?: unknown; cookie?: string };
type Handler = (request: IncomingMessage, body: Record<string, string>) => Answer;

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function instance(broken: Record<string, Handler> = {}): Promise<string> {
  let account: Record<string, string> | null = null;
  const routes: Record<string, Handler> = {
    "GET /login": () => ({ status: 200, body: `<script src="${SCRIPT}"></script>` }),
    [`GET ${SCRIPT}`]: () => ({ status: 200, body: "" }),
    "GET /api/auth/instance": () => ({ status: 200, body: { unclaimed: account === null } }),
    [ACCOUNTS]: (request, body) => {
      if (request.headers.origin !== `http://${request.headers.host}`) return { status: 403, body: { error: "Cross-site request" } };
      if (body.setupCode !== CODE) return { status: 403, body: { error: "The setup code is missing or wrong." } };
      account = body;
      return { status: 201, body: {} };
    },
    "POST /api/auth/login": (_request, body) =>
      account && body.username === account.username && body.password === account.password
        ? { status: 200, body: {}, cookie: "bp_session=cps_1; Path=/; HttpOnly" }
        : { status: 401 },
    "GET /api/version": (request) =>
      request.headers.cookie === "bp_session=cps_1" ? { status: 200, body: { sha: SHA } } : { status: 401 },
    ...broken,
  };
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const handler = routes[`${request.method} ${request.url}`];
    const answer = handler ? handler(request, text ? JSON.parse(text) : {}) : { status: 404 };
    if (answer.cookie) response.setHeader("set-cookie", answer.cookie);
    response.statusCode = answer.status;
    response.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body ?? {}));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("the image smoke", () => {
  it("passes on an instance that takes the setup code and signs the first account in", async () => {
    await expect(firstSignIn(await instance(), CODE, SHA)).resolves.toBeUndefined();
  });

  it.each<[string, Record<string, Handler>, RegExp]>([
    ["the static files are missing", { [`GET ${SCRIPT}`]: () => ({ status: 404 }) }, /main\.js answered 404/],
    ["the login page fails", { "GET /login": () => ({ status: 500 }) }, /\/login answered 500/],
    ["the login page carries no script", { "GET /login": () => ({ status: 200, body: "<p>" }) }, /names no script/],
    ["/api/version answers anybody", { "GET /api/version": () => ({ status: 200, body: { sha: SHA } }) }, /before a sign-in answered 200/],
    ["the account is refused", { [ACCOUNTS]: () => ({ status: 503 }) }, /first account answered 503/],
    ["signing in sets no cookie", { "POST /api/auth/login": () => ({ status: 200 }) }, /no session cookie/],
  ])("fails when %s", async (_what, broken, message) => {
    await expect(firstSignIn(await instance(broken), CODE, SHA)).rejects.toThrow(message);
  });

  it("fails on a wrong setup code, and on an image built from another commit", async () => {
    await expect(firstSignIn(await instance(), "f".repeat(32), SHA)).rejects.toThrow(/first account answered 403/);
    await expect(firstSignIn(await instance(), CODE, "b".repeat(40))).rejects.toThrow(/not b{40}/);
  });

  it("waits for the instance, and names the last answer when it never comes up", async () => {
    let asked = 0;
    const slow = await instance({
      "GET /api/auth/instance": () => (++asked < 3 ? { status: 503 } : { status: 200, body: { unclaimed: true } }),
    });
    await waitUntilUnclaimed(slow, 5_000, 5);
    expect(asked).toBe(3);

    const down = await instance({ "GET /api/auth/instance": () => ({ status: 503, body: "no database" }) });
    await expect(waitUntilUnclaimed(down, 50, 5)).rejects.toThrow(/503 no database/);

    const taken = await instance({ "GET /api/auth/instance": () => ({ status: 200, body: { unclaimed: false } }) });
    await expect(waitUntilUnclaimed(taken, 50, 5)).rejects.toThrow(/"unclaimed":false/);
  });

  it("reads the code out of the line src/lib/setup-code.ts prints", () => {
    const source = readFileSync(join(__dirname, "..", "src", "lib", "setup-code.ts"), "utf8");
    const printed = /`(No account exists yet\.[^`]*)`/.exec(source)![1].replace(/\$\{[^}]*\}/, CODE);

    expect(setupCodeIn(`app-1  | ${printed}\napp-1  | Ready`)).toBe(CODE);
    expect(setupCodeIn("app-1  | Ready")).toBeNull();
  });
});
