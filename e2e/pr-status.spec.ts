import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { GITHUB_STUB_URL } from "../playwright.config";
import { ADMIN_AUTH } from "./api";
import {
  E2E_ENCRYPTION_KEY,
  E2E_MONGODB_URI,
  PROJECT_ID,
  PROJECT_KEY,
  SIBLING_TASK_NUMBER,
  SIBLING_TASK_ID,
  SIBLING_TASK_TITLE,
  seed,
  seedRepository,
  storedUpdatedAt,
} from "./seed";
import { signIn as arriveSignedIn } from "./session";

/**
 * BP-443. What a pull request's build says, on the board.
 *
 * This is the first spec in the suite to drive a repository sync at all. Until BP-443 made the
 * API's address injectable, `fetchPullRequests` named `api.github.com` in the source, so
 * `external-integrations.spec.ts` asserted only the guards in front of the fetch and `seed.ts`
 * planted the links a sync would have produced. Here the sync runs: `e2e/github-stub.mjs` answers
 * as GitHub, and the matcher, the check reduction, the pipeline that writes the links and the
 * badge that reads them are all the production path.
 *
 * The colour is never what is asserted. Green and red on a badge this size are the pair colour
 * blindness separates worst, so the state travels in `data-look` and in the sentence the badge
 * carries — which is also what a screen reader gets.
 */

const signIn = arriveSignedIn;

const REPO = "https://github.com/example/board";
const SEEDED_TOKEN = "e2e-token-passed-through";
const HEAD = "c0ffee1";

/** A pull request in GitHub's own shape, matched to the seeded sibling task by its branch. */
function pull(over: Partial<Record<string, unknown>> = {}) {
  return {
    number: 41,
    title: "Keep the header visible",
    state: "open",
    html_url: `${REPO}/pull/41`,
    merged_at: null,
    head: { ref: `${PROJECT_KEY}-${SIBLING_TASK_NUMBER}/keep-the-header`, sha: HEAD },
    updated_at: "2026-09-01T00:00:00Z",
    ...over,
  };
}

const passing = { check_runs: [{ name: "e2e", status: "completed", conclusion: "success" }] };
const failing = { check_runs: [{ name: "e2e", status: "completed", conclusion: "failure" }] };
const running = { check_runs: [{ name: "e2e", status: "in_progress", conclusion: null }] };

/** What the stub will answer with from here on, and a reset of what it has been asked. */
async function github(
  request: APIRequestContext,
  scenario: {
    pulls: unknown[];
    checks?: Record<string, unknown>;
    rules?: Record<string, unknown[]>;
    rulesRefusedWith?: number;
    workflowRuns?: Record<string, unknown[]>;
  }
) {
  const response = await request.post(`${GITHUB_STUB_URL}/control`, {
    data: { ...scenario, checks: scenario.checks ?? {} },
  });
  expect(response.status()).toBe(200);
}

/** Every path the app has asked GitHub for since the last `github()` call. */
async function askedFor(request: APIRequestContext): Promise<string[]> {
  return (await request.get(`${GITHUB_STUB_URL}/asked`)).json();
}

/** The credentials those requests carried. */
async function bearers(request: APIRequestContext): Promise<(string | null)[]> {
  return (await request.get(`${GITHUB_STUB_URL}/bearers`)).json();
}

async function syncNow(request: APIRequestContext) {
  const response = await request.post(`/api/projects/${PROJECT_KEY}/github/sync`, {
    headers: ADMIN_AUTH,
    data: {},
  });
  // Read rather than assumed: a sync that refused answers 400 with a sentence, and a spec that
  // went straight to the board would then be asserting an empty badge against an empty board
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

/** The card's and the detail's badge, which is state and not a link. */
const state = (page: Page) => page.getByTestId("pr-state");
/** The list row's badge, which is a link because nothing encloses it there. */
const badge = (page: Page) => page.getByTestId("pr-badge");

async function openTheList(page: Page) {
  await page.getByRole("button", { name: "List", exact: true }).click();
}

test.beforeEach(async () => {
  await seed();
  await seedRepository({ repositoryUrl: REPO, githubToken: SEEDED_TOKEN });
});

test.describe("the badge on the board", () => {
  test("carries what CI said, and the name of the check that decided it", async ({
    page,
    request,
  }) => {
    await github(request, { pulls: [pull()], checks: { [HEAD]: failing } });
    await syncNow(request);

    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}`);

    await expect(state(page)).toHaveAttribute("data-look", "failure");
    await expect(state(page)).toContainText("#41");
    await expect(page.getByText("#41 Keep the header visible · e2e failed")).toBeAttached();
  });

  test("says passing and running apart", async ({ page, request }) => {
    await signIn(page);

    for (const [checks, look, sentence] of [
      [passing, "success", /e2e passed/],
      [running, "running", /e2e running/],
    ] as const) {
      await github(request, { pulls: [pull()], checks: { [HEAD]: checks } });
      await syncNow(request);
      await page.goto(`/projects/${PROJECT_KEY}`);

      await expect(state(page), look).toHaveAttribute("data-look", look);
      await expect(state(page).getByText(sentence), look).toBeAttached();
    }
  });

  /**
   * `unknown` is the one state GitHub never reports — it is this instance's answer for a question
   * it could not ask. It has to be reached from a board that has never had an answer, which is why
   * it is not a third turn of the loop above: since the review, a sync that cannot ask keeps what
   * the last one learned, and the loop would hand it `running` to keep.
   */
  test("says the checks have not been read when it could not ask", async ({ page, request }) => {
    await github(request, { pulls: [pull()], checks: { [HEAD]: "refuse" } });
    await syncNow(request);

    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}`);

    await expect(state(page)).toHaveAttribute("data-look", "unknown");
    await expect(state(page).getByText(/checks not read/)).toBeAttached();
    // Not an accusation: the same state also means "past the cap, nobody asked"
    await expect(state(page).getByText(/could not/)).toHaveCount(0);
  });

  /**
   * The severest thing the review found. `withChecks` answers `unknown` for any open pull request
   * it did not ask about — past the cap, or because the request failed — and the sync replaces the
   * whole link array, so a stored answer was destroyed. With more than twenty open pull requests
   * the ordering is deterministic, so the same ones starve on every tick and read "?" for ever.
   */
  test("keeps a green badge green when GitHub stops answering", async ({ page, request }) => {
    await github(request, { pulls: [pull()], checks: { [HEAD]: passing } });
    await syncNow(request);
    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}`);
    await expect(state(page)).toHaveAttribute("data-look", "success");

    // Same commit, and now GitHub will not answer about it
    await github(request, { pulls: [pull()], checks: { [HEAD]: "refuse" } });
    await syncNow(request);
    await page.reload();

    await expect(state(page)).toHaveAttribute("data-look", "success");
    await expect(state(page).getByText(/e2e passed/)).toBeAttached();
  });

  // The other half of the rule: a different commit makes the old answer an answer about something
  // else, so it is not kept
  test("does not keep it once the branch has moved on", async ({ page, request }) => {
    await github(request, { pulls: [pull()], checks: { [HEAD]: passing } });
    await syncNow(request);

    await github(request, {
      pulls: [pull({ head: { ref: `${PROJECT_KEY}-${SIBLING_TASK_NUMBER}/keep-the-header`, sha: "newer1" } })],
      checks: { newer1: "refuse" },
    });
    await syncNow(request);

    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}`);

    await expect(state(page)).toHaveAttribute("data-look", "unknown");
  });

  /**
   * Closed without merging. It shared open's grey and open's icon until the review caught it, so a
   * branch somebody decided against read as a live one — and no spec built the state: both of the
   * ones sending `state: "closed"` also send `merged_at`, which is a merge.
   */
  test("tells a closed pull request from an open one", async ({ page, request }) => {
    await github(request, { pulls: [pull({ state: "closed" })], checks: { [HEAD]: failing } });
    await syncNow(request);

    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}`);

    await expect(state(page)).toHaveAttribute("data-look", "closed");
    await expect(state(page).getByText(/closed without merging/)).toBeAttached();
    // Not merely a different word in a tooltip: the mark on the chip differs too
    await expect(state(page)).toContainText("⊘");
  });

  test("shows a merged pull request as merged", async ({ page, request }) => {
    await github(request, {
      pulls: [pull({ state: "closed", merged_at: new Date().toISOString() })],
      checks: { [HEAD]: failing },
    });
    await syncNow(request);
    // The failing build is on the link, so the badge below is the merge outranking it
    expect(await storedLink(request)).toMatchObject({ state: "merged", ci: "failure" });

    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}`);

    await expect(state(page)).toHaveAttribute("data-look", "merged");
    await expect(state(page).getByText(/· merged$/)).toBeAttached();
  });

  /**
   * Not a link on the card, and that is the decision rather than an oversight: the card is itself
   * one `<a>`, and `TaskCard` says in place why nothing interactive goes inside one. The list row
   * is a `<tr>`, so the badge there is the link — asserted below.
   */
  test("is not a second link inside the card's own link", async ({ page, request }) => {
    await github(request, { pulls: [pull()], checks: { [HEAD]: passing } });
    await syncNow(request);

    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}`);

    await expect(state(page)).toBeVisible();
    await expect(state(page).locator("a")).toHaveCount(0);
    // The control: the card is still the link it was, and the badge did not take that away
    await expect(page.locator(`a[href$="/tasks/${SIBLING_TASK_NUMBER}"]`).first()).toBeVisible();
  });
});

test("the list view carries the same badge", async ({ page, request }) => {
  await github(request, { pulls: [pull()], checks: { [HEAD]: failing } });
  await syncNow(request);

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}`);
  await openTheList(page);
  // A positive assertion only a loaded list can satisfy, before anything is read off a row
  await expect(page.getByRole("cell", { name: SIBLING_TASK_TITLE })).toBeVisible();

  await expect(badge(page)).toHaveAttribute("data-look", "failure");
  // Where the ticket's "clicking the badge opens the pull request" lives: nothing encloses this
  // one, so it is a real link
  await expect(badge(page)).toHaveAttribute("href", `${REPO}/pull/41`);
  await expect(badge(page)).toHaveAttribute("target", "_blank");
});

/**
 * The rate-limit rule and the "stop polling what has finished" rule are the same rule, and this is
 * where it can be seen: the stub records every path it was asked for.
 */
test("a pull request that merged long ago is never asked about", async ({ request }) => {
  await github(request, {
    pulls: [
      pull({ state: "closed", merged_at: "2026-09-02T00:00:00Z" }),
      pull({ number: 42, html_url: `${REPO}/pull/42`, head: { ref: `${PROJECT_KEY}-${SIBLING_TASK_NUMBER}/other`, sha: "beef2" } }),
    ],
    checks: { beef2: passing },
  });

  await syncNow(request);
  const asked = await askedFor(request);

  // The control, first: the open one was asked about, so the silence below is a rule and not a
  // sync that never reached GitHub at all
  expect(asked.filter((path) => path.startsWith("/repos/example/board/commits/beef2/"))).toHaveLength(2);
  expect(asked.filter((path) => path.includes(`/commits/${HEAD}/`))).toEqual([]);
});

// BP-1291
test("a sync keeps the page of the check that failed, and only a web address", async ({ page, request }) => {
  const job = "https://github.com/example/board/actions/runs/1/job/2";
  const failedCheck = page.getByTestId("pr-proof").getByRole("link", { name: "e2e (opens in a new tab)" });
  await github(request, {
    pulls: [pull()],
    checks: { [HEAD]: { check_runs: [{ name: "e2e", status: "completed", conclusion: "failure", html_url: job }] } },
  });
  await syncNow(request);
  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`);
  await expect(failedCheck).toHaveAttribute("href", job);

  const posted = { state: "failure", statuses: [{ context: "e2e", state: "failure", target_url: "javascript:alert(1)" }] };
  await github(request, { pulls: [pull()], checks: { [HEAD]: { check_runs: [], status: posted } } });
  await syncNow(request);
  await page.reload();
  await expect(failedCheck).toHaveAttribute("href", `${REPO}/pull/41/checks`);
});

/**
 * BP-1289. Merging used to erase the result: the sync stopped asking and stored `none` over it.
 */
test.describe("what CI said stays known after the merge", () => {
  const merged = (over: Record<string, unknown> = {}) =>
    pull({
      state: "closed",
      merged_at: new Date().toISOString(),
      base: { ref: "main" },
      draft: false,
      head: {
        ref: `${PROJECT_KEY}-${SIBLING_TASK_NUMBER}/keep-the-header`,
        sha: HEAD,
        repo: { full_name: "example/board" },
      },
      ...over,
    });
  const asksAbout = async (request: APIRequestContext) =>
    (await askedFor(request)).filter((path) => path.includes(`/commits/${HEAD}/`));

  test("a green read before the merge gives way to the red found after it, which is then kept, and the badge says merged (BP-1340)", async ({ page, request }) => {
    await github(request, { pulls: [pull()], checks: { [HEAD]: passing } });
    await syncNow(request);

    await github(request, { pulls: [merged()], checks: { [HEAD]: failing } });
    for (let round = 0; round < 2; round++) {
      await syncNow(request);
      expect(await storedLink(request)).toMatchObject({
        state: "merged",
        ci: "failure",
        ciPassed: false,
        baseBranch: "main",
        draft: false,
        headRepository: "example/board",
        ciReadAt: expect.any(String),
      });
    }
    expect(await asksAbout(request)).toHaveLength(2);

    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}`);
    await expect(state(page)).toHaveAttribute("data-look", "merged");
    await expect(state(page)).not.toContainText("✓");
    await expect(state(page).getByText(/· merged$/)).toBeAttached();
  });

  test("a build still running at the merge is asked about until it ends, and not again", async ({ request }) => {
    await github(request, { pulls: [pull()], checks: { [HEAD]: running } });
    await syncNow(request);

    await github(request, { pulls: [merged()], checks: { [HEAD]: running } });
    await syncNow(request);
    expect(await asksAbout(request)).toHaveLength(2);

    expect(await syncNow(request)).toMatchObject({ tasksWritten: 0 });
    expect(await asksAbout(request)).toHaveLength(4);

    await github(request, { pulls: [merged()], checks: { [HEAD]: passing } });
    await syncNow(request);
    expect(await storedLink(request)).toMatchObject({ state: "merged", ci: "success", ciPassed: true });
    await syncNow(request);
    expect(await asksAbout(request)).toHaveLength(2);
  });

  test("checks that were all skipped are not stored as a pass", async ({ request }) => {
    const skipped = { check_runs: [{ name: "e2e", status: "completed", conclusion: "skipped" }] };
    await github(request, { pulls: [merged()], checks: { [HEAD]: skipped } });
    await syncNow(request);

    expect(await storedLink(request)).toMatchObject({ ci: "success", ciPassed: false });
  });

  test("reading it again finds the build that turned red since, and stores it", async ({ request }) => {
    await github(request, { pulls: [merged()], checks: { [HEAD]: passing } });
    await syncNow(request);
    const before = await storedUpdatedAt(SIBLING_TASK_ID);
    await github(request, { pulls: [merged()], checks: { [HEAD]: failing } });

    const fresh = await reread();

    expect(fresh).toMatchObject({ state: "merged", ci: "failure", ciLabel: "e2e", ciPassed: false });
    expect(await storedLink(request)).toMatchObject({ number: 41, state: "merged", ci: "failure", ciPassed: false });
    expect(await storedUpdatedAt(SIBLING_TASK_ID)).toBe(before);

    await syncNow(request);
    expect(await storedLink(request)).toMatchObject({ ci: "failure" });
  });
});

/** BP-1319. The badge said "checks passed" above a line that said nothing ran. */
test("a build where every check was skipped reads as nothing ran on the card, in the list and on the task", async ({ page, request }) => {
  const skipped = { check_runs: ["skipped", "neutral"].map((conclusion) => ({ name: conclusion, status: "completed", conclusion })) };
  await github(request, { pulls: [pull()], checks: { [HEAD]: skipped } });
  await syncNow(request);

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}`);
  await expect(state(page)).toHaveAttribute("data-look", "notPassed");
  await expect(state(page).getByText(/· nothing ran in CI$/)).toBeAttached();

  await openTheList(page);
  await expect(badge(page)).toHaveAttribute("data-look", "notPassed");
  await expect(badge(page)).toHaveAccessibleName(/nothing ran in CI/);

  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`);
  await expect(state(page)).toHaveAttribute("data-look", "notPassed");
  await expect(state(page)).toContainText("nothing ran in CI");
});

/** BP-1311. A job nobody requires was cancelled, every required check passed, and the badge was red. */
test.describe("a base branch that requires checks", () => {
  const onMain = pull({ base: { ref: "main" } });
  const requires = (...contexts: string[]) => ({
    main: [
      {
        type: "required_status_checks",
        parameters: { strict_required_status_checks_policy: false, required_status_checks: contexts.map((context) => ({ context })) },
      },
    ],
  });
  const cancelled = { name: "macOS", status: "completed", conclusion: "cancelled" };
  const gate = { name: "CI passed", status: "completed", conclusion: "success" };

  test("is green when the required check passed and a job nobody requires was cancelled", async ({ page, request }) => {
    await signIn(page);
    const checks = { [HEAD]: { check_runs: [cancelled, gate] } };

    await github(request, { pulls: [onMain], checks });
    await syncNow(request);
    await page.goto(`/projects/${PROJECT_KEY}`);
    await expect(state(page)).toHaveAttribute("data-look", "failure");
    await expect(state(page).getByText(/macOS failed/)).toBeAttached();

    await github(request, { pulls: [onMain], checks, rules: requires("CI passed") });
    await syncNow(request);
    await page.goto(`/projects/${PROJECT_KEY}`);
    await expect(state(page)).toHaveAttribute("data-look", "success");
    await expect(state(page).getByText(/· CI passed$/)).toBeAttached();
    expect(await storedLink(request)).toMatchObject({ ci: "success", ciPassed: true });

    const asked = await askedFor(request);
    expect(asked.filter((path) => path.includes("branches/"))).toEqual([
      "/repos/example/board/rules/branches/main",
      "/repos/example/board/branches/main",
    ]);
  });

  test("is green when it was cancelled and a newer run of the same workflow passed, and asks which workflow only once", async ({ page, request }) => {
    const suite = Date.now();
    const ran = (id: number, conclusion: string | null) => ({
      name: "CI passed",
      status: conclusion ? "completed" : "in_progress",
      conclusion,
      check_suite: { id },
    });
    const workflowRuns = { [HEAD]: [suite + 1, suite].map((id) => ({ check_suite_id: id, workflow_id: 7, event: "pull_request" })) };
    const scenario = { pulls: [onMain], rules: requires("CI passed"), workflowRuns };
    const look = async (newest: string | null, first = suite) => {
      await github(request, { ...scenario, checks: { [HEAD]: { check_runs: [ran(first + 1, newest), ran(first, "cancelled")] } } });
      await syncNow(request);
      await page.goto(`/projects/${PROJECT_KEY}`);
      return (await askedFor(request)).filter((path) => path.endsWith("/actions/runs")).length;
    };

    await signIn(page);
    expect(await look(null)).toBe(1);
    await expect(state(page)).toHaveAttribute("data-look", "running");
    expect(await look("success")).toBe(0);
    await expect(state(page)).toHaveAttribute("data-look", "success");
    expect(await storedLink(request)).toMatchObject({ ci: "success", ciPassed: true });

    // GitHub does not list these two yet, so which one counts is not known, whatever was stored
    expect(await look("success", suite + 2)).toBe(1);
    await expect(state(page)).toHaveAttribute("data-look", "unknown");
    await expect(state(page).getByText(/checks not read/)).toBeAttached();
  });

  test("waits for the required check by name while it has not reported", async ({ page, request }) => {
    await github(request, { pulls: [onMain], checks: { [HEAD]: passing }, rules: requires("CI passed") });
    await syncNow(request);

    await signIn(page);
    await page.goto(`/projects/${PROJECT_KEY}`);
    await expect(state(page)).toHaveAttribute("data-look", "running");
    await expect(state(page).getByText(/not reported: CI passed/)).toBeAttached();
    expect(await storedLink(request)).toMatchObject({ ci: "running", ciPassed: false });
  });

  test("is judged by every check when the token may not read what is required", async ({ request }) => {
    await github(request, {
      pulls: [onMain],
      checks: { [HEAD]: { check_runs: [cancelled, gate] } },
      rules: requires("CI passed"),
      rulesRefusedWith: 403,
    });
    await syncNow(request);

    expect(await storedLink(request)).toMatchObject({ ci: "failure", ciLabel: "macOS", ciPassed: false });
  });

  test("keeps the last answer while GitHub does not say what is required", async ({ request }) => {
    const checks = { [HEAD]: { check_runs: [cancelled, gate] } };
    await github(request, { pulls: [onMain], checks, rules: requires("CI passed") });
    await syncNow(request);
    const before = await storedLink(request);
    expect(before).toMatchObject({ ci: "success", ciPassed: true });

    await github(request, { pulls: [onMain], checks, rulesRefusedWith: 502 });
    expect(await syncNow(request)).toMatchObject({ tasksWritten: 0 });
    expect(await storedLink(request)).toEqual(before);
  });
});

async function storedLink(request: APIRequestContext) {
  const response = await request.get(`/api/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`, { headers: ADMIN_AUTH });
  expect(response.status()).toBe(200);
  const { linkedPRs } = await response.json();
  expect(linkedPRs).toHaveLength(1);
  return linkedPRs[0];
}

/** No route calls it yet, so it runs here against the same database and the same stub. */
async function reread() {
  process.env.ENCRYPTION_KEY = E2E_ENCRYPTION_KEY;
  process.env.GITHUB_API_BASE_URL = GITHUB_STUB_URL;
  const [{ rereadPullRequest }, { scopedToDefaultOrganisation }] = await Promise.all([
    import("@/lib/github-sync"),
    import("@/lib/db-scope"),
  ]);
  await mongoose.connect(E2E_MONGODB_URI);
  try {
    const db = scopedToDefaultOrganisation();
    const project = await db.Project.findById(PROJECT_ID).lean();
    const task = await db.Task.findById(SIBLING_TASK_ID);
    return await rereadPullRequest(db, project!, task!.linkedPRs[0]);
  } finally {
    await mongoose.disconnect();
  }
}

/**
 * The manual refresh, end to end: the badge is red, the build is fixed, and the person looking at
 * the task asks again without leaving it.
 */
test("refreshing a task picks up a build that has since gone green", async ({ page, request }) => {
  await github(request, { pulls: [pull()], checks: { [HEAD]: failing } });
  await syncNow(request);

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`);
  await expect(page.getByTestId("pr-state")).toHaveAttribute("data-look", "failure");
  await expect(page.getByTestId("pr-state")).toContainText("e2e failed");

  await github(request, { pulls: [pull()], checks: { [HEAD]: passing } });
  const refreshed = page.waitForResponse(
    (r) => new URL(r.url()).pathname === `/api/projects/${PROJECT_KEY}/github/sync` && r.status() === 200
  );
  await page.getByRole("button", { name: "Refresh PR status" }).click();
  await refreshed;

  await expect(page.getByTestId("pr-state")).toHaveAttribute("data-look", "success");
  await expect(page.getByTestId("pr-state")).toContainText("e2e passed");
});

// The refusal a person sees when the project has no token to ask with — the message the route
// gave, not one the screen invented
test("a refused refresh says which refusal it was", async ({ page, request }) => {
  await github(request, { pulls: [pull()], checks: { [HEAD]: passing } });
  await syncNow(request);
  await seedRepository({ repositoryUrl: REPO, githubToken: "" });

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${SIBLING_TASK_NUMBER}`);
  await page.getByRole("button", { name: "Refresh PR status" }).click();

  await expect(
    page.getByText("A repository URL and a GitHub token must be configured in project settings")
  ).toBeVisible();
});

/**
 * An open pull request nothing has run against reads as open — not as unknown, and not as green.
 *
 * Narrower than it first looks, and the comment that stood here overclaimed it: a sync writes
 * `ci: "none"`, so what this drives is the `!== "none"` half of `pullRequestLook`. The absent-`ci`
 * half — every link stored before BP-443, and every GitLab link (`gitlab-activity.spec.ts` syncs
 * one, but GitLab links carry no `ci`) — is pinned in `PullRequestBadge.test.tsx`.
 */
test("a pull request nothing has run against reads as open", async ({ page, request }) => {
  await github(request, { pulls: [pull()], checks: { [HEAD]: { check_runs: [] } } });
  await syncNow(request);

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}`);

  await expect(state(page)).toHaveAttribute("data-look", "open");
  await expect(state(page).getByText(/· open$/)).toBeAttached();
});

test("the sync reaches the stub and not the real GitHub", async ({ request }) => {
  await github(request, { pulls: [pull()], checks: { [HEAD]: passing } });

  const body = await syncNow(request);

  expect(body).toMatchObject({ synced: true, prsFound: 1, tasksLinked: 1, prsLinked: 1 });
  expect(await askedFor(request)).toContain("/repos/example/board/pulls");
});

/**
 * The project's token has to reach GitHub, and nothing in the repository saw it before: the stub
 * ignored the header, and against real GitHub a missing one is a 401 that `fetchChecks` swallows
 * into `unknown` — a silently grey board, which is the failure `unknown` exists to make visible.
 */
test("every request carries the project's own token", async ({ request }) => {
  await github(request, { pulls: [pull()], checks: { [HEAD]: passing } });
  await syncNow(request);

  const carried = await bearers(request);

  expect(carried.length).toBeGreaterThan(0);
  expect(new Set(carried)).toEqual(new Set([`Bearer ${SEEDED_TOKEN}`]));
});

/**
 * The reason `unchanged()` exists, pinned where it can actually be observed.
 *
 * `taskSchema` has `timestamps: true` and Mongoose appends `$set: { updatedAt: now }` to a pipeline
 * update, so a sync that wrote unconditionally moved every linked task to "just now" every five
 * minutes. The dashboard reads `updatedAt` on a done task as the date it was finished, and My
 * Tasks, search and suggestions all sort by it.
 *
 * Every unit test of this mocks `Task.updateOne`, so none of them can see a timestamp move. This
 * one runs against the real database and the real schema, which is the only place the claim is
 * falsifiable.
 */
test("syncing twice over the same pull requests does not touch the task", async ({ request }) => {
  await github(request, { pulls: [pull()], checks: { [HEAD]: passing } });
  const first = await syncNow(request);
  expect(first).toMatchObject({ prsLinked: 1, tasksWritten: 1 });
  const after = await storedUpdatedAt(SIBLING_TASK_ID);

  // A second later, so a moved timestamp is a different number rather than the same millisecond
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const second = await syncNow(request);

  expect(second).toMatchObject({ prsLinked: 1, tasksWritten: 0 });
  expect(await storedUpdatedAt(SIBLING_TASK_ID)).toBe(after);
});

/**
 * The control for the test above, and the half of it BP-627 turned around.
 *
 * A sync that genuinely learned something still **writes** — `tasksWritten: 1`, and the badge on
 * the board goes red — and that is what keeps the test above from being vacuous. What it no longer
 * does is move `updatedAt`: `stats/route.ts:70,147` reads a done task's `updatedAt` as the day the
 * work finished, so a check an app posts hours after a merge moved that task onto this week's
 * chart, with nobody having touched it. `writeProviderLinks` carries the whole argument, including
 * what suppressing it costs; BP-628 is where "should a link change earn an activity row" lives.
 *
 * The write is now proved by the write and by the screen rather than by the stamp, which is the
 * stronger pair anyway — a timestamp moving never said WHAT had been written.
 */
test("a build going red writes, and does not stamp the task as edited", async ({ page, request }) => {
  await github(request, { pulls: [pull()], checks: { [HEAD]: passing } });
  await syncNow(request);
  const after = await storedUpdatedAt(SIBLING_TASK_ID);

  await new Promise((resolve) => setTimeout(resolve, 1100));
  await github(request, { pulls: [pull()], checks: { [HEAD]: failing } });

  expect(await syncNow(request)).toMatchObject({ tasksWritten: 1 });
  expect(await storedUpdatedAt(SIBLING_TASK_ID)).toBe(after);

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}`);
  await expect(state(page)).toHaveAttribute("data-look", "failure");
});
