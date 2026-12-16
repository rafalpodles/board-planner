import mongoose, { Schema, Model } from "mongoose";
import { IPmMessage, IPmProposal, PmMessageTrigger, PM_PROPOSAL_STATES, PM_TRIGGER_TYPES } from "@/types";
import { withOrganisation } from "@/lib/organisation-field";

// Separate schema: an inline subdocument with a field named "type" collides with Mongoose's typeKey
const triggerSchema = new Schema<PmMessageTrigger>(
  {
    type: { type: String, enum: PM_TRIGGER_TYPES, default: "chat" },
    taskKey: { type: String, default: "" },
  },
  { _id: false }
);

const proposalSchema = new Schema<IPmProposal>(
  {
    status: { type: String, enum: PM_PROPOSAL_STATES, default: "pending" },
    operations: {
      type: [{
        kind: { type: String, required: true },
        args: { type: Schema.Types.Mixed, default: {} },
        summary: { type: String, default: "" },
        applied: { type: Boolean, default: false },
      }],
      default: [],
    },
    decidedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    decidedAt: { type: Date, default: null },
    error: { type: String, default: "" },
  },
  { _id: false }
);

const pmMessageSchema = new Schema<IPmMessage>(
  {
    project: { type: Schema.Types.ObjectId, ref: "Project", required: true },
    role: { type: String, enum: ["user", "assistant"], required: true },
    content: { type: String, default: "" },
    usage: {
      /** True when the turn stopped because it ran out of steps, not because it was finished */
      hitStepLimit: { type: Boolean, default: false },
    },
    actions: {
      type: [{
        tool: { type: String, required: true },
        taskKey: { type: String },
        summary: { type: String, default: "" },
        at: { type: Date, default: Date.now },
      }],
      default: [],
    },
    proposal: { type: proposalSchema, default: null },
    attachments: {
      type: [{
        fileId: { type: String, required: true },
        mimeType: { type: String, required: true },
        width: { type: Number },
        height: { type: Number },
        bytes: { type: Number },
      }],
      default: [],
    },
    trigger: {
      type: triggerSchema,
      default: () => ({ type: "chat", taskKey: "" }),
    },
    triggeredBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

pmMessageSchema.index({ project: 1, createdAt: -1 });
// The organisation's turns in a month, for its AI usage in Settings
pmMessageSchema.index({ organisation: 1, role: 1, createdAt: -1 });
// Threads are read per user, newest first, with _id as the paging cursor
pmMessageSchema.index({ project: 1, triggeredBy: 1, _id: -1 });

withOrganisation(pmMessageSchema);

export const PmMessage: Model<IPmMessage> =
  mongoose.models.PmMessage || mongoose.model<IPmMessage>("PmMessage", pmMessageSchema);
