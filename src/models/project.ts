import mongoose, { Schema, Model } from "mongoose";
import { IProject, DEFAULT_PROJECT_CATEGORIES, DEFAULT_PROJECT_COLUMNS, COLUMN_ROLES, COLUMN_RULE_KINDS, WEBHOOK_EVENTS, NOTIFICATION_CHANNEL_TYPES, CUSTOM_FIELD_TYPES, TRIAGE_MODES } from "@/types";
import { STORED_RELATION } from "@/lib/permissions";
import { withOrganisation } from "@/lib/organisation-field";
import { MAX_REPOSITORY_URL_LENGTH, REPOSITORY_NAME_MAX_LENGTH } from "@/lib/repositories";
import { DEFAULT_DONE_WINDOW_DAYS } from "@/lib/done-window";
import { connectorSchemaFields } from "@/ee/connectors";

const categorySchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    color: { type: String, required: true, default: "#3b82f6" },
  }
);

const columnSchema = new Schema(
  {
    id: { type: String, required: true, trim: true },
    label: { type: String, required: true, trim: true },
    color: { type: String, required: true, default: "#6b7280" },
    role: { type: String, enum: COLUMN_ROLES, required: true },
    order: { type: Number, required: true },
    triggersPmReview: { type: Boolean, default: false },
  }
);

const columnRuleSchema = new Schema(
  {
    column: { type: String, required: true },
    rule: { type: String, enum: COLUMN_RULE_KINDS, required: true },
    categories: { type: [String], required: true },
  },
  { _id: false }
);

const taskTemplateSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    title: { type: String, default: "" },
    description: { type: String, default: "" },
    category: { type: String, default: "user-story" },
    acceptanceCriteria: { type: String, default: "" },
  }
);

const boardRuleSchema = new Schema({
  text: { type: String, required: true },
  author: { type: Schema.Types.ObjectId, ref: "User", default: null },
  createdAt: { type: Date, required: true },
  editedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  editedAt: { type: Date, default: null },
});

const savedViewSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    owner: { type: Schema.Types.ObjectId, ref: "User", required: true },
    shared: { type: Boolean, default: false },
    filters: { type: Schema.Types.Mixed, default: () => ({}), minimize: false },
    search: { type: String, default: "" },
    sortField: { type: String, default: "manual" },
    sortDir: { type: String, enum: ["asc", "desc"], default: "asc" },
    viewMode: { type: String, enum: ["board", "list"], default: "board" },
    groupBy: { type: String, default: "" },
    sprintScope: { type: String, default: "all" },
    hiddenColumns: { type: [String], default: [] },
  },
  { timestamps: true }
);

const customFieldSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    fieldType: { type: String, enum: CUSTOM_FIELD_TYPES, required: true },
    // Mixed, not a subdocument schema: options stored before CP-211 are plain
    // strings, and casting them to the new shape silently discards them. Shape is
    // enforced in lib/custom-fields.ts, which also converts the legacy form.
    options: { type: [Schema.Types.Mixed], default: [] },
    required: { type: Boolean, default: false },
    order: { type: Number, default: 0 },
    showOnCard: { type: Boolean, default: false },
    showInList: { type: Boolean, default: false },
    filterable: { type: Boolean, default: false },
    archived: { type: Boolean, default: false },
  }
);

const connectionSchema = new Schema(
  {
    rejectedAt: { type: Date, default: null },
    login: { type: String, default: "" },
    expiresAt: { type: Date, default: null },
    lastSyncAt: { type: Date, default: null },
    lastSyncLinked: { type: Number, default: 0 },
    lastSyncTasks: { type: Number, default: 0 },
    expiryNotifiedFor: { type: Date, default: null },
    missingAccess: { type: [{ type: String, enum: ["checks", "statuses"] }], default: [] },
    pausedUntil: { type: Date, default: null },
  },
  { _id: false }
);

const githubWebhookSchema = new Schema(
  {
    secret: { type: String, default: "" },
    createdAt: { type: Date, default: null },
    lastDelivery: {
      type: new Schema(
        {
          at: { type: Date, required: true },
          event: { type: String, default: "" },
          result: { type: String, required: true },
          detail: { type: String, default: "" },
          repository: { type: String, default: "" },
          sha: { type: String, default: "" },
        },
        { _id: false }
      ),
      default: null,
    },
  },
  { _id: false }
);

const projectSchema = new Schema<IProject>(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    key: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
    },
    // Every key this project has answered to. A task key is built from the current one, so
    // renaming it renames all of them at once — while the branches and pull requests that
    // already exist keep the old prefix forever. Matching those needs the old key kept.
    formerKeys: {
      type: [String],
      default: [],
    },
    description: {
      type: String,
      default: "",
    },
    icon: {
      type: String,
      default: "",
      trim: true,
    },
    categories: {
      type: [categorySchema],
      default: () =>
        DEFAULT_PROJECT_CATEGORIES.map((c) => ({ ...c })) as unknown as IProject["categories"],
    },
    columns: {
      type: [columnSchema],
      default: () =>
        DEFAULT_PROJECT_COLUMNS.map((c) => ({ ...c })) as unknown as IProject["columns"],
    },
    // Beside the columns rather than in them: the columns editor rewrites its whole list, and a client
    // that does not know the rules would take them off
    columnRules: {
      type: [columnRuleSchema],
      default: undefined,
    },
    taskTemplates: {
      type: [taskTemplateSchema],
      default: [],
    },
    boardRules: {
      type: [boardRuleSchema],
      default: undefined,
      select: false,
    },
    savedViews: {
      type: [savedViewSchema],
      default: [],
    },
    customFields: {
      type: [customFieldSchema],
      default: [],
    },
    // Which custom field's numeric value sums as this project's estimate; "" means it
    // doesn't. Kept in sync by the custom-fields route when that field is archived or deleted.
    estimateFieldId: {
      type: String,
      default: "",
    },
    // Bumped to rotate the project's webhook signing key with organisations on subdomains (BP-669)
    webhookSigningVersion: { type: Number, default: 0 },
    webhooks: {
      type: [{
        url: { type: String, required: true, trim: true, maxlength: 2048 },
        events: { type: [{ type: String, enum: WEBHOOK_EVENTS }], default: WEBHOOK_EVENTS },
        enabled: { type: Boolean, default: true },
        // Single-shot delivery, deliberately (BP-407) — the same fire-and-forget choice the
        // activity log and dispatchNotifications already make, so the outcome of the one attempt
        // has to be visible somewhere rather than retried. No default on lastStatus/lastError:
        // absent means never attempted, which reads correctly as blank rather than as "ok".
        lastAttemptAt: { type: Date, default: null },
        lastStatus: { type: String, enum: ["ok", "failed"] },
        lastError: { type: String, default: "" },
      }],
      default: [],
    },
    notificationChannels: {
      type: [{
        type: { type: String, enum: NOTIFICATION_CHANNEL_TYPES, required: true },
        name: { type: String, required: true, trim: true, maxlength: 100 },
        // Ciphertext of a URL of up to 2048 characters, each up to three bytes of UTF-8, base64-encoded
        webhookUrl: { type: String, required: true, trim: true, maxlength: 12_000 },
        events: { type: [{ type: String, enum: WEBHOOK_EVENTS }], default: WEBHOOK_EVENTS },
        enabled: { type: Boolean, default: true },
      }],
      default: [],
    },
    pm: {
      enabled: { type: Boolean, default: false },
      // Instance-admin kill switch: overrides `enabled` and cannot be cleared from project settings
      lockedByInstance: { type: Boolean, default: false },
      model: { type: String, default: "" },
      contextNotes: { type: String, default: "" },
      autonomy: {
        dailyReview: { type: Boolean, default: false },
        reviewHour: { type: Number, default: 9, min: 0, max: 23 },
        reviewIntervalHours: { type: Number, default: 24, min: 1, max: 24 },
        timezone: { type: String, default: "Europe/Warsaw" },
        handleNeedsHumanReview: { type: Boolean, default: false },
        lastReviewSlot: { type: String, default: "" },
      },
      links: {
        type: [{
          label: { type: String, required: true, trim: true },
          url: { type: String, required: true, trim: true },
        }],
        default: [],
      },
      mcpServers: {
        type: [{
          name: { type: String, required: true, trim: true },
          url: { type: String, required: true, trim: true },
          authType: { type: String, enum: ["none", "bearer", "oauth"], default: "none" },
          authToken: { type: String, default: "" },
          oauth: {
            type: {
              clientId: { type: String, default: "" },
              clientSecret: { type: String, default: "" },
              clientSource: { type: String, enum: ["", "typed", "registered"], default: "" },
              authorizationEndpoint: { type: String, default: "" },
              tokenEndpoint: { type: String, default: "" },
              registrationEndpoint: { type: String, default: "" },
              redirectUri: { type: String, default: "" },
              scopes: { type: [String], default: [] },
              tokenAuthMethod: { type: String, default: "none" },
              accessToken: { type: String, default: "" },
              refreshToken: { type: String, default: "" },
              expiresAt: { type: Date, default: null },
              status: { type: String, enum: ["unconfigured", "connected", "needs_reauth"], default: "unconfigured" },
            },
            default: undefined,
            _id: false,
          },
          allowWrites: { type: Boolean, default: false },
          toolAllowlist: { type: [String], default: [] },
          enabled: { type: Boolean, default: true },
        }],
        default: [],
      },
    },
    // Whether workers may run this project, and how. The repository path is deliberately absent:
    // a worker reports the checkouts it has and matches this project by its remote, so the server
    // never names a directory on someone else's machine.
    worker: {
      enabled: { type: Boolean, default: false },
      // Instance-admin lock: overrides `enabled`, which the project owner sets, and cannot be
      // cleared from project settings by anybody but an instance admin
      lockedByInstance: { type: Boolean, default: false },
      policy: {
        // Retained data (BP-458/BP-579): both retired and read by nothing. Stored projects still
        // carry the values and the schema still declares them so the documents read true; nothing
        // can write either any more — see parseProjectWorkerConfig.
        autoMerge: { type: Boolean, default: false },
        reviewGate: { type: Boolean, default: true },
        baseBranch: { type: String, default: "main" },
        taskTimeoutMs: { type: Number, default: 1_800_000 },
        runCeilingMs: { type: Number, default: 5_400_000 },
        maxDiffLines: { type: Number, default: 400 },
        maxDiffFiles: { type: Number, default: 10 },
        model: { type: String, default: "opus" },
        fallbackModel: { type: String, default: "sonnet" },
        reviewModel: { type: String, default: "opus" },
        installCommand: { type: String, default: "" },
        buildCommand: { type: String, default: "" },
        testCommand: { type: String, default: "" },
        workingDirectory: { type: String, default: "" },
      },
      // A plain field, not a policy one, and since BP-358 not a fallback either: an agent travels
      // on the claim response resolved from the TASK, and this is only the one the task picker
      // offers first. A task naming no agent is one a person is doing.
      agent: { type: Schema.Types.ObjectId, ref: "Agent", default: null },
      policyOverrides: { type: [String], default: [] },
    },
    // The one place a project names its repository, whoever hosts it. The provider is derived from
    // the host — see src/lib/repository.ts.
    repositoryUrl: {
      type: String,
      default: "",
      trim: true,
    },
    // Every repository the project changes, the first being its primary: `repositoryUrl` above
    // mirrors that entry until every reader takes the list (BP-986)
    repositories: {
      type: [
        new Schema(
          {
            url: { type: String, required: true, trim: true, maxlength: MAX_REPOSITORY_URL_LENGTH },
            name: { type: String, default: "", trim: true, maxlength: REPOSITORY_NAME_MAX_LENGTH },
          },
          { _id: true }
        ),
      ],
      default: [],
    },
    // Superseded by repositoryUrl and no longer read or written by the app; kept so the migration
    // is reversible until src/migrations/0003-repository-url.ts has run everywhere.
    githubRepo: {
      type: String,
      default: "",
      trim: true,
    },
    githubToken: {
      type: String,
      default: "",
    },
    deploymentEnvironment: {
      type: String,
      default: "production",
      trim: true,
    },
    triageMode: { type: String, enum: TRIAGE_MODES, default: "off" },
    doneWindowDays: { type: Number, default: DEFAULT_DONE_WINDOW_DAYS },
    deploymentSync: {
      type: {
        syncedThrough: { type: Date, default: null },
        blockedUntil: { type: Date, default: null },
        lastError: { type: String, default: "" },
      },
      default: () => ({ syncedThrough: null, blockedUntil: null, lastError: "" }),
      _id: false,
    },
    githubConnection: { type: connectionSchema, default: () => ({}) },
    gitlabConnection: { type: connectionSchema, default: () => ({}) },
    githubWebhook: { type: githubWebhookSchema, default: null },
    gitlabRepo: {
      type: String,
      default: "",
      trim: true,
    },
    gitlabHost: {
      type: String,
      default: "https://gitlab.com",
      trim: true,
    },
    gitlabToken: {
      type: String,
      default: "",
    },
    ...connectorSchemaFields(),
    taskCounter: {
      type: Number,
      default: 0,
    },
    // No default: Mongoose would write it back on the next save of a board that has none yet, over a raise made meanwhile
    boardVersion: { type: Number, select: false },
    // Sparse ordering: reordering rewrites only the projects that moved
    sortOrder: {
      type: Number,
      default: 0,
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    // Which identity provider groups give which role on the board, reconciled at sign-in (BP-862)
    groupRoleMap: {
      type: [new Schema({ group: { type: String, required: true, maxlength: 200 }, role: { type: String, validate: STORED_RELATION, required: true } }, { _id: false })],
      default: [],
    },
  },
  { timestamps: true }
);

projectSchema.index({ key: 1, organisation: 1 }, { unique: true });

withOrganisation(projectSchema);

export const Project: Model<IProject> =
  mongoose.models.Project ||
  mongoose.model<IProject>("Project", projectSchema);
