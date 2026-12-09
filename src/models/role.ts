import mongoose, { Schema, Model, Types } from "mongoose";
import { GRANT_RELATIONS, type GrantRelation } from "@/types";
import { PERMISSIONS, ROLE_NAME_MAX, type Permission } from "@/lib/permissions";
import { withOrganisation } from "@/lib/organisation-field";

export interface IRole {
  _id: Types.ObjectId;
  name: string;
  /** The name lower-cased, which is what makes two names the same */
  nameKey: string;
  permissions: Permission[];
  /** The preset it was cloned from, shown beside it */
  basedOn: GrantRelation;
  createdBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const roleSchema = new Schema<IRole>(
  {
    name: { type: String, required: true, trim: true, maxlength: ROLE_NAME_MAX },
    nameKey: { type: String, required: true },
    permissions: { type: [{ type: String, enum: PERMISSIONS }], default: [] },
    basedOn: { type: String, enum: GRANT_RELATIONS, required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

roleSchema.index({ nameKey: 1, organisation: 1 }, { unique: true });

withOrganisation(roleSchema);

export const Role: Model<IRole> = mongoose.models.Role || mongoose.model<IRole>("Role", roleSchema);
