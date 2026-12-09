import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { fetchTaskBranches, fetchTaskCommits, parseGitlabRepo } from "@/lib/gitlab";
import { decryptSecret } from "@/lib/encryption";
import { projectRepositoryUrl, repositoryProvider } from "@/lib/repository";

export const GET = withProjectPermission("project.read", async (_request, { params, db }) => {
  const { projectId, taskId } = await params;
  await connectDB();

  const project = await db.Project.findById(projectId, "key repositoryUrl githubRepo gitlabRepo gitlabHost gitlabToken").lean();
  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  const task = await db.Task.findOne({ _id: taskId, project: projectId }, "taskNumber").lean();
  if (!task) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }

  const projectPath =
    repositoryProvider(project) === "gitlab" ? parseGitlabRepo(projectRepositoryUrl(project)) : null;
  if (!projectPath || !project.gitlabToken) {
    return NextResponse.json({ configured: false, branches: [], commits: [] });
  }

  const host = project.gitlabHost || "https://gitlab.com";
  let token: string;
  try {
    token = decryptSecret(project.gitlabToken, db.organisation);
  } catch {
    return NextResponse.json(
      { error: "The stored GitLab token can no longer be read. Enter it again in project settings." },
      { status: 502 }
    );
  }
  const taskKey = `${project.key}-${task.taskNumber}`;

  // Commit search needs GitLab's search feature; a repo without it should still
  // show branches rather than failing the whole panel
  const [branches, commits] = await Promise.allSettled([
    fetchTaskBranches(host, projectPath, token, taskKey),
    fetchTaskCommits(host, projectPath, token, taskKey),
  ]);

  if (branches.status === "rejected" && commits.status === "rejected") {
    return NextResponse.json(
      { error: branches.reason instanceof Error ? branches.reason.message : "GitLab request failed" },
      { status: 502 }
    );
  }

  return NextResponse.json({
    configured: true,
    branches: branches.status === "fulfilled" ? branches.value : [],
    commits: commits.status === "fulfilled" ? commits.value : [],
    partialError:
      branches.status === "rejected"
        ? "Could not load branches"
        : commits.status === "rejected"
          ? "Could not load commits"
          : null,
  });
});
