import { Types } from "mongoose";
import type { DataMigration } from "@/lib/migrations";
import { projectRepositoryUrl, type RepositoryFields } from "@/lib/repository";
import { MAX_REPOSITORY_URL_LENGTH } from "@/lib/repositories";

type StoredProject = RepositoryFields & { _id: Types.ObjectId };

export const projectRepositories: DataMigration = {
  id: "0001-project-repositories",
  phase: "after",
  async up(db) {
    const counts = { filled: 0, alreadyListed: 0, noRepository: 0, tooLong: 0 };
    const projects = await db.Project.find({}).select("repositoryUrl repositories githubRepo gitlabRepo gitlabHost").lean<StoredProject[]>();
    for (const project of projects) {
      if ((project.repositories ?? []).length > 0) {
        counts.alreadyListed += 1;
        continue;
      }
      const url = projectRepositoryUrl(project);
      if (!url) {
        counts.noRepository += 1;
        continue;
      }
      if (url.length > MAX_REPOSITORY_URL_LENGTH) {
        counts.tooLong += 1;
        continue;
      }
      const filled = await db.Project.updateOne(
        { _id: project._id, $or: [{ repositories: null }, { repositories: { $size: 0 } }] },
        { $set: { repositories: [{ _id: new Types.ObjectId(), url, name: "" }] } }
      );
      counts.filled += filled.modifiedCount;
    }
    return counts;
  },
};
