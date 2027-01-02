import mongoose, { Schema, Model } from "mongoose";
import { ITask, ITaskHold, ITaskHoldTakenBack, ITaskQuestion, ITaskSentBack, PickedComment, PRIORITIES, DEFAULT_PRIORITY, PLAN_VERDICTS, RECURRENCE_FREQUENCIES, SEND_BACK_REASONS, TASK_DECISION_STATES, TASK_QUESTION_ASKERS, TASK_QUESTION_KINDS, TASK_QUESTION_STATES, TRIAGE_MODES, TRIAGE_OUTCOMES, TRIAGE_STATES } from "@/types";
import { withOrganisation } from "@/lib/organisation-field";
import { externalRefSchema } from "@/lib/import/external-ref";
import { generatedBySchema } from "@/lib/ai-generated";

const holdSchema = new Schema<ITaskHold>(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true },
    client: { type: String, required: true },
    sessionHash: { type: String, default: null, select: false },
    credentialHash: { type: String, required: true, select: false },
    takenAt: { type: Date, required: true },
    renewedAt: { type: Date, required: true },
    question: { type: Schema.Types.ObjectId },
    from: {
      status: { type: String, required: true },
      assignee: { type: Schema.Types.ObjectId, ref: "User", default: null },
      assignedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
      pmAssignedFor: { type: Schema.Types.ObjectId, ref: "User", default: null },
    },
  },
  { _id: false }
);

const holdTakenBackSchema = new Schema<ITaskHoldTakenBack>(
  {
    by: { type: Schema.Types.ObjectId, ref: "User", required: true },
    user: { type: Schema.Types.ObjectId, ref: "User", required: true },
    at: { type: Date, required: true },
    sessionHash: { type: String, default: null, select: false },
    credentialHash: { type: String, required: true, select: false },
    told: { type: Boolean, default: false },
    toldAnother: { type: Boolean, default: false },
  },
  { _id: false }
);

const questionSchema = new Schema<ITaskQuestion>({
  kind: { type: String, enum: TASK_QUESTION_KINDS, required: true },
  askedBy: {
    kind: { type: String, enum: TASK_QUESTION_ASKERS, required: true },
    workerId: { type: String, default: "" },
    runId: { type: String, default: "" },
    step: { type: String, default: "" },
    stepName: { type: String, default: "" },
    stepIndex: { type: Number, default: null },
    workKept: { type: Boolean, default: false },
  },
  text: { type: String, required: true },
  reason: { type: String, default: "" },
  options: { type: [String], default: [] },
  recommended: { type: String, default: "" },
  state: { type: String, enum: TASK_QUESTION_STATES, required: true },
  askedIn: { type: String, required: true },
  returnTo: { type: String, default: "" },
  askedAt: { type: Date, required: true },
  basis: { type: String },
  answer: {
    type: new Schema(
      {
        option: { type: String, default: "" },
        text: { type: String, default: "" },
        by: { type: Schema.Types.ObjectId, ref: "User", required: true },
        at: { type: Date, required: true },
        verdict: { type: String, enum: PLAN_VERDICTS },
        basis: { type: String },
      },
      { _id: false }
    ),
    default: undefined,
  },
});

const pickedCommentSchema = new Schema<PickedComment>(
  {
    author: { type: String, required: true },
    bot: { type: Boolean, default: false },
    place: { type: String, default: "" },
    resolved: { type: Boolean, default: false },
    outdated: { type: Boolean, default: false },
    text: { type: String, required: true },
    at: { type: String, default: "" },
    url: { type: String, default: "" },
  },
  { _id: false }
);

const roundSchema = new Schema<NonNullable<ITaskSentBack["round"]>>(
  {
    number: { type: Number, required: true },
    head: { type: String, required: true },
    failed: [{ _id: false, name: { type: String, required: true }, url: { type: String, default: null }, job: { type: Number, default: null } }],
  },
  { _id: false }
);

const sentBackSchema = new Schema<ITaskSentBack>({
  reason: { type: String, enum: SEND_BACK_REASONS, required: true },
  remarks: { type: String, default: "" },
  by: { type: Schema.Types.ObjectId, ref: "User", required: true },
  at: { type: Date, required: true },
  pullRequest: { type: String, required: true },
  comments: { type: [pickedCommentSchema], default: undefined },
  afterRun: { type: String, default: "" },
  round: { type: roundSchema, default: undefined },
});

const taskSchema = new Schema<ITask>(
  {
    project: {
      type: Schema.Types.ObjectId,
      ref: "Project",
      required: true,
    },
    taskNumber: {
      type: Number,
      required: true,
    },
    // Backstops well above the service's caps (identifiers.ts): a writer that forgets a cap is still
    // bounded, and a task stored before the caps existed still saves
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 2_000,
    },
    description: {
      type: String,
      default: "",
      maxlength: 500_000,
    },
    priority: {
      type: String,
      enum: PRIORITIES,
      default: DEFAULT_PRIORITY,
    },
    category: {
      type: String,
      default: "user-story",
    },
    status: {
      type: String,
      default: "planned",
    },
    assignee: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    // Who set the assignee. A machine runs its owner's work, and "I assigned this to myself" has to
    // be distinguishable from "somebody handed this to my machine".
    assignedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    // Whose instruction the PM assigned this on, when the PM is the assigner. Null everywhere
    // else, including an unattended PM turn — and the claim pairs it with the assignee, so a PM
    // hand-over runs only on the machine of the person who asked for it (BP-419).
    pmAssignedFor: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    dueDate: {
      type: Date,
      default: null,
    },
    checklist: {
      type: [{
        text: { type: String, required: true, maxlength: 5_000 },
        done: { type: Boolean, default: false },
      }],
      default: [],
      validate: {
        validator: (items: unknown[]) => items.length <= 2_000,
        message: "A task can hold at most 2000 acceptance criteria",
      },
    },
    linkedPRs: {
      type: [{
        provider: { type: String, enum: ["github", "gitlab"], default: "github" },
        number: { type: Number, required: true },
        title: { type: String, required: true },
        state: { type: String, enum: ["open", "closed", "merged"], default: "open" },
        url: { type: String, required: true },
        mergedAt: { type: Date, default: null },
        updatedAt: { type: Date, default: Date.now },
        // What CI said about `headSha`. Absent on every link stored before BP-443, which reads as
        // "nothing has run" until the next sync — the one state that claims nothing.
        ci: {
          type: String,
          enum: ["none", "running", "success", "failure", "unknown"],
          default: "none",
        },
        ciLabel: { type: String, default: null },
        ciUrl: { type: String, default: null },
        headSha: { type: String, default: null },
        ciPassed: { type: Boolean, default: false },
        ciNotReported: { type: Boolean, default: false },
        ciReadAt: { type: Date, default: null },
        ciDoubted: { type: Boolean, default: false },
        baseBranch: { type: String, default: null },
        draft: { type: Boolean, default: false },
        // Null is "unknown or deleted", never "the same repository"
        headRepository: { type: String, default: null },
        headBranch: { type: String, default: null },
      }],
      default: [],
    },
    blockedBy: {
      type: [{ type: Schema.Types.ObjectId, ref: "Task" }],
      default: [],
    },
    relations: {
      type: [
        {
          task: { type: Schema.Types.ObjectId, ref: "Task", required: true },
          type: { type: String, enum: ["relates", "duplicates", "parent_of"], required: true },
        },
      ],
      default: [],
    },
    watchers: {
      type: [{ type: Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },
    sprint: {
      type: Schema.Types.ObjectId,
      ref: "Sprint",
      default: null,
    },
    // Overrides the project's default for this one task. Null means nobody takes the task.
    agent: {
      type: Schema.Types.ObjectId,
      ref: "Agent",
      default: null,
    },
    customFieldValues: {
      type: Map,
      of: Schema.Types.Mixed,
      default: () => new Map(),
    },
    recurrence: {
      type: {
        frequency: { type: String, enum: RECURRENCE_FREQUENCIES, required: true },
        // No `max` here, deliberately. The bound is enforced by `normaliseRecurrence`, which is the
        // only way a client reaches this field. Putting it on the schema as well breaks the tasks
        // stored back when a pasted 400 was accepted end to end: `createNextRecurrence` copies the
        // parent's recurrence verbatim into `Task.create`, full-document validation refuses it, and
        // the whole call is fire-and-forget — so the series would end with nothing on screen and
        // nothing in the log. That is the exact failure BP-463 exists to remove.
        interval: { type: Number, required: true, min: 1 },
        endDate: { type: Date, default: null },
        // Server-side only: which day of the month the series was set to, so a monthly rhythm a
        // short month has clamped climbs back to it. See BP-486.
        anchorDay: { type: Number, min: 1, max: 31, default: null },
      },
      default: null,
    },
    recurringParentId: {
      type: Schema.Types.ObjectId,
      ref: "Task",
      default: null,
    },
    order: {
      type: Number,
      default: 0,
    },
    execution: {
      runId: { type: String, default: "" },
      // Set by the claim beside runId and never cleared, so the run a machine last held here can
      // still be named once its final status has unset runId — which is when its record arrives
      lastRunId: { type: String },
      workerId: { type: String, default: "" },
      attempts: { type: Number, default: 0 },
      // Runs that ended with a question for a person; the first FREE_QUESTIONS spend no attempt
      questions: { type: Number },
      // No default: absent means the claim set the assignee, which is what every task claimed
      // before this field existed did — see CLEAR_WORKER_ASSIGNEE in task-service.ts
      assignedByRun: { type: Boolean },
      startedAt: { type: Date, default: null },
      lastError: { type: String, default: "" },
      // The column a claim or a release moved the task out of, written by that same update from the
      // status it had, so the activity row can name it without a second read (BP-1045). Left behind
      // until the next such move; nothing else reads it.
      statusBefore: { type: String },
      // No defaults: the phase trio is written by a live run and unset when it ends, so a task
      // that is not running carries no phase fields at all
      phase: { type: String },
      phaseAt: { type: Date },
      phaseSeq: { type: Number },
      // No default: a run nobody asked to stop carries no such field
      stop: {
        type: {
          runId: { type: String, required: true },
          by: { type: Schema.Types.ObjectId, ref: "User", required: true },
          at: { type: Date, required: true },
        },
        _id: false,
        default: undefined,
      },
      withheld: {
        type: [{ _id: false, runId: { type: String, required: true }, skillsUnsupported: { type: Boolean }, skillsLeftOut: { type: [String], default: undefined }, rulesUnsupported: { type: Boolean }, rulesLeftOut: { type: Number } }],
        default: undefined,
      },
    },
    // Hidden whole, because raw tasks are spread into many answers
    hold: {
      type: holdSchema,
      default: undefined,
      select: false,
    },
    holdTakenBack: {
      type: holdTakenBackSchema,
      default: undefined,
      select: false,
    },
    // Written by createTask (queued) and src/ee/ai/triage.ts only; like `decision`, absent from
    // updateTask's field list
    triage: {
      type: {
        state: { type: String, enum: TRIAGE_STATES, required: true },
        mode: { type: String, enum: TRIAGE_MODES.filter((m) => m !== "off"), required: true },
        explicit: { type: [String], default: [] },
        attempts: { type: Number, default: 0 },
        queuedAt: { type: Date, required: true },
        claimedAt: { type: Date, default: null },
        suggestions: {
          type: [
            {
              field: { type: String, enum: ["assignee", "category", "custom"], required: true },
              fieldId: { type: String },
              value: { type: String, required: true },
              reason: { type: String, default: "", maxlength: 300 },
              outcome: { type: String, enum: TRIAGE_OUTCOMES, default: "open" },
              previous: { type: String, default: null },
              appliedBy: { type: String, enum: ["triage", "person"] },
            },
          ],
          default: [],
        },
      },
      default: undefined,
    },
    // A change the protected-paths gate refused, waiting on a person. `default: null` and nothing
    // else: unlike `execution` above, whose defaults make it serialise as a truthy object on every
    // task ever written, this must be absent until a gate actually refuses something — the panel
    // reads a truthy `decision` as "there is something to answer".
    //
    // Written only by POST /api/workers/:workerId/decisions, and deliberately not reachable from
    // `updateTask`'s field list, which is what keeps MCP, the edit form and the PM agent out of it.
    decision: {
      type: {
        gate: { type: String, required: true },
        // `select: false` like the patch, and for the same reason: nothing publishes this list any
        // more — the panel renders the COUNT and the subset that tripped the gate — so its only
        // remaining reader is the audit detail's fallback for records written before `fileCount`
        // existed, which asks for it by name. Up to five hundred paths otherwise ride along on any
        // future reader that takes the parent.
        files: { type: [String], default: [], select: false },
        // The true number, beside a list bounded for rendering — see ITaskDecision.files
        fileCount: { type: Number, default: 0 },
        // `select: false` alongside `files`, so the schema is the whole protection rather than a
        // list of the three call sites that currently remember to blank `decision`. Both readers
        // that render these name them explicitly, and an explicit inclusion overrides this.
        protectedFiles: { type: [String], default: [], select: false },
        protectedFileCount: { type: Number, default: 0 },
        // `select: false` on both, and it is load-bearing rather than tidy. A task document is
        // spread into a response by a dozen readers — the search, My Tasks, the release and claim
        // routes, every writer that echoes a task back — and each one would otherwise carry up to
        // 220 KB of patch and the machine's own digest to whoever asked. Stripping it reader by
        // reader is a list that goes stale the first time somebody adds a thirteenth; not sending
        // it unless asked is the same decision made once. The two places that need it say so:
        // the task-detail GET selects `+decision.patch`, and `decisionsForWorker` names
        // `decision.patchSha256` in its own projection.
        patch: { type: String, default: "", select: false },
        patchTruncated: { type: Boolean, default: false },
        patchSha256: { type: String, default: "", select: false },
        commit: { type: String, required: true },
        workerId: { type: String, required: true },
        taskKey: { type: String, default: "" },
        title: { type: String, default: "" },
        acceptable: { type: Boolean, default: false },
        unacceptableReason: { type: String, default: "" },
        state: { type: String, enum: TASK_DECISION_STATES, default: "pending" },
        decidedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
        decidedAt: { type: Date, default: null },
        prUrl: { type: String, default: "" },
        error: { type: String, default: "" },
        // Bookkeeping, like the digest above: how many times the machine has tried to settle this.
        attempts: { type: Number, default: 0, select: false },
        deliveredAt: { type: Date },
        accepted: { type: [new Schema({ commit: { type: String, required: true }, workerId: { type: String, required: true } }, { _id: false })], default: undefined, select: false },
        createdAt: { type: Date, default: Date.now },
      },
      default: null,
    },
    // Written by src/lib/task-questions.ts and closed by the claim; absent from updateTask's field list.
    // Not selected, so that no list and no echoed task carries what a model wrote
    question: { type: questionSchema, default: undefined, select: false },
    earlierQuestions: { type: [questionSchema], default: undefined, select: false },
    sentBack: { type: [sentBackSchema], default: undefined, select: false },
    archivedAt: {
      type: Date,
      default: null,
    },
    archivedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    generatedBy: { type: generatedBySchema, default: undefined },
    externalRef: { type: externalRefSchema, default: undefined },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
  },
  // customFieldValues is a Map, and JSON.stringify turns a Map into {} — every
  // custom field value was silently absent from every API response without this
  { timestamps: true, toJSON: { flattenMaps: true }, toObject: { flattenMaps: true } }
);

taskSchema.index({ project: 1, taskNumber: 1 }, { unique: true });
taskSchema.index({ project: 1, status: 1 });
taskSchema.index({ assignee: 1 });
taskSchema.index({ sprint: 1 });
// Same shape as the two above, and the only thing the agent refusal has to ask: without it both
// the count and the candidate read are collection scans (BP-482 review).
taskSchema.index({ agent: 1 });
// The fleet console polls the worker join every 5s; unindexed, each poll scans the collection
taskSchema.index({ "execution.workerId": 1 });
taskSchema.index(
  { organisation: 1, "execution.stop.runId": 1 },
  { partialFilterExpression: { "execution.stop.runId": { $exists: true } } }
);
// The worker asks "what is waiting on me" on every refresh, and the answer is nearly always
// nothing — unindexed, that question is a scan of every task in every project on each poll
taskSchema.index({ "decision.workerId": 1 });
taskSchema.index({ organisation: 1, "question.state": 1 }, { partialFilterExpression: { "question.state": { $exists: true } } });
taskSchema.index({ organisation: 1, "question.askedBy.workerId": 1 }, { partialFilterExpression: { "question.state": "open" } });
// Every call of an agent session renews what it holds, and nearly every one holds nothing
taskSchema.index({ "hold.sessionHash": 1 }, { sparse: true });
taskSchema.index({ organisation: 1, "triage.state": 1, "triage.queuedAt": 1 }, { partialFilterExpression: { "triage.state": { $exists: true } } });
// Closing a recurring task asks whether it already has a successor; unindexed that is a scan of
// every task in every project, and the usual answer — no — is the one that scans to the end
taskSchema.index({ recurringParentId: 1 });
// Two callers ask the same question — which tasks on this board are a parent of something: the
// board's own parent lookup on every poll, and the cycle check on every parent_of write
// (`links/route.ts`). Unindexed both re-read every task in the project. Keyed on the type rather
// than on the child, because a type predicate on an array cannot be covered alongside one on its
// `task`. Holds while `parent_of` stays the epic relation.
taskSchema.index({ project: 1, "relations.type": 1 });

// An import names its source's task, so running the same file again updates rather than duplicates
taskSchema.index(
  { project: 1, "externalRef.source": 1, "externalRef.id": 1 },
  { unique: true, partialFilterExpression: { "externalRef.id": { $exists: true } } }
);

withOrganisation(taskSchema);

export const Task: Model<ITask> =
  mongoose.models.Task || mongoose.model<ITask>("Task", taskSchema);
