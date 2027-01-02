import mongoose, { Schema, Model, Types } from "mongoose";
import { withOrganisation } from "@/lib/organisation-field";

export interface IGithubReread {
  _id: Types.ObjectId;
  project: Types.ObjectId;
  /** As the delivery spelled it, lower case: a renamed repository speaks under its new name */
  repository: string;
  sha: string;
  /** Pull requests a delivery was about: read whether or not a task holds them yet */
  pulls: number[];
  /** Pull requests a check named beside its commit: read only when a task holds them */
  mentioned: number[];
  /** Deliveries no reread has answered yet */
  asked: number;
  /** The newest delivery, which is the one that gets the result */
  delivery: string;
  leaseId: string;
  leaseUntil: Date | null;
  expiresAt: Date;
}

const githubRereadSchema = new Schema<IGithubReread>({
  project: { type: Schema.Types.ObjectId, ref: "Project", required: true },
  repository: { type: String, required: true },
  sha: { type: String, required: true },
  pulls: { type: [Number], default: [] },
  mentioned: { type: [Number], default: [] },
  asked: { type: Number, default: 0 },
  delivery: { type: String, default: "" },
  leaseId: { type: String, default: "" },
  leaseUntil: { type: Date, default: null },
  expiresAt: { type: Date, required: true },
});

githubRereadSchema.index({ project: 1, repository: 1, sha: 1, organisation: 1 }, { unique: true });
githubRereadSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

withOrganisation(githubRereadSchema);

export const GithubReread: Model<IGithubReread> =
  mongoose.models.GithubReread || mongoose.model<IGithubReread>("GithubReread", githubRereadSchema);
