/**
 * What only the dev server under test offers. A production build refuses it, so on E2E_PROD=1 these fail
 * the moment a spec uses them, instead of leaving it to wait for something that cannot come (BP-1333).
 */
const ON_PRODUCTION = process.env.E2E_PROD === "1";

function needsTheDevServer(what: string): Error {
  return new Error(
    `${what} works on the dev server only: a production build refuses it. Run this spec without E2E_PROD=1, and list it in DEV_SERVER_SPECS (e2e/servers.ts).`
  );
}

/** A route under /api/e2e/, which the app mounts outside a production build (src/lib/e2e-only.ts) */
export function e2eRoute(path: `/api/e2e/${string}`, origin = ""): string {
  if (ON_PRODUCTION) throw needsTheDevServer(path);
  return `${origin}${path}`;
}

/** The address of a stub the app itself has to reach. On a production build any use of it throws; an import does not. */
export function devOnlyAddress(what: string, url: string): string {
  if (!ON_PRODUCTION) return url;
  const refuse = () => {
    throw needsTheDevServer(what);
  };
  return new Proxy({}, { get: refuse }) as string;
}
