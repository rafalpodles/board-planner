import { createHash, randomBytes } from "node:crypto";
import { readBody, serve } from "./stub-guard.mjs";

/**
 * A stand-in for GitHub's REST API, so the pull-request sync runs end to end without a network
 * call, a token or a rate limit. `GITHUB_API_BASE_URL` points `src/lib/github.ts` here, and
 * everything downstream of the answer — the key matcher, the check reduction, the pipeline that
 * replaces one provider's links, the badge — is the production path.
 *
 * Until BP-443 this could not be done at all: `api.github.com` was written into the URL, so
 * `e2e/seed.ts` planted the results of a sync by hand and no browser test ever drove one.
 *
 * What the stub serves is set by the spec, through `POST /control` with `{ pulls, checks }`:
 *
 *   pulls  — the array `GET /repos/:owner/:repo/pulls` answers, in GitHub's own shape
 *   repositories — `{ "owner/repo": pulls[] }` for a project that lists several: each answers its own
 *                  listing and any other repository is a 404 (BP-1068)
 *   checks — `{ [sha]: { check_runs: [...], status: {...}, workflow_runs: [...] } }`, what each commit's checks say,
 *                  and the workflow runs behind them (BP-1274)
 *   rules — `{ [branch]: [...] }`, the active ruleset rules of a base branch, `[]` for one not named (BP-1311)
 *   protection — `{ [branch]: { contexts, checks } }`, the status checks its classic protection requires
 *   rulesRefusedWith — the status both of those answer: 403 for a token that may not read them, 502 for a bad moment
 *   workflowRuns — keyed by head sha, which workflow each of its suites belongs to
 *   checksForbidden — answer every commit's checks 403, as a token without that permission gets (BP-1289)
 *   comments — what `POST /graphql` answers for a pull request, `{ reviewThreads, reviews, comments }` in GitHub's
 *              own shape, or `"forbidden"` for a token that may not read them, which GitHub says with status 200 (BP-1286)
 *   deployments — `[{ id, sha, ref, environment, created_at, statuses: [...] }]`, what the
 *                  deployments listing and each deployment's statuses answer (BP-878)
 *   deploymentsLimited — answer the deployments listing with GitHub's primary rate limit
 *   deploymentsRefused — answer it 403 as a token without access to deployments gets
 *   refusedTokens — bearers GitHub answers 401 to, on `/user` and every repository path, as it does a
 *                   revoked or expired token (BP-1108)
 *   tokenLogin, tokenExpiration — who `/user` says a project's token belongs to, and the
 *                   `github-authentication-token-expiration` header it sends (BP-1108)
 *   source — a repository to read files from, `{ private, limited, branches: { [name]: commit },
 *            commits: { [commit]: { [path]: text } } }`; a path in `links` is listed as a link and one
 *            in `scripts` as executable (BP-1298)
 *
 * `GET /asked` returns every path the app has requested since the last reset, which is how a spec
 * asserts what was *not* asked about — the rate-limit rule, and the one about finished work.
 * `GET /bearers` returns the credentials those requests carried, so a spec can prove the project's
 * token reaches GitHub — dropping the header is otherwise a change no test in the repository sees,
 * and against real GitHub it is a 401 that `fetchChecks` swallows into a silently grey board.
 *
 * An owner or repository other than the one a spec named is a 404, not an answer. Serving every
 * path alike let an assertion pass against a request for `/repos/undefined/undefined/…`.
 *
 * It is also GitHub's sign-in for BP-829: `GITHUB_OAUTH_BASE_URL` points the app's OAuth app here.
 * `/login/oauth/authorize` approves at once, `/login/oauth/access_token` checks the client's
 * secret and PKCE and, as GitHub does, answers a bad code with 200 and an `error`; `/user` and
 * `/user/emails` answer for the token's person. `POST /oauth/control` scripts the next person,
 * `{ id, login, name, emails: [{ email, primary, verified }] }`, apart from `/control`, so a spec
 * syncing pull requests never resets who signs in, nor the other way round.
 */

// Loopback only. This serves a project's pull requests and takes a bearer token; on a machine
// several agents share there is no reason for either to leave it.
const LOOPBACK = "127.0.0.1";

const PORT = Number(process.env.GITHUB_STUB_PORT ?? 3995);

const BRANCH_COMMIT = "f".repeat(40);

let pulls = [];
let checks = {};
let checksForbidden = false;
let rules = {};
let protection = {};
let rulesRefusedWith = null;
let workflowRuns = {};
let comments = {};
let deployments = [];
let deploymentsLimited = false;
let deploymentsRefused = false;
let refusedTokens = [];
let tokenLogin = "stub-owner";
let tokenExpiration = null;
/** When a spec names several repositories: `{ "owner/repo": pulls[] }`, each answering its own listing (BP-1068). */
let repositories = null;
/** What the repository holds, for a spec that reads files from it (BP-1298) */
let source = null;
let asked = [];
let bearers = [];
/** The one repository this stub is GitHub for, as `owner/repo`. */
let repository = "example/board";

const OAUTH_CLIENT_ID = process.env.GITHUB_STUB_OAUTH_CLIENT_ID ?? "board-planner-e2e-github";
const OAUTH_CLIENT_SECRET = process.env.GITHUB_STUB_OAUTH_CLIENT_SECRET ?? "e2e-github-secret";
const DEFAULT_PERSON = {
  id: 1001,
  login: "octo-user",
  name: "Octo User",
  emails: [{ email: "octo-user@example.com", primary: true, verified: true }],
};
let nextPerson = DEFAULT_PERSON;
let lastAuthorize = null;
const codes = new Map();
const tokens = new Map();

function json(res, body, status = 200) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** No contexts and no runs: what GitHub answers about a commit nothing has posted about. */
const NOTHING_RAN = { check_runs: [], status: { state: "pending", statuses: [] } };

const gitHash = (kind, text) => createHash("sha1").update(`${kind} ${Buffer.byteLength(text)}\0`).update(text).digest("hex");

/** The reads a skill takes: the repository, its branches, a folder, a tree and a file */
function answerSource(res, path, searchParams) {
  const { branches = {}, commits = {}, links = [], scripts = [] } = source;
  const notFound = () => json(res, { message: "Not Found" }, 404);
  if (source.limited) {
    const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 20 * 60) };
    res.writeHead(403, { "Content-Type": "application/json", ...headers }).end(JSON.stringify({ message: "API rate limit exceeded" }));
    return;
  }
  if (source.private) return notFound();
  if (path === "") {
    return json(res, { full_name: repository, private: false, visibility: "public", default_branch: Object.keys(branches)[0] });
  }

  const refs = /^\/git\/matching-refs\/(heads|tags)\/(.+)$/.exec(path);
  if (refs) {
    const named = refs[1] === "heads" ? Object.entries(branches).filter(([name]) => name.startsWith(decodeURIComponent(refs[2]))) : [];
    return json(res, named.map(([name, sha]) => ({ ref: `refs/heads/${name}`, object: { type: "commit", sha } })));
  }

  const folders = Object.entries(commits).flatMap(([commit, files]) =>
    Object.keys(files).flatMap((file) =>
      file
        .split("/")
        .slice(0, -1)
        .map((_, at, all) => all.slice(0, at + 1).join("/"))
        .map((folder) => ({ commit, folder, sha: gitHash("tree", `${commit}:${folder}`) }))
    )
  );
  const contents = /^\/contents\/(.+)$/.exec(path);
  if (contents) {
    const wanted = decodeURIComponent(contents[1]);
    const at = folders.find(({ commit, folder }) => commit === searchParams.get("ref") && folder === wanted);
    return at ? json(res, { type: "dir", sha: at.sha, path: wanted }) : notFound();
  }

  const tree = /^\/git\/trees\/([^/]+)$/.exec(path);
  if (tree) {
    // Asked for by a branch, GitHub answers with that branch's commit
    const asked = decodeURIComponent(tree[1]);
    const hash = asked.startsWith("refs/heads/") ? branches[asked.slice("refs/heads/".length)] : asked;
    const at = commits[hash] ? { commit: hash, folder: "" } : folders.find(({ sha }) => sha === hash);
    if (!at) return notFound();
    const within = at.folder && `${at.folder}/`;
    const entries = Object.entries(commits[at.commit])
      .filter(([file]) => file.startsWith(within))
      .map(([file, text]) => ({
        path: file.slice(within.length),
        mode: links.includes(file) ? "120000" : scripts.includes(file) ? "100755" : "100644",
        type: "blob",
        sha: gitHash("blob", text),
        size: Buffer.byteLength(text),
      }));
    return json(res, { sha: hash, truncated: false, tree: entries });
  }

  const blob = /^\/git\/blobs\/([0-9a-f]+)$/.exec(path);
  const text = blob && Object.values(commits).flatMap(Object.values).find((candidate) => gitHash("blob", candidate) === blob[1]);
  if (typeof text !== "string") return notFound();
  res.writeHead(200, { "Content-Type": "application/vnd.github.raw+json" }).end(text);
}

serve({
  name: "github stub",
  port: PORT,
  host: LOOPBACK,
  handler: async (req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");

    if (pathname === "/health") {
      res.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
      return;
    }

    if (pathname === "/control") {
      const body = JSON.parse((await readBody(req)) || "{}");
      pulls = body.pulls ?? [];
      checks = body.checks ?? {};
      checksForbidden = body.checksForbidden === true;
      rules = body.rules ?? {};
      protection = body.protection ?? {};
      rulesRefusedWith = body.rulesRefusedWith ?? null;
      workflowRuns = body.workflowRuns ?? {};
      comments = body.comments ?? {};
      deployments = body.deployments ?? [];
      deploymentsLimited = body.deploymentsLimited === true;
      deploymentsRefused = body.deploymentsRefused === true;
      refusedTokens = body.refusedTokens ?? [];
      tokenLogin = body.tokenLogin ?? "stub-owner";
      tokenExpiration = body.tokenExpiration ?? null;
      repository = body.repository ?? "example/board";
      repositories = body.repositories ?? null;
      source = body.source ?? null;
      asked = [];
      bearers = [];
      json(res, { ok: true });
      return;
    }

    if (pathname === "/asked") {
      json(res, asked);
      return;
    }

    if (pathname === "/bearers") {
      json(res, bearers);
      return;
    }

    if (req.method === "POST" && pathname === "/oauth/control") {
      nextPerson = { ...DEFAULT_PERSON, ...JSON.parse((await readBody(req)) || "{}") };
      json(res, { ok: true });
      return;
    }

    if (pathname === "/oauth/last-authorize") {
      json(res, lastAuthorize);
      return;
    }

    if (pathname === "/login/oauth/authorize") {
      lastAuthorize = Object.fromEntries(searchParams);
      const redirect = searchParams.get("redirect_uri");
      if (searchParams.get("client_id") !== OAUTH_CLIENT_ID || !redirect) {
        res.writeHead(400, { "Content-Type": "text/plain" }).end("unknown client");
        return;
      }
      const back = new URL(redirect);
      const code = randomBytes(20).toString("hex");
      codes.set(code, { redirect, challenge: searchParams.get("code_challenge"), person: nextPerson });
      back.searchParams.set("code", code);
      if (searchParams.get("state")) back.searchParams.set("state", searchParams.get("state"));
      res.writeHead(302, { Location: back.href }).end();
      return;
    }

    if (req.method === "POST" && pathname === "/login/oauth/access_token") {
      const form = new URLSearchParams(await readBody(req));
      if (form.get("client_id") !== OAUTH_CLIENT_ID || form.get("client_secret") !== OAUTH_CLIENT_SECRET) {
        json(res, { error: "incorrect_client_credentials" });
        return;
      }
      const grant = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (!grant || grant.redirect !== form.get("redirect_uri") || grant.challenge !== challenge) {
        json(res, { error: "bad_verification_code" });
        return;
      }
      const token = `gho_${randomBytes(16).toString("hex")}`;
      tokens.set(token, grant.person);
      json(res, { access_token: token, token_type: "bearer", scope: "read:user,user:email" });
      return;
    }

    if (pathname === "/reset") {
      pulls = [];
      checks = {};
      checksForbidden = false;
      rules = {};
      protection = {};
      rulesRefusedWith = null;
      comments = {};
      deployments = [];
      deploymentsLimited = false;
      deploymentsRefused = false;
      refusedTokens = [];
      tokenLogin = "stub-owner";
      tokenExpiration = null;
      repositories = null;
      source = null;
      asked = [];
      bearers = [];
      json(res, { ok: true });
      return;
    }

    const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (refusedTokens.includes(bearer)) {
      asked.push(pathname);
      bearers.push(req.headers.authorization ?? null);
      json(res, { message: "Bad credentials" }, 401);
      return;
    }

    // A project's access token rather than a sign-in: whoever the spec said it belongs to
    if (pathname === "/user" && bearer && !bearer.startsWith("gho_")) {
      asked.push(pathname);
      bearers.push(req.headers.authorization ?? null);
      const payload = JSON.stringify({ login: tokenLogin });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        ...(tokenExpiration ? { "github-authentication-token-expiration": tokenExpiration } : {}),
      });
      res.end(payload);
      return;
    }

    if (pathname === "/user" || pathname === "/user/emails") {
      const person = tokens.get(bearer);
      if (!person) {
        json(res, { message: "Bad credentials" }, 401);
        return;
      }
      const { emails, ...profile } = person;
      json(res, pathname === "/user" ? profile : emails);
      return;
    }

    asked.push(pathname);
    bearers.push(req.headers.authorization ?? null);

    if (req.method === "POST" && pathname === "/graphql") {
      const { variables = {} } = JSON.parse((await readBody(req)) || "{}");
      if (`${variables.owner}/${variables.name}` !== repository) {
        json(res, { data: { repository: null }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }] });
        return;
      }
      if (comments === "forbidden") {
        json(res, { data: { repository: { pullRequest: null } }, errors: [{ type: "FORBIDDEN", message: "Resource not accessible by personal access token" }] });
        return;
      }
      const none = { pageInfo: { hasPreviousPage: false, hasNextPage: false }, nodes: [] };
      json(res, { data: { repository: { pullRequest: { reviewThreads: none, reviews: none, comments: none, ...comments } } } });
      return;
    }

    // Anything not addressed to the repository the spec named is a mis-parsed owner or repo, and
    // answering it would let a spec matching on a commit sha pass against `/repos/undefined/...`
    const addressed = /^\/repos\/([^/]+\/[^/]+)\//.exec(`${pathname}/`);
    if (addressed && (repositories ? !(addressed[1] in repositories) : addressed[1] !== repository)) {
      json(res, { message: `github stub is not ${addressed[1]}` }, 404);
      return;
    }

    if (source) {
      answerSource(res, pathname.slice(`/repos/${repository}`.length), searchParams);
      return;
    }

    if (/^\/repos\/[^/]+\/[^/]+$/.test(pathname)) {
      json(res, { full_name: addressed[1] });
      return;
    }

    // GET /repos/:owner/:repo/deployments — one environment, newest first, 100 a page, as GitHub pages it
    if (/^\/repos\/[^/]+\/[^/]+\/deployments$/.test(pathname)) {
      if (deploymentsLimited) {
        res.writeHead(403, {
          "Content-Type": "application/json",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
        });
        res.end(JSON.stringify({ message: "API rate limit exceeded" }));
        return;
      }
      if (deploymentsRefused) {
        json(res, { message: "Resource not accessible by personal access token" }, 403);
        return;
      }
      const environment = searchParams.get("environment");
      const page = Number(searchParams.get("page") ?? 1);
      const listed = deployments
        .filter((d) => !environment || d.environment === environment)
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice((page - 1) * 100, page * 100)
        .map(({ statuses: _statuses, ...deployment }) => deployment);
      json(res, listed);
      return;
    }

    const deploymentStatuses = /^\/repos\/[^/]+\/[^/]+\/deployments\/(\d+)\/statuses$/.exec(pathname);
    if (deploymentStatuses) {
      const deployment = deployments.find((d) => String(d.id) === deploymentStatuses[1]);
      if (!deployment) {
        json(res, { message: "Not Found" }, 404);
        return;
      }
      json(res, [...(deployment.statuses ?? [])].sort((a, b) => b.created_at.localeCompare(a.created_at)));
      return;
    }

    // GET /repos/:owner/:repo/pulls — answered for either state, because the app asks twice and
    // filters by what it got rather than by which request it came from
    const listing = /^\/repos\/[^/]+\/[^/]+\/pulls$/.exec(pathname);
    if (listing) {
      const state = searchParams.get("state") ?? "open";
      const own = repositories ? repositories[addressed[1]] : pulls;
      json(
        res,
        own.filter((pull) => (state === "open" ? pull.state === "open" : pull.state !== "open"))
      );
      return;
    }

    const single = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(pathname);
    if (single) {
      const own = repositories ? repositories[addressed[1]] : pulls;
      const pull = own.find((candidate) => String(candidate.number) === single[1]);
      json(res, pull ?? { message: "Not Found" }, pull ? 200 : 404);
      return;
    }

    const baseBranch = /^\/repos\/[^/]+\/[^/]+\/(rules\/branches|branches)\/([^/]+)$/.exec(pathname);
    if (baseBranch) {
      if (rulesRefusedWith) {
        json(res, { message: "Resource not accessible by personal access token" }, rulesRefusedWith);
        return;
      }
      const name = decodeURIComponent(baseBranch[2]);
      const classic = protection[name];
      json(
        res,
        baseBranch[1] === "branches"
          ? {
              name,
              commit: { sha: BRANCH_COMMIT },
              protected: !!classic,
              protection: {
                enabled: !!classic,
                required_status_checks: {
                  enforcement_level: classic ? "non_admins" : "off",
                  contexts: classic?.contexts ?? [],
                  checks: classic?.checks ?? [],
                },
              },
            }
          : (rules[name] ?? [])
      );
      return;
    }

    if (/^\/repos\/[^/]+\/[^/]+\/actions\/runs$/.test(pathname)) {
      const sha = searchParams.get("head_sha");
      const runs = workflowRuns[sha] ?? checks[sha]?.workflow_runs ?? [];
      json(res, { total_count: runs.length, workflow_runs: runs });
      return;
    }

    const commit = /^\/repos\/[^/]+\/[^/]+\/commits\/([^/]+)\/(check-runs|status)$/.exec(pathname);
    if (commit) {
      const [, sha, what] = commit;
      const answer = checks[sha] ?? NOTHING_RAN;
      // A spec asks for this to drive the badge's `unknown`, which is the one state GitHub never
      // reports and the app invents when it could not read the checks
      if (answer === "refuse") {
        json(res, { message: "Bad credentials" }, 401);
        return;
      }
      if (checksForbidden) {
        json(res, { message: "Resource not accessible by personal access token" }, 403);
        return;
      }
      // `total_count` as GitHub sends it: the app reads it to decide whether to ask for another
      // page, and a stub that omitted it was a host that silently turned paging off
      const runs = answer.check_runs ?? [];
      json(
        res,
        what === "check-runs"
          ? { total_count: runs.length, check_runs: runs }
          : (answer.status ?? NOTHING_RAN.status)
      );
      return;
    }

    json(res, { message: `github stub has no route for ${pathname}` }, 404);
  },
});
