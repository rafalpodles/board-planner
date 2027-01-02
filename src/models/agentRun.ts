import mongoose, { Schema, Model } from "mongoose";
import { AGENT_RUN_OUTCOMES, IAgentRun, RUN_CHECK_RESULTS, RUN_SKILL_SOURCES, RunSkill, SentTaskContext } from "@/types";
import { withOrganisation } from "@/lib/organisation-field";

const checkSchema = new Schema(
  { name: { type: String, required: true }, result: { type: String, enum: RUN_CHECK_RESULTS, required: true } },
  { _id: false }
);
const pullRequestSchema = new Schema(
  {
    url: { type: String, required: true },
    commit: { type: String, default: "" },
    checks: { type: [checkSchema], default: undefined },
  },
  { _id: false }
);

const pushedCommitSchema = new Schema(
  {
    commit: { type: String, required: true },
    repository: { type: String },
    checks: { type: [checkSchema], default: undefined },
  },
  { _id: false }
);

const taskContextSchema = new Schema<SentTaskContext>(
  { epic: Boolean, links: Number, fields: Number, cut: Boolean, characters: Number },
  { _id: false }
);

const skillSchema = new Schema<RunSkill>(
  {
    name: { type: String, required: true },
    source: {
      kind: { type: String, enum: RUN_SKILL_SOURCES, required: true },
      address: { type: String, default: "" },
      ref: { type: String },
      path: { type: String },
      commit: { type: String, default: "" },
    },
    revision: { type: Number },
  },
  { _id: false }
);

// A finished run used to leave nothing behind: execution.runId lives on the task and every exit
// clears it, so the only trace was prose in a comment. This is the durable half.
//
// The agent is stored by name as well as by reference, because an agent can be renamed or deleted
// and a record of what ran must not change when it is. A deleted account's personal agents are the
// exception: their names are what the person wrote, so deleting the account rewrites them.
const agentRunSchema = new Schema<IAgentRun>(
  {
    project: { type: Schema.Types.ObjectId, ref: "Project", required: true },
    task: { type: Schema.Types.ObjectId, ref: "Task", required: true },
    taskKey: { type: String, required: true },
    worker: { type: Schema.Types.ObjectId, ref: "Worker", default: null },
    // Absent on a record a person posted or a worker from before BP-758 sent
    runId: { type: String },

    agent: { type: Schema.Types.ObjectId, ref: "Agent", default: null },
    agentName: { type: String, default: "" },

    outcome: { type: String, enum: AGENT_RUN_OUTCOMES, required: true },
    /** The block that refused, when one did. Its key, so it survives a rename. */
    refusedBy: { type: String, default: "" },
    detail: { type: String, default: "" },

    startedAt: { type: Date, required: true },
    finishedAt: { type: Date, required: true },
    endedAt: { type: Date },
    costUsd: { type: Number, default: 0 },
    costReported: { type: Boolean },
    pullRequests: { type: [pullRequestSchema], default: undefined },
    pushedCommits: { type: [pushedCommitSchema], default: undefined },
    stoppedAtMerge: { type: Boolean },
    repairs: { type: Number },
    repairCostUsd: { type: Number },
    taskContext: { type: taskContextSchema, default: undefined },
    pictures: { type: Number },
    skills: { type: [skillSchema], default: undefined },
    skillsUnsupported: { type: Boolean },
    skillsLeftOut: { type: [String], default: undefined },
    rulesUnsupported: { type: Boolean },
    rulesLeftOut: { type: Number },
    held: { type: Boolean },
    pullRequestGone: {
      type: new Schema({ url: { type: String, required: true }, state: { type: String, enum: ["merged", "closed"], required: true } }, { _id: false }),
      default: undefined,
    },
  },
  { timestamps: true }
);

agentRunSchema.index({ project: 1, finishedAt: -1 });
agentRunSchema.index({ task: 1 });
// One record per run, so the outbox resending a record it never saw acknowledged stores it once
agentRunSchema.index(
  { task: 1, runId: 1, worker: 1 },
  { unique: true, partialFilterExpression: { runId: { $type: "string" } } }
);
// The fleet console reads across projects, which the compound index above cannot serve
agentRunSchema.index({ finishedAt: -1 });
agentRunSchema.index({ worker: 1 });

withOrganisation(agentRunSchema);

export const AgentRun: Model<IAgentRun> =
  mongoose.models.AgentRun || mongoose.model<IAgentRun>("AgentRun", agentRunSchema);
