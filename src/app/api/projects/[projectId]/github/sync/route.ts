import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { GitHubTokenRejected, syncGithubPullRequests } from "@/lib/github-sync";
import { GitHubRateLimited, GitHubRefused } from "@/lib/github";
import { BlockedDestinationError } from "@/lib/safe-fetch";
import { withProjectPermission } from "@/lib/middleware";
import { syncGithubDeployments } from "@/lib/github-deployments";
import { getOrganisation } from "@/lib/organisation";
import { can } from "@/lib/entitlements";
import { isDatabaseUnreachable } from "@/lib/db-errors";

// The library already keeps GitHub's own body out of the message (see `refusal`); this is the
// last cap before it reaches a toast.
function firstLine(err: unknown): string {
  const message = err instanceof Error ? err.message : "no answer";
  return message.split("\n")[0].slice(0, 200);
}

function spokeForGitHub(err: unknown): boolean {
  if (err instanceof GitHubRefused || err instanceof GitHubRateLimited || err instanceof BlockedDestinationError) return true;
  if (err instanceof TypeError && err.message === "fetch failed") return true;
  if (err instanceof SyntaxError) return true;
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

export const POST = withProjectPermission("repository.sync", async (request, { params, user, db }) => {
  const { projectId } = await params;
  await connectDB();

  // Optional, and the task detail's Refresh is the only caller that sends it: the sync still reads
  // every pull request, but only the named task may be moved out of review by it.
  const body = await request.json().catch(() => ({}));
  const transitionOnly =
    typeof body?.taskNumber === "number" && Number.isInteger(body.taskNumber)
      ? body.taskNumber
      : undefined;

  const project = await db.Project.findById(projectId).lean();
  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  // The person asking is what earns the auto-transition: a background tick passes null and moves
  // nothing, because a column change with an invented author is a history row nobody can explain.
  // Caught here rather than left to escape. `fetchPullRequests` throws on every non-ok answer from
  // GitHub — a wrong token, a rate limit, a renamed repository, a timeout — and an uncaught throw
  // is a 500 whose body is not JSON. The client then falls back to `res.statusText`, which under
  // HTTP/2 is empty by definition: on Railway that is a red toast with no words in it.
  // Only GitHub's own failures answer 502, which the client hears as a third party's word; the
  // database going away escapes to the middleware's 503.
  let result: Awaited<ReturnType<typeof syncGithubPullRequests>>;
  try {
    result = await syncGithubPullRequests(db, project, String(user._id), transitionOnly);
  } catch (err) {
    if (isDatabaseUnreachable(err)) throw err;
    if (err instanceof GitHubTokenRejected) {
      return NextResponse.json(
        { error: "GitHub rejected this project's token: it has expired or was revoked. Paste a new one." },
        { status: 502 }
      );
    }
    console.error("GitHub sync failed:", err);
    if (spokeForGitHub(err)) {
      return NextResponse.json({ error: `GitHub could not be reached: ${firstLine(err)}` }, { status: 502 });
    }
    return NextResponse.json({ error: `The sync failed: ${firstLine(err)}` }, { status: 500 });
  }
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  const { ok: _ok, ...counts } = result;
  if (!can(await getOrganisation(db.organisation), "reports.insights")) {
    return NextResponse.json({ synced: true, ...counts });
  }
  // A deployment failure must not undo a pull-request sync that already landed
  const deployments = await syncGithubDeployments(db, project, new Date(), { askedByPerson: true }).catch((err: unknown) => {
    console.error("GitHub deployment sync failed:", err);
    return { ran: false as const, reason: "failed" as const, error: firstLine(err) };
  });
  return NextResponse.json({ synced: true, ...counts, deployments });
});
