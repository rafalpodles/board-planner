import type { Types } from "mongoose";
import type { DataMigration } from "@/lib/migrations";
import { projectRepositoryUrl } from "@/lib/repository";

type StoredProject = {
  _id: Types.ObjectId;
  repositoryUrl?: string;
  githubRepo?: string;
  gitlabRepo?: string;
  gitlabHost?: string;
};

const NO_URL = { $or: [{ repositoryUrl: null }, { repositoryUrl: /^\s*$/ }] };

export const repositoryUrl: DataMigration = {
  id: "0003-repository-url",
  phase: "after",
  async up(db) {
    const counts = { filled: 0, alreadySet: 0, noRepository: 0, githubKeptOverGitlab: 0 };
    const projects = await db.Project.find({}).select("repositoryUrl githubRepo gitlabRepo gitlabHost").lean<StoredProject[]>();
    for (const project of projects) {
      if (project.repositoryUrl?.trim()) {
        counts.alreadySet += 1;
        continue;
      }
      const url = projectRepositoryUrl({ githubRepo: project.githubRepo, gitlabRepo: project.gitlabRepo, gitlabHost: project.gitlabHost });
      if (!url) {
        counts.noRepository += 1;
        continue;
      }
      const written = await db.Project.updateOne({ _id: project._id, ...NO_URL }, { $set: { repositoryUrl: url } });
      counts.filled += written.modifiedCount;
      if (written.modifiedCount === 1 && project.githubRepo?.trim() && project.gitlabRepo?.trim()) {
        console.log(`Migration 0003-repository-url: project ${project._id} kept ${project.githubRepo.trim()} over ${project.gitlabRepo.trim()}`);
        counts.githubKeptOverGitlab += 1;
      }
    }
    return counts;
  },
};
