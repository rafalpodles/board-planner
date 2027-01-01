import mongoose, { Schema, Model, Types } from "mongoose";
import { withOrganisation } from "@/lib/organisation-field";

export const TRACKER_FIELDS = ["title", "status", "priority", "dueDate", "description"] as const;
export type TrackerField = (typeof TRACKER_FIELDS)[number];

/** What each side held when the two last agreed; a side that differs from it has changed since */
export interface FieldBaseline {
  remote: string | null;
  local: string | null;
}

export type TrackerBaseline = Partial<Record<TrackerField, FieldBaseline>>;

export interface ITrackerLink {
  _id: Types.ObjectId;
  project: Types.ObjectId;
  task: Types.ObjectId;
  source: string;
  /** Ids on the other side are only unique within one of its sites */
  site: string;
  externalId: string;
  externalKey: string;
  baseline: TrackerBaseline;
  remoteUpdatedAt: Date | null;
  /** The status a run holding the task kept out, tried again once the run is over */
  heldStatus: string;
  problem: string;
}

const side = { type: String, default: null };
const fieldBaseline = new Schema<FieldBaseline>({ remote: side, local: side }, { _id: false });

const trackerLinkSchema = new Schema<ITrackerLink>({
  project: { type: Schema.Types.ObjectId, ref: "Project", required: true },
  task: { type: Schema.Types.ObjectId, ref: "Task", required: true },
  source: { type: String, required: true },
  site: { type: String, required: true },
  externalId: { type: String, required: true },
  externalKey: { type: String, required: true },
  baseline: Object.fromEntries(TRACKER_FIELDS.map((field) => [field, { type: fieldBaseline, default: undefined }])),
  remoteUpdatedAt: { type: Date, default: null },
  heldStatus: { type: String, default: "" },
  problem: { type: String, default: "" },
});

trackerLinkSchema.index({ project: 1, source: 1, site: 1, externalId: 1, organisation: 1 }, { unique: true });
trackerLinkSchema.index({ project: 1, task: 1 });

withOrganisation(trackerLinkSchema);

export const TrackerLink: Model<ITrackerLink> =
  mongoose.models.TrackerLink || mongoose.model<ITrackerLink>("TrackerLink", trackerLinkSchema);
