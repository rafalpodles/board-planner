import mongoose, { Schema, Model } from "mongoose";
import type { IPullRequestApproval } from "@/types";
import { withOrganisation } from "@/lib/organisation-field";

const pullRequestApprovalSchema = new Schema<IPullRequestApproval>({
  project: { type: Schema.Types.ObjectId, ref: "Project", required: true },
  pullRequest: { type: String, required: true },
  url: { type: String, required: true },
  commit: { type: String, required: true },
  baseBranch: { type: String, default: null },
  user: { type: Schema.Types.ObjectId, ref: "User", required: true },
  approvedAt: { type: Date, required: true },
});

pullRequestApprovalSchema.index({ project: 1, pullRequest: 1, organisation: 1 }, { unique: true });

withOrganisation(pullRequestApprovalSchema);

export const PullRequestApproval: Model<IPullRequestApproval> =
  mongoose.models.PullRequestApproval || mongoose.model<IPullRequestApproval>("PullRequestApproval", pullRequestApprovalSchema);
