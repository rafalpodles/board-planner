import mongoose, { Schema, Model } from "mongoose";
import { IWorker } from "@/types";
import { withOrganisation } from "@/lib/organisation-field";

const workerSchema = new Schema<IWorker>(
  {
    // maxlengths are backstops above the routes' own bounds, so a writer that forgets one is still bounded
    name: { type: String, required: true, trim: true, maxlength: 500 },
    host: { type: String, default: "", maxlength: 500 },
    platform: { type: String, default: "", maxlength: 200 },
    version: { type: String, default: "", maxlength: 200 },
    protocolVersion: { type: Number, required: true },
    // What the worker said it can do (`capabilitiesOf` bounds and cleans it before it is written)
    capabilities: { type: [String], default: [] },
    credentialHash: { type: String, required: true, select: false },
    // Reported by the worker, never set from the server: this is what that machine says it has
    // on disk. The path is here only so an operator can see which checkout was used.
    repos: {
      type: [{
        remote: { type: String, required: true, trim: true, maxlength: 2000 },
        path: { type: String, required: true, trim: true, maxlength: 2000 },
      }],
      default: [],
      validate: { validator: (repos: unknown[]) => repos.length <= 1000, message: "Too many reported repositories" },
    },
    // The person this machine belongs to, set from the account that enrolled it. Distinct from
    // `identity` below: identity is which machine acted, owner is whose machine it is. It is also
    // the whole of what this machine may reach — the projects that person can reach, resolved on
    // every call rather than stored, so a revoked grant reaches the machine at once.
    owner: { type: Schema.Types.ObjectId, ref: "User", default: null },
    policy: {
      pollIntervalMs: { type: Number, default: 30_000 },
    },
    // Which policy fields an operator actually set. The schema materialises a default into every
    // other field at creation, so this list is the only record of intent.
    policyOverrides: { type: [String], default: [] },
    enabled: { type: Boolean, default: true },
    lastSeenAt: { type: Date, default: null },
    // Set only from the browser screen, by the person who owns the machine. Deliberately not
    // `default: []` versus absent — see IWorker: "never chosen" and "chose nothing" are different
    // answers, and the second one is a request to remove every checkout.
    desiredProjects: { type: [{ type: Schema.Types.ObjectId, ref: "Project" }], default: undefined },
    // The user record this machine acts as: comment author, assignee, and the name in history.
    // Null only for a worker registered before CP-241 and not seen since.
    identity: { type: Schema.Types.ObjectId, ref: "User", default: null },
    bindingError: { type: String, default: "", maxlength: 5000 },
    gatesRefused: {
      type: [
        new Schema(
          {
            project: { type: Schema.Types.ObjectId, required: true },
            reason: { type: String, default: "", maxlength: 2000 },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    // Null, not an empty pass: a worker too old to report this has not told us it is fine, and a
    // console that showed it green would be the exact "healthy, fails every task" this closes.
    preflight: {
      type: new Schema(
        {
          ok: { type: Boolean, required: true },
          account: { type: String, default: "" },
          checks: {
            type: [
              new Schema(
                {
                  name: { type: String, required: true, trim: true, maxlength: 500 },
                  ok: { type: Boolean, required: true },
                  // Passed, at a cost somebody chose. Absent on every check that has none, so an
                  // older worker's report stays exactly what it was (BP-606).
                  warn: { type: Boolean, default: false },
                  stopsClaims: { type: Boolean },
                  detail: { type: String, default: "", trim: true, maxlength: 2000 },
                },
                { _id: false }
              ),
            ],
            default: [],
          },
          reportedAt: { type: Date, required: true },
        },
        { _id: false }
      ),
      default: null,
    },
    command: { type: String, enum: ["", "pause", "resume", "stop"], default: "" },
    commandIssuedAt: { type: Date, default: null },
    commandAckedAt: { type: Date, default: null },
    halt: {
      type: new Schema(
        {
          paused: { type: Boolean, required: true },
          by: { type: String, enum: ["board", "machine", null], default: null },
          command: { type: String, enum: ["pause", "stop", null], default: null },
          reportedAt: { type: Date, required: true },
        },
        { _id: false }
      ),
      default: null,
    },
  },
  { timestamps: true }
);

workerSchema.index({ name: 1, host: 1, organisation: 1 }, { unique: true });

withOrganisation(workerSchema);

export const Worker: Model<IWorker> =
  mongoose.models.Worker || mongoose.model<IWorker>("Worker", workerSchema);
