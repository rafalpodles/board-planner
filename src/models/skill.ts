import mongoose, { Schema, Model } from "mongoose";
import { ISkill, ISkillVersion, SKILL_SOURCES } from "@/types";
import { withOrganisation } from "@/lib/organisation-field";

const skillFileSchema = new Schema(
  {
    path: { type: String, required: true },
    text: { type: String, default: "" },
  },
  { _id: false }
);

const versionFields = {
  name: { type: String, required: true },
  description: { type: String, default: "" },
  files: { type: [skillFileSchema], default: [] },
  source: {
    kind: { type: String, enum: SKILL_SOURCES, default: "manual" as const },
    address: { type: String, default: "" },
    ref: { type: String },
    path: { type: String },
    commit: { type: String, default: "" },
  },
  revision: { type: Number, default: 1 },
  editedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  editedAt: { type: Date, default: Date.now },
};

const skillSchema = new Schema<ISkill>(
  {
    ...versionFields,
    previous: { type: new Schema<ISkillVersion>(versionFields, { _id: false }), default: null },
  },
  { timestamps: true }
);

skillSchema.index({ name: 1, organisation: 1 }, { unique: true });

withOrganisation(skillSchema);

export const Skill: Model<ISkill> = mongoose.models.Skill || mongoose.model<ISkill>("Skill", skillSchema);
