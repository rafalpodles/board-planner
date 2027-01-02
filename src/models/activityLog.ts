import mongoose, { Schema, Model } from "mongoose";
import { ACTIVITY_SOURCES, IActivityLog } from "@/types";
import { withOrganisation } from "@/lib/organisation-field";
import { generatedBySchema } from "@/lib/ai-generated";
import { SOURCE_DETAIL_MAX_LENGTH } from "@/lib/activity-source";

const ACTIONS = [
  "created",
  "updated",
  "status_changed",
  "comment_added",
  "comment_edited",
  "comment_deleted",
  "pr_linked",
  "pr_unlinked",
  "link_added",
  "link_removed",
  "archived",
  "unarchived",
  "handover_accepted",
  "hold_taken",
  "hold_taken_over",
  "hold_resumed",
  "hold_released",
  "hold_taken_back",
  "rule_refused",
  "rule_overridden",
  "question_answered",
  "approval_given",
  "approval_withdrawn",
  "stop_asked",
  "plan_approved",
  "plan_rejected",
  "sent_back",
  "criterion_added",
  "criterion_removed",
  "criterion_edited",
  "criterion_checked",
  "criterion_unchecked",
];

const activityLogSchema = new Schema<IActivityLog>(
  {
    task: {
      type: Schema.Types.ObjectId,
      ref: "Task",
      required: true,
    },
    project: {
      type: Schema.Types.ObjectId,
      ref: "Project",
      required: true,
    },
    // Optional, and only for the two `pr_*` actions: a scheduled sync has nobody to name, and a
    // borrowed name would be a history row that cannot be asked about (BP-628).
    user: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    action: {
      type: String,
      enum: ACTIONS,
      required: true,
    },
    field: {
      type: String,
      default: "",
    },
    oldValue: {
      type: String,
      default: "",
    },
    newValue: {
      type: String,
      default: "",
    },
    customField: {
      type: Boolean,
      default: false,
    },
    fieldType: {
      type: String,
      default: "",
    },
    generatedBy: { type: generatedBySchema, default: undefined },
    source: { type: String, enum: ACTIVITY_SOURCES, immutable: true },
    sourceDetail: { type: String, maxlength: SOURCE_DETAIL_MAX_LENGTH, immutable: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

activityLogSchema.index({ task: 1, createdAt: -1 });
activityLogSchema.index({ task: 1, createdAt: -1, _id: -1 });
activityLogSchema.index({ project: 1, action: 1, createdAt: 1 });
// An account export reads what one person did, across every task
activityLogSchema.index({ user: 1, createdAt: -1 });

withOrganisation(activityLogSchema);

export const ActivityLog: Model<IActivityLog> =
  mongoose.models.ActivityLog ||
  mongoose.model<IActivityLog>("ActivityLog", activityLogSchema);
