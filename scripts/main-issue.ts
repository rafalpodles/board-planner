/**
 * Keeps one GitHub issue open while CI on main is red: opened by the first red run, commented on by each
 * one after it, closed by the first green one. $RESULT is how "CI passed" ended. A run that is not the
 * newest finished one says nothing, or re-running an old one could close the issue about a newer.
 */
export const TITLE = "CI on main is red";
const BOT = "github-actions[bot]";

const { RESULT, GITHUB_API_URL, GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_REPOSITORY_OWNER, GITHUB_TOKEN } = process.env;
const { GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_RUN_NUMBER, GITHUB_SHA } = process.env;

interface Issue {
  number: number;
  title: string;
  user: { login: string } | null;
  pull_request?: unknown;
}

type Ended = { conclusion: string | null };

async function github<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const url = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}${path}`;
  const response = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`${method} ${url} answered ${response.status}`);
  return (await response.json()) as T;
}

async function newerRunHasSpoken(): Promise<boolean> {
  const { workflow_runs } = await github<{ workflow_runs: (Ended & { run_number: number })[] }>(
    "/actions/workflows/ci.yml/runs?branch=main&status=completed&per_page=50"
  );
  return workflow_runs.some((run) => run.run_number > Number(GITHUB_RUN_NUMBER) && ["success", "failure"].includes(run.conclusion ?? ""));
}

async function failedJobs(): Promise<string[]> {
  const { jobs } = await github<{ jobs: (Ended & { name: string })[] }>(
    `/actions/runs/${GITHUB_RUN_ID}/attempts/${GITHUB_RUN_ATTEMPT}/jobs?per_page=100`
  );
  return jobs
    .filter(({ name, conclusion }) => name !== "CI passed" && conclusion && !["success", "skipped"].includes(conclusion))
    .map(({ name, conclusion }) => `- ${name}: ${conclusion}`);
}

async function main() {
  if (RESULT !== "success" && RESULT !== "failure") return;
  if (await newerRunHasSpoken()) return;

  const run = `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`;
  const open = (await github<Issue[]>(`/issues?state=open&creator=${encodeURIComponent(BOT)}&per_page=100`)).filter(
    ({ title, user, pull_request }) => title === TITLE && user?.login === BOT && !pull_request
  );

  if (RESULT === "success") {
    for (const { number } of open) {
      await github(`/issues/${number}/comments`, "POST", { body: `Green again at ${GITHUB_SHA}: ${run}` });
      await github(`/issues/${number}`, "PATCH", { state: "closed" });
    }
    return;
  }

  const jobs = await failedJobs().catch(() => ["- the list of jobs could not be read"]);
  const body = [`Red at ${GITHUB_SHA}: ${run}`, "", ...jobs].join("\n");
  if (open.length > 0) await github(`/issues/${open[0].number}/comments`, "POST", { body });
  else await github("/issues", "POST", { title: TITLE, body, assignees: [GITHUB_REPOSITORY_OWNER] });
}

if (import.meta.main) await main();
