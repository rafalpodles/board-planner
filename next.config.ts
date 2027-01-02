import type { NextConfig } from "next";
import { REPORTING_ENDPOINTS, contentSecurityPolicy } from "./src/lib/csp";

const nextConfig: NextConfig = {
  // Next paints its dev indicator over the bottom-left of every page, which on a phone is where a
  // bottom sheet puts a left-aligned action row: a real click there lands on the indicator, and
  // the suite runs `next dev`, not `next start` (BP-589). Withheld from the suite only — a
  // developer keeps the indicator and the DevTools entry point it carries.
  // `E2E` is not only cosmetic: outside a production build it also mounts POST /api/e2e/digest,
  // which runs a digest tick with nothing authenticating it (`src/lib/e2e-only.ts`, BP-605)
  ...(process.env.E2E === "1" ? { devIndicators: false as const } : {}),
  // Next refuses to support `next start` against standalone output. Only the Docker build (Railway's
  // too) asks for the minimal server, and it runs it directly.
  output: process.env.BUILD_STANDALONE ? "standalone" : undefined,
  outputFileTracingIncludes: { "/api/mcp": ["./mcp-apps/dist/*.html"] },

  // Lets a second `next dev` run against this same checkout without the two racing on one
  // `.next` (BP-409: the proxied-throttle e2e server runs alongside the suite's main dev server).
  // Unset, this is exactly Next's own default, so every other run is untouched.
  distDir: process.env.NEXT_DIST_DIR || ".next",

  // The tests double what the build type-checks, past a 2 GB heap; CI checks them with `tsc --noEmit` (BP-1328)
  ...(process.env.NODE_ENV === "production"
    ? { typescript: { tsconfigPath: "tsconfig.build.json" } }
    : {}),

  // How long a link click may reuse a page already visited in this tab: `dynamic` keeps the page, `static`
  // the route it is found by. The kept page holds no data (src/app/kept-pages.test.ts), so an old one only
  // notices a new deploy later.
  experimental: { staleTimes: { dynamic: 60 * 60, static: 60 * 60 } },

  // CP-160 moved these under /settings; the old paths are in bookmarks and browser history
  async redirects() {
    return [
      { source: "/profile", destination: "/settings/profile", permanent: false },
      { source: "/tokens", destination: "/settings/tokens", permanent: false },
      { source: "/users", destination: "/settings/users", permanent: false },
      { source: "/admin/agents", destination: "/settings/agents", permanent: false },
      { source: "/admin/workers", destination: "/settings/workers", permanent: false },
    ];
  },

  // Turbopack's dev server loses a route with three dynamic segments for the life of the process (BP-1042)
  async rewrites() {
    return [
      {
        source: "/api/projects/:projectId/tasks/:taskId/checklist/:itemId",
        destination: "/api/task-leaf/checklist-item/:projectId/:taskId/:itemId",
      },
      {
        source: "/api/projects/:projectId/tasks/:taskId/comments/:commentId",
        destination: "/api/task-leaf/comment/:projectId/:taskId/:commentId",
      },
      {
        source: "/api/projects/:projectId/tasks/:taskId/pictures/:fileId",
        destination: "/api/task-leaf/picture/:projectId/:taskId/:fileId",
      },
    ];
  },

  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          // includeSubDomains, so a sibling subdomain cannot be served over plain HTTP and used
          // to shadow a cookie. No preload: it is hard to undo and is the deployment's call.
          { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
        ],
      },
      {
        source: "/api/:path*",
        headers: [
          { key: "Cache-Control", value: "private, no-store" },
          { key: "Vary", value: "Cookie" },
          // Pages get a per-request nonce from src/proxy.ts, which skips /api; nothing here runs a script.
          {
            key: "Content-Security-Policy",
            value: contentSecurityPolicy({ dev: process.env.NODE_ENV === "development" }),
          },
          { key: "Reporting-Endpoints", value: REPORTING_ENDPOINTS },
        ],
      },
      {
        // Next workaround: the type a route handler sets reaches the compression middleware as an array,
        // which it takes for incompressible; set here it is a string. JSON-only path, up to megabytes
        source: "/api/projects/:projectId/tasks",
        headers: [{ key: "Content-Type", value: "application/json" }],
      },
      {
        // What is set here replaces a route handler's own header. Compressed on the way, an event waits for more
        source: "/api/:path*/stream",
        headers: [{ key: "Cache-Control", value: "private, no-store, no-transform" }],
      },
      {
        source: "/api/projects/:projectId/pm/chat",
        headers: [{ key: "Cache-Control", value: "private, no-store, no-transform" }],
      },
      {
        // After the rules for every path, so it wins: the relay's URL carries a provider's code
        source: "/api/auth/oidc/:provider/relay",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      {
        source: "/api/auth/handoff",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
    ];
  },
};

export default nextConfig;
