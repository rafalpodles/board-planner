import mongoose, { Schema, Model, Types } from "mongoose";
import { withOrganisation } from "@/lib/organisation-field";

export interface ITrackerSync {
  _id: Types.ObjectId;
  project: Types.ObjectId;
  source: string;
  /** What the cursor was read from; a board pointed elsewhere starts again */
  target: string;
  /** The last change on the other side that was read, by that side's clock */
  cursor: Date | null;
  /** The first read, which can take several rounds, is over */
  caughtUp: boolean;
  lockId: string;
  lockedUntil: Date | null;
}

const trackerSyncSchema = new Schema<ITrackerSync>({
  project: { type: Schema.Types.ObjectId, ref: "Project", required: true },
  source: { type: String, required: true },
  target: { type: String, default: "" },
  cursor: { type: Date, default: null },
  caughtUp: { type: Boolean, default: false },
  lockId: { type: String, default: "" },
  lockedUntil: { type: Date, default: null },
});

trackerSyncSchema.index({ project: 1, source: 1, organisation: 1 }, { unique: true });

withOrganisation(trackerSyncSchema);

export const TrackerSync: Model<ITrackerSync> =
  mongoose.models.TrackerSync || mongoose.model<ITrackerSync>("TrackerSync", trackerSyncSchema);
