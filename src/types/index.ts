import type { Types } from "mongoose";
import type { ProviderId } from "@/lib/agent-kinds";
import type { Permission } from "@/lib/permissions";

// Difficulty levels
export type Difficulty = "S" | "M" | "L" | "XL";

// Task categories
// Project-defined since CP-127; the old fixed values remain the per-project defaults
export type Category = string;

// Task priority
export type Priority = "low" | "medium" | "high" | "urgent";

// Task statuses for Kanban columns
export type TaskStatus =
  | "planned"
  | "todo"
  | "in_progress"
  | "in_review"
  | "needs_human_review"
  | "ready_to_test"
  | "done";

export const TASK_STATUSES: TaskStatus[] = [
  "planned",
  "todo",
  "in_progress",
  "in_review",
  "needs_human_review",
  "ready_to_test",
  "done",
];

export const CATEGORIES: Category[] = ["bug", "doc", "user-story", "idea"];

export const DEFAULT_PROJECT_CATEGORIES: { name: string; color: string }[] = [
  { name: "bug", color: "#ef4444" },
  { name: "doc", color: "#3b82f6" },
  { name: "user-story", color: "#22c55e" },
  { name: "idea", color: "#8b5cf6" },
];
export const PRIORITIES: Priority[] = ["low", "medium", "high", "urgent"];
export interface ExternalRef {
  source: string;
  id: string;
}

export interface GeneratedBy {
  kind: "ai";
  feature: "pm_agent";
  model?: string;
}
export const DEFAULT_PRIORITY: Priority = "medium";

export const TRIAGE_MODES = ["off", "suggest", "auto"] as const;
export type TriageMode = (typeof TRIAGE_MODES)[number];
export const TRIAGE_STATES = ["pending", "running", "ready", "failed"] as const;
export type TriageState = (typeof TRIAGE_STATES)[number];
export const TRIAGE_OUTCOMES = ["open", "applied", "dismissed", "undone"] as const;
export type TriageOutcome = (typeof TRIAGE_OUTCOMES)[number];
export type TriageField = "assignee" | "category" | "custom";
export type TriageApplier = "triage" | "person";

export interface ITriageSuggestion {
  _id: Types.ObjectId;
  field: TriageField;
  fieldId?: string;
  value: string;
  reason: string;
  outcome: TriageOutcome;
  // What the field held before triage applied it, for the undo
  previous?: string | null;
  appliedBy?: TriageApplier;
}

export interface ITaskTriage {
  state: TriageState;
  mode: Exclude<TriageMode, "off">;
  // The fields the person creating the task set, which triage leaves alone
  explicit: string[];
  attempts: number;
  queuedAt: Date;
  claimedAt?: Date | null;
  suggestions: ITriageSuggestion[];
}

export interface ApiTriageSuggestion {
  _id: string;
  field: TriageField;
  fieldId?: string;
  value: string;
  reason: string;
  outcome: TriageOutcome;
  previous?: string | null;
  appliedBy?: TriageApplier;
}

export interface ApiTaskTriage {
  state: TriageState;
  mode: Exclude<TriageMode, "off">;
  suggestions: ApiTriageSuggestion[];
}

export const PRIORITY_LABELS: Record<Priority, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  urgent: "Urgent",
};

// Ascending = most urgent first
export const PRIORITY_ORDER: Record<string, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

// Semantic column roles (CP-128) — automation keys on the role, not the display name
export const COLUMN_ROLES = ["backlog", "approved", "active", "review", "blocked", "done"] as const;
export type ColumnRole = (typeof COLUMN_ROLES)[number];

/**
 * What each role means, in the words of someone arranging a board rather than reading
 * the enum. Every automation keys on the role and never on the column's name, so this
 * is the only place the two vocabularies are reconciled for a human.
 */
export const ROLE_LABELS: Record<ColumnRole, { label: string; hint: string }> = {
  backlog: {
    label: "Ideas & backlog",
    hint: "Not approved for work. Nothing picks these up on its own.",
  },
  approved: {
    label: "Ready to pick up",
    hint: "Workers and Claude Code take their next task from here.",
  },
  active: {
    label: "In progress",
    hint: "Where a task is moved once something starts working on it.",
  },
  review: {
    label: "Awaiting review",
    hint: "Finished work waiting on a check.",
  },
  blocked: {
    label: "Blocked",
    hint: "Parked. Left alone by automation.",
  },
  done: {
    label: "Done",
    hint: "Completes the task, and creates the next one if it repeats.",
  },
};

export interface IProjectColumn {
  _id: Types.ObjectId;
  id: string;
  label: string;
  color: string;
  role: ColumnRole;
  order: number;
  triggersPmReview: boolean;
}

export const COLUMN_RULE_KINDS = ["merged", "ci", "approved", "checklist"] as const;
export type ColumnRuleKind = (typeof COLUMN_RULE_KINDS)[number];

/** What a task of one of these categories needs before it may enter the column, one with the role done */
export interface IColumnRule {
  column: string;
  rule: ColumnRuleKind;
  categories: string[];
}

export type RuleShortfallReason =
  | "no_pull_request"
  | "other_repository"
  | "other_branch"
  | "not_merged"
  | "closed"
  | "ci_failed"
  | "ci_running"
  | "ci_not_reported"
  | "ci_none"
  | "ci_not_passed"
  | "not_approved"
  | "approval_out_of_date"
  | "unread"
  | "unticked";

export interface RuleShortfall {
  rule: ColumnRuleKind;
  reason: RuleShortfallReason;
  /** The whole sentence, for an agent and for the history; a screen has its own short one (`missingItems`) */
  text: string;
  /** The number of the pull request it is about */
  pullRequest?: number;
  /** On a GitLab merge request, which writes its number `!12` */
  provider?: "gitlab";
  /** How many acceptance criteria are open */
  open?: number;
  /** The branch the pull request has to go into */
  baseBranch?: string;
  /** The required check that has not reported */
  check?: string;
  /** With the reason `unread`: what the board knew of it before; `unread` when it knew nothing */
  known?: RuleShortfallReason;
}

/** Returned with a 409 whose `reason` is `column_rules` */
export interface RuleConflict {
  column: { id: string; label: string };
  missing: RuleShortfall[];
  /** Why what is missing could not be read again before the refusal; absent when it was */
  unread?: string;
  /** The same in a few words, for a screen */
  unreadShort?: string;
}

/** What the rules of a board, saved or not, would make of the tasks in its review columns */
export interface ColumnRulesPreview {
  inReview: number;
  /** One for each done column with rules */
  columns: {
    column: string;
    stopped: number;
    /** Most tasks first; a task that misses two things is under both. `tasks` names the newest few */
    reasons: { reason: RuleShortfallReason; count: number; tasks: string[] }[];
  }[];
}

export interface ApiProjectColumn {
  _id: string;
  id: string;
  label: string;
  color: string;
  role: ColumnRole;
  order: number;
  triggersPmReview: boolean;
}

// Column ids intentionally equal the legacy TaskStatus values so existing
// task documents and the MCP/Claude-Code automation contract stay valid
export const DEFAULT_PROJECT_COLUMNS: Omit<IProjectColumn, "_id">[] = [
  { id: "planned", label: "Planned", color: "#6b7280", role: "backlog", order: 0, triggersPmReview: false },
  { id: "todo", label: "To Do", color: "#3b82f6", role: "approved", order: 1, triggersPmReview: false },
  { id: "in_progress", label: "In Progress", color: "#f59e0b", role: "active", order: 2, triggersPmReview: false },
  { id: "in_review", label: "In Review", color: "#a855f7", role: "review", order: 3, triggersPmReview: false },
  { id: "needs_human_review", label: "Needs Human Review", color: "#f43f5e", role: "review", order: 4, triggersPmReview: true },
  { id: "ready_to_test", label: "Ready to Test", color: "#06b6d4", role: "review", order: 5, triggersPmReview: false },
  { id: "done", label: "Done", color: "#22c55e", role: "done", order: 6, triggersPmReview: false },
];

export const STATUS_LABELS: Record<TaskStatus, string> = {
  planned: "Planned",
  todo: "To Do",
  in_progress: "In Progress",
  in_review: "In Review",
  needs_human_review: "Needs Human Review",
  ready_to_test: "Ready to Test",
  done: "Done",
};

// User roles
export type UserRole = "admin" | "member";

// Document interfaces (what Mongoose returns)
export interface IUser {
  _id: Types.ObjectId;
  organisation?: Types.ObjectId;
  username: string;
  password: string;
  fullName: string;
  email: string;
  emailVerifiedAt?: Date | null;
  emailVouchedByAdmin?: boolean;
  deactivatedAt?: Date | null;
  lastSignInAt?: Date | null;
  termsAcceptedVersion?: string;
  termsAcceptedAt?: Date;
  /** @deprecated Superseded by `notifications`. Kept as the fallback for accounts that predate it. */
  emailNotifications: boolean;
  emailDigest: boolean;
  notifications?: UserNotificationPrefs;
  lastDigestDay: string;
  /** Today's failed digest attempts, so a permanently undeliverable address is not retried all day. */
  digestRetry?: { day: string; attempts: number };
  collapseEmptyColumns: boolean;
  /** Boards whose "Get this board ready" list this person hid; capped, see MAX_DISMISSED_BOARD_READY */
  dismissedSetupGuides?: Types.ObjectId[];
  role: UserRole;
  // A worker's identity is a user record so authorship, mentions, avatars and history keep
  // working unchanged — but it is not a person, so it stays out of the lists where people are
  // invited, permissioned or picked as an assignee.
  kind: "human" | "machine";
  // Runtime-only, set for project-scoped tokens — a scoped token never gets project-admin
  tokenScoped?: boolean;
  // Runtime-only, set for project-scoped tokens — the projects the token narrowed to
  tokenScope?: Types.ObjectId[];
  // Runtime-only. An instance admin's role is downgraded to member by applyTokenScope, and
  // instance admins hold no grants — without this their scoped tokens would resolve to no access.
  instanceAdminBeforeScope?: boolean;
  // Runtime-only, set for every API and OAuth token. Distinct from tokenScoped, which answers only
  // whether project access was narrowed: an unscoped admin token is still a machine credential, and
  // acts that need a person at a keyboard must key on this instead.
  viaMachineCredential?: boolean;
  // Runtime-only: the registered name of the OAuth application this request's token was issued to
  oauthClientName?: string;
  // Runtime-only: which of this credential's agent sessions is calling. Coordination, not security (src/lib/agent-session.ts)
  agentSession?: string;
  // Runtime-only: the same credential with no session named, so a new session can recognise a hold of an earlier one
  agentCredential?: string;
  // Runtime-only, set for browser sessions — the Session row this request authenticated with, so a
  // handler can spare the calling session when it revokes the rest.
  sessionId?: Types.ObjectId;
  createdAt: Date;
}

export interface ISession {
  organisation?: Types.ObjectId;
  _id: Types.ObjectId;
  tokenHash: string;
  user: Types.ObjectId | IUser;
  expiresAt: Date;
  absoluteExpiresAt: Date;
  lastUsedAt: Date;
  userAgent: string;
  ip: string;
  createdAt: Date;
}

export interface IEmailChangeToken {
  _id: Types.ObjectId;
  tokenHash: string;
  user: Types.ObjectId | IUser;
  email: string;
  expiresAt: Date;
  usedAt: Date | null;
  createdAt: Date;
  ofCurrentAddress?: boolean;
}

export interface IPasswordResetToken {
  _id: Types.ObjectId;
  tokenHash: string;
  user: Types.ObjectId | IUser;
  expiresAt: Date;
  usedAt: Date | null;
  sentTo?: string | null;
  createdAt: Date;
}

export interface IApiToken {
  organisation?: Types.ObjectId;
  _id: Types.ObjectId;
  user: Types.ObjectId | IUser;
  name: string;
  tokenHash: string;
  prefix: string;
  allowedProjects: Types.ObjectId[];
  lastUsedAt: Date | null;
  createdAt: Date;
}

export const GRANT_RELATIONS = ["owner", "member", "commenter", "viewer"] as const;
export type GrantRelation = (typeof GRANT_RELATIONS)[number];
/** What a grant holds: a preset key, or the id of one of the organisation's custom roles (BP-1181) */
export type ProjectRole = GrantRelation | (string & {});

/** Who made a grant: a person (every grant before this field existed), or the identity provider's group mapping. */
export const GRANT_SOURCES = ["manual", "idp"] as const;
export type GrantSource = (typeof GRANT_SOURCES)[number];

export interface IIdentity {
  _id: Types.ObjectId;
  user: Types.ObjectId;
  provider: string;
  issuer: string;
  subject: string;
  email: string;
  linkedAt: Date;
  lastUsedAt: Date | null;
}

export type OidcIntent = "signin" | "invite" | "link" | "bootstrap" | "signup";

export interface IOidcFlow {
  _id: Types.ObjectId;
  binderHash: string;
  provider: string;
  state: string;
  redirectUri: string | null;
  nonce: string;
  codeVerifier: string;
  intent: OidcIntent;
  invitationTokenHash: string | null;
  user: Types.ObjectId | null;
  /** Where a sign-in returns to: a same-origin path, already checked */
  next: string | null;
  /** The first account's profile, for a flow that sets up an empty instance */
  bootstrap: { username: string; fullName: string } | null;
  claims: { issuer: string; subject: string; email: string; name?: string; groups?: string[]; groupsKnown?: boolean } | null;
  expiresAt: Date;
  createdAt: Date;
}

export const INVITATION_STATUSES = ["pending", "accepted", "revoked"] as const;
export type InvitationStatus = (typeof INVITATION_STATUSES)[number];

export interface IInvitationBoard {
  project: Types.ObjectId;
  relation: ProjectRole;
  addedBy: Types.ObjectId;
}

export interface IInvitation {
  _id: Types.ObjectId;
  email: string;
  role: "admin" | "member";
  boards: IInvitationBoard[];
  invitedBy: Types.ObjectId;
  tokenHash: string;
  expiresAt: Date;
  status: InvitationStatus;
  acceptedBy: Types.ObjectId | null;
  acceptedAt: Date | null;
  deliveredAs: "email" | "link" | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ApiInvitation {
  _id: string;
  email: string;
  role: "admin" | "member";
  boards: { project: string; key: string; name: string; relation: ProjectRole; roleName: string }[];
  invitedBy: { _id: string; username: string; fullName: string } | null;
  expiresAt: string;
  expired: boolean;
  createdAt: string;
}

export interface ApiBoardInvitation {
  _id: string;
  email: string;
  relation: ProjectRole;
  addedBy: string | null;
  expiresAt: string;
  expired: boolean;
}

export type InvitationLinkReason = "no_mail_server" | "mail_failed" | "requested";

export type InvitationDelivery =
  | { delivery: "email" }
  | { delivery: "link"; link: string; reason: InvitationLinkReason };

export interface IGrant {
  _id: Types.ObjectId;
  subject: Types.ObjectId;
  relation: ProjectRole;
  objectType: "project";
  object: Types.ObjectId;
  createdBy: Types.ObjectId | null;
  /** Absent on a row older than the field, which reads as manual. */
  source?: GrantSource;
  createdAt: Date;
  updatedAt: Date;
}

export interface ApiApiToken {
  _id: string;
  name: string;
  prefix: string;
  allowedProjects: string[];
  lastUsedAt: string | null;
  createdAt: string;
}

export interface IOAuthClient {
  _id: Types.ObjectId;
  clientId: string;
  clientName: string;
  redirectUris: string[];
  expiresAt?: Date;
  createdAt: Date;
}

export interface IOAuthConsent {
  _id: Types.ObjectId;
  ticketHash: string;
  clientId: string;
  user: Types.ObjectId | IUser;
  session: Types.ObjectId | null;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scope: string;
  expiresAt: Date;
  createdAt: Date;
}

export interface IOAuthCode {
  _id: Types.ObjectId;
  codeHash: string;
  clientId: string;
  user: Types.ObjectId | IUser;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  allowedProjects: Types.ObjectId[];
  used: boolean;
  expiresAt: Date;
  createdAt: Date;
}

export interface IOAuthToken {
  organisation?: Types.ObjectId;
  _id: Types.ObjectId;
  accessTokenHash: string;
  refreshTokenHash: string;
  clientId: string;
  user: Types.ObjectId | IUser;
  scope: string;
  allowedProjects: Types.ObjectId[];
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
  createdAt: Date;
}

export interface ILabel {
  _id: Types.ObjectId;
  name: string;
  color: string;
}

export interface IProjectCategory {
  _id: Types.ObjectId;
  name: string;
  color: string;
}

export interface ApiProjectCategory {
  _id: string;
  name: string;
  color: string;
}

export interface ISavedView {
  _id: Types.ObjectId;
  name: string;
  owner: Types.ObjectId;
  shared: boolean;
  filters: Record<string, unknown>;
  search: string;
  sortField: string;
  sortDir: "asc" | "desc";
  viewMode: "board" | "list";
  groupBy: string;
  sprintScope: string;
  hiddenColumns: string[];
  createdAt: Date;
  updatedAt: Date;
}

export interface ApiSavedView {
  _id: string;
  name: string;
  shared: boolean;
  /** Whether the reader may rename, update or delete it */
  canEdit: boolean;
  mine: boolean;
  filters: Record<string, unknown>;
  search: string;
  sortField: string;
  sortDir: "asc" | "desc";
  viewMode: "board" | "list";
  groupBy: string;
  sprintScope: string;
  hiddenColumns: string[];
}

export interface ITaskTemplate {
  _id: Types.ObjectId;
  name: string;
  title: string;
  description: string;
  category: Category;
  acceptanceCriteria: string;
}

/** One sentence every agent of the board is told, and its reviewer too */
export interface IBoardRule {
  _id: Types.ObjectId;
  text: string;
  author: Types.ObjectId | null;
  createdAt: Date;
  editedBy: Types.ObjectId | null;
  editedAt: Date | null;
}

export interface ApiBoardRule {
  _id: string;
  text: string;
  author: { username: string; fullName: string } | null;
  createdAt: string;
  editedBy: { username: string; fullName: string } | null;
  editedAt: string | null;
  /** Why no agent is told it: it breaks a check made after it was saved */
  unusable?: string;
}

export interface ApiBoardRules {
  rules: ApiBoardRule[];
  outdatedWorkers: OutdatedWorkers;
}

export type WebhookEvent =
  | "task_created"
  | "status_changed"
  | "comment_added"
  | "task_linked"
  | "task_unlinked";

export const WEBHOOK_EVENTS: WebhookEvent[] = [
  "task_created",
  "status_changed",
  "comment_added",
  "task_linked",
  "task_unlinked",
];

export interface IWebhook {
  _id: Types.ObjectId;
  url: string;
  events: WebhookEvent[];
  enabled: boolean;
  lastAttemptAt: Date | null;
  lastStatus: "ok" | "failed" | null;
  lastError: string;
}

// The URL never reaches a client: it is a credential, so the API returns only a mask
export interface ApiWebhook {
  _id: string;
  urlMasked: string;
  events: WebhookEvent[];
  enabled: boolean;
  /** Single-shot delivery (BP-407) — this is the outcome of the one attempt, not a retry count. */
  lastAttemptAt: string | null;
  lastStatus: "ok" | "failed" | null;
  lastError: string;
}

export type NotificationChannelType = "slack" | "discord";

export const NOTIFICATION_CHANNEL_TYPES: NotificationChannelType[] = ["slack", "discord"];

export interface INotificationChannel {
  _id: Types.ObjectId;
  type: NotificationChannelType;
  name: string;
  webhookUrl: string;
  events: WebhookEvent[];
  enabled: boolean;
}

export interface ApiNotificationChannel {
  _id: string;
  type: NotificationChannelType;
  name: string;
  webhookUrlMasked: string;
  events: WebhookEvent[];
  enabled: boolean;
}

// Custom field types
export type CustomFieldType =
  | "text"
  | "number"
  | "date"
  | "dropdown"
  | "multiselect"
  | "checkbox";

export const CUSTOM_FIELD_TYPES: CustomFieldType[] = [
  "text",
  "number",
  "date",
  "dropdown",
  "multiselect",
  "checkbox",
];

/** The types whose values are option ids rather than a literal */
export const OPTION_FIELD_TYPES: CustomFieldType[] = ["dropdown", "multiselect"];

/** The type picker used to print the union members; these are what a human calls them. */
export const FIELD_TYPE_LABELS: Record<CustomFieldType, { label: string; hint: string }> = {
  dropdown: { label: "Choice", hint: "Pick one from a list you define" },
  multiselect: { label: "Multi-choice", hint: "Pick any number from a list you define" },
  text: { label: "Text", hint: "Free text" },
  number: { label: "Number", hint: "A numeric value" },
  date: { label: "Date", hint: "A single date" },
  checkbox: { label: "Yes / No", hint: "A tick box" },
};

export const DEFAULT_OPTION_COLOR = "#64748b";

// Values store `id`, never `value`, so renaming an option keeps it attached to
// every task that had it
export interface ICustomFieldOption {
  id: string;
  value: string;
  color: string;
  order: number;
}

export interface ICustomField {
  _id: Types.ObjectId;
  name: string;
  fieldType: CustomFieldType;
  options: ICustomFieldOption[];
  required: boolean;
  order: number;
  showOnCard: boolean;
  showInList: boolean;
  filterable: boolean;
  /** Replaces deletion for a field that is already in use: pickers drop it, values survive */
  archived: boolean;
}

export interface ApiCustomField extends Omit<ICustomField, "_id"> {
  _id: string;
}

export interface IPmLink {
  label: string;
  url: string;
}

export const PM_MCP_AUTH_TYPES = ["none", "bearer", "oauth"] as const;
export type PmMcpAuthType = (typeof PM_MCP_AUTH_TYPES)[number];

export const PM_MCP_OAUTH_STATUSES = ["unconfigured", "connected", "needs_reauth"] as const;
export type PmMcpOauthStatus = (typeof PM_MCP_OAUTH_STATUSES)[number];

// "" means unknown — every record predating this field. Treated the same as "typed": never
// silently replaced, only "registered" (this app's own dynamic registration) is (BP-751).
export const PM_MCP_OAUTH_CLIENT_SOURCES = ["", "typed", "registered"] as const;
export type PmMcpOauthClientSource = (typeof PM_MCP_OAUTH_CLIENT_SOURCES)[number];

export interface IPmMcpOauth {
  clientId: string;
  clientSecret: string;
  clientSource: PmMcpOauthClientSource;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
  redirectUri: string;
  scopes: string[];
  tokenAuthMethod: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date | null;
  status: PmMcpOauthStatus;
}

export interface IPmMcpServer {
  name: string;
  url: string;
  authType: PmMcpAuthType;
  authToken: string;
  oauth?: IPmMcpOauth;
  allowWrites: boolean;
  toolAllowlist: string[];
  enabled: boolean;
}

export interface IPmOauthState {
  _id: Types.ObjectId;
  state: string;
  project: Types.ObjectId;
  serverName: string;
  codeVerifier: string;
  initiatedBy: Types.ObjectId;
  createdAt: Date;
}

export interface IPmAutonomy {
  dailyReview: boolean;
  reviewHour: number;
  reviewIntervalHours: number;
  timezone: string;
  handleNeedsHumanReview: boolean;
  lastReviewSlot: string;
}

export const DEFAULT_PM_AUTONOMY: IPmAutonomy = {
  dailyReview: false,
  reviewHour: 9,
  reviewIntervalHours: 24,
  timezone: "Europe/Warsaw",
  handleNeedsHumanReview: false,
  lastReviewSlot: "",
};

export interface IPmConfig {
  enabled: boolean;
  lockedByInstance?: boolean;
  model: string;
  contextNotes: string;
  links: IPmLink[];
  mcpServers?: IPmMcpServer[];
  autonomy?: IPmAutonomy;
}

export const DEFAULT_PROJECT_ICON = "📋";

export const PROJECT_ICONS: string[] = [
  "📋", "🚀", "🐛", "💡", "🎯", "🔧", "📦", "🧪",
  "🎨", "📊", "🔐", "🌐", "📱", "💻", "⚙️", "🗂️",
  "📝", "🔍", "🧩", "⚡", "🔥", "✨", "🏗️", "🛠️",
  "📈", "🗄️", "🤖", "🧠", "🎮", "🛒", "💰", "📚",
  "🏥", "🎬", "🎵", "✈️", "🏠", "🌱", "⏰", "🏆",
];

// Facts about a machine. Everything describing a repository or the work lives on the project.
export interface WorkerPolicy {
  pollIntervalMs: number;
}

export interface ProjectWorkerPolicy {
  // Retained data, BP-458/BP-579: retired and read by nothing — whether a change reaches a base
  // branch unreviewed is decided by the agent's sequence, not here. Stored projects still carry the
  // values, and dropping either from this type would stop the app acknowledging a field the
  // documents hold. Nothing can write them any more: parseProjectWorkerConfig refuses any field
  // outside PROJECT_POLICY_DEFAULTS.
  autoMerge: boolean;
  reviewGate: boolean;
  baseBranch: string;
  taskTimeoutMs: number;
  runCeilingMs: number;
  maxDiffLines: number;
  maxDiffFiles: number;
  model: string;
  fallbackModel: string;
  reviewModel: string;
  installCommand: string;
  buildCommand: string;
  testCommand: string;
  workingDirectory: string;
}

export interface ProjectWorkerConfig {
  // An ObjectId in the document, a string once it has been through JSON. Both readers stringify.
  agent?: string | Types.ObjectId | null;
  enabled: boolean;
  lockedByInstance?: boolean;
  policy: ProjectWorkerPolicy;
  policyOverrides: string[];
}

// What a worker says it has on disk. Reported upward only — the server never sends a path back.
export interface WorkerRepo {
  remote: string;
  path: string;
}

export interface WorkerPreflightCheck {
  name: string;
  ok: boolean;
  /**
   * Passed, and at a cost the operator chose. A third state between passed and failed, because the
   * two it sits between are both wrong for it: `ok: false` makes a machine that is working
   * perfectly read as broken and trains people to ignore a permanently red row, while a plain pass
   * put "the agent runs with nothing confining its writes" in a tooltip an instance admin has to
   * hover to find — and the admin looking at the fleet is not the person who accepted that (BP-606).
   */
  warn?: boolean;
  // Failed, and the worker claims nothing until it passes (BP-1077). The sandbox check always has
  // this effect, and an older worker does not say so.
  stopsClaims?: boolean;
  detail: string;
}

// Whether the machine can actually do the work: the four binaries the worker shells out to, the
// session `claude` and `gh` need, and what the gates require of the bound repository. Reported by
// the worker, never set here — null until a worker old enough to compute it has checked in.
export interface WorkerPreflight {
  ok: boolean;
  // Which account `claude` is signed into. Empty when the CLI is too old to answer.
  account: string;
  checks: WorkerPreflightCheck[];
  reportedAt: Date;
}

export interface ApiWorkerPreflight extends Omit<WorkerPreflight, "reportedAt"> {
  reportedAt: string;
}

// An enrolment in progress: the app holds the device code, the person at the machine confirms the
// user code in a browser, and the credential is handed back exactly once.
export interface IDeviceEnrolment {
  _id: Types.ObjectId;
  deviceCodeHash: string;
  userCode: string;
  machineName: string;
  machineHost: string;
  status: "pending" | "approved" | "denied";
  // Who confirmed it, which is who the machine then belongs to
  enrolledBy: Types.ObjectId | null;
  project: Types.ObjectId | null;
  worker: Types.ObjectId | null;
  credential: string;
  deliveredAt: Date | null;
  expiresAt: Date;
  createdAt: Date;
}

// A single-use, short-lived credential whose only power is to register one worker. Deliberately
// not an ApiToken: an ApiToken can be used repeatedly and carries its owner's access.
export interface IEnrolmentToken {
  _id: Types.ObjectId;
  prefix: string;
  tokenHash: string;
  createdBy: Types.ObjectId | IUser;
  label: string;
  expiresAt: Date;
  usedAt: Date | null;
  usedByWorker: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface IWorker {
  organisation?: Types.ObjectId;
  _id: Types.ObjectId;
  name: string;
  host: string;
  platform: string;
  version: string;
  protocolVersion: number;
  /** What the worker said it can do on its last heartbeat; absent means nothing. For the screen only: a claim reads the header. */
  capabilities?: string[];
  credentialHash: string;
  repos: WorkerRepo[];
  policy: WorkerPolicy;
  // Which policy fields an operator actually set; everything else follows the default
  policyOverrides: string[];
  enabled: boolean;
  lastSeenAt: Date | null;
  // The person this machine belongs to, and the only thing that decides what it may reach: null
  // for a worker enrolled before BP-358, which claims nothing until it is enrolled again
  owner?: Types.ObjectId | IUser | null;
  // Which projects the operator picked for this machine, from the browser screen that lists them.
  // Stored because it cannot be derived: what a machine HAS is its reported checkouts, and what
  // somebody WANTS it to have is a different question — the gap between the two is exactly the
  // work the app then does (clone the missing, remove the unwanted). Empty means nobody has ever
  // used that screen, which is not the same as "wants nothing" and must not be read as a request
  // to remove everything.
  desiredProjects?: Types.ObjectId[];
  // The user this machine acts as — see src/lib/worker-user.ts
  identity: Types.ObjectId | null;
  bindingError: string;
  // The projects whose checkout here cannot run the build and test gates, as the machine said (BP-1165)
  gatesRefused?: { project: Types.ObjectId; reason: string }[];
  preflight: WorkerPreflight | null;
  command: "" | "pause" | "resume" | "stop";
  commandIssuedAt: Date | null;
  commandAckedAt: Date | null;
  // What the machine says its loop is doing, whoever halted it. Absent from a worker too old to
  // say, which is then read from the command it acknowledged.
  halt?: WorkerHalt | null;
  createdAt: Date;
  updatedAt: Date;
}

export type WorkerHaltSource = "board" | "machine";

export interface ApiWorkerHalt {
  paused: boolean;
  by: WorkerHaltSource | null;
  command: "pause" | "stop" | null;
}

/** Whether a machine is taking work at all, whatever project is asking */
export interface ApiMachineCondition {
  state: "disabled" | "stale" | "held" | "paused" | "stopped" | "failing" | "live";
  haltedBy: WorkerHaltSource | null;
}

export interface WorkerHalt extends ApiWorkerHalt {
  reportedAt: Date;
}

export interface ApiWorker {
  _id: string;
  name: string;
  host: string;
  platform: string;
  version: string;
  protocolVersion: number;
  repos: WorkerRepo[];
  // Whose machine this is. Null is not cosmetic: such a worker reaches no project at all.
  owner: ApiUserSummary | null;
  policy: WorkerPolicy;
  policyOverrides: string[];
  enabled: boolean;
  lastSeenAt: string | null;
  bindingError: string;
  preflight: ApiWorkerPreflight | null;
  command: "" | "pause" | "resume" | "stop";
  commandIssuedAt: string | null;
  commandAckedAt: string | null;
  halt: ApiWorkerHalt | null;
  condition: ApiMachineCondition;
  createdAt: string;
  updatedAt: string;
  stale: boolean;
  // The task this worker holds right now, if any. Phase lives on the task, not the worker, so the
  // route has to join — a worker document alone cannot answer "what is it doing".
  currentTask?: ApiWorkerTask;
}

export interface ApiWorkerTask {
  taskId: string;
  taskKey: string;
  title: string;
  phase?: string;
  phaseAt?: string | null;
}

export interface ITaskExecution {
  runId: string;
  lastRunId?: string;
  workerId: string;
  attempts: number;
  // Absent until a run ends with a question for a person
  questions?: number;
  startedAt: Date | null;
  lastError: string;
  // Whether the claim is what assigned the task, which decides whether releasing it may clear the
  // assignee again. Absent on anything claimed before the field existed, where it means true.
  assignedByRun?: boolean;
  // The column the last claim or release moved the task out of (BP-1045)
  statusBefore?: string;
  // Absent until the run that holds the task reports one, and unset again the moment it leaves
  // the active column — so "no phase" is a missing field, never a stale one
  phase?: string;
  phaseAt?: Date | null;
  phaseSeq?: number;
  // Who asked for the run named here to end, until it does (BP-1278)
  stop?: { runId: string; by: Types.ObjectId | string; at: Date };
  withheld?: (Withheld & { runId: string })[];
}

/** Which of the workers in use are too old for something; null where none is */
export type OutdatedWorkers = "all" | "some" | null;

/** What a claim did not give its run, by the run's own record once it ends */
export interface Withheld {
  /** The agent had skills, and the worker was too old to use any */
  skillsUnsupported?: boolean;
  /** By name: skills saved before a rule they break */
  skillsLeftOut?: string[];
  /** The board had rules, and the worker was too old to use any */
  rulesUnsupported?: boolean;
  /** How many of the board's rules break a check made after they were saved */
  rulesLeftOut?: number;
}

/**
 * An agent session working a task by hand over MCP (BP-1246). Not `execution`: nothing here drives a
 * machine. The whole field is hidden from every read, and the two hashes are never in an answer.
 */
export interface ITaskHold {
  user: Types.ObjectId;
  client: string;
  // Null for a connection that sends no session id
  sessionHash: string | null;
  credentialHash: string;
  takenAt: Date;
  renewedAt: Date;
  // The open question its session waits on (BP-1270). Only this says it is open, so whatever ends the hold closes it
  question?: Types.ObjectId | null;
  // What the task was before, which giving it back restores
  from: {
    status: string;
    assignee: Types.ObjectId | null;
    assignedBy: Types.ObjectId | null;
    pmAssignedFor: Types.ObjectId | null;
  };
}

/**
 * The session a person took a task back from (BP-1281), kept so its next write is refused and told
 * who did. Hidden from every read, as the hold is.
 */
export interface ITaskHoldTakenBack {
  by: Types.ObjectId;
  // Whose session it was
  user: Types.ObjectId;
  at: Date;
  sessionHash: string | null;
  credentialHash: string;
  // Set by the first refusal: after it the session may take the task again on purpose
  told: boolean;
  // The same for the connection's other sessions, one of which may be that agent after a reconnect
  toldAnother: boolean;
}

/** Who holds a task, for a reader or a refusal. Absolute times: an age would change the answer on every poll. */
export interface ApiTaskHold {
  user: { username: string; fullName: string } | null;
  client: string;
  /** A few characters that tell two sessions of one person apart; absent for a client that sends no session id */
  session?: string;
  since: string;
  renewedAt: string;
  /** Null while its session waits for an answer: until then it does not run out */
  expiresAt: string | null;
  /** Nothing heard from the session for `SESSION_QUIET_MS` */
  quiet: boolean;
  /** Silent past its lease when this was answered, so another session may take the task */
  over: boolean;
  /** Where the task goes if the hold is given back or taken back now (GET task only) */
  back?: { column: string; assignee: { username: string; fullName: string } | null };
}

/** What a card or a row shows of a hold. No `renewedAt`: every call of the session would change the board's answer. */
export type ApiBoardHold = Pick<ApiTaskHold, "user" | "client" | "session" | "since" | "quiet"> & {
  /** When the session was last heard from; only once it has gone quiet, when that no longer changes */
  lastHeardAt?: string;
};

/**
 * How far a refused change has got. `pending` waits on a person; `accepted` and `declined` wait on
 * the machine that holds the work; the rest are what it reported back.
 *
 * ```
 * pending  -> accepted | declined | abandoned
 * accepted -> delivered | refused | failed
 * declined -> discarded
 * refused | failed -> accepted            (a second reading is not owed for a network fault)
 * anything not settled -> superseded      (a new claim on the same task)
 * ```
 */
export const TASK_DECISION_STATES = [
  "pending",
  "accepted",
  "declined",
  "abandoned",
  "delivered",
  "refused",
  "failed",
  "discarded",
  "superseded",
] as const;

export type TaskDecisionState = (typeof TASK_DECISION_STATES)[number];

/**
 * A change a gate refused, offered to a person to accept or decline.
 *
 * Neither the branch nor the worktree path is stored. A server-supplied branch name reaching
 * `git push` is a force-push to the default branch waiting to happen, and where a checkout lives
 * has always been the machine's own business — the worker recomputes both.
 */
export interface ITaskDecision {
  /** The gate that refused, by name, so the panel says what this is a reply to. */
  gate: string;
  /**
   * Every file the change touches — not the subset that tripped the gate. Accepting pushes all of
   * it, and the panel says so, which is why the COUNT is stored beside the list: the list is
   * bounded for rendering and the count is not, so a change of seven hundred files cannot be
   * shown as five hundred on the one sentence whose job is to say how much is being consented to.
   */
  files: string[];
  fileCount: number;
  /** The subset that tripped the gate, so the panel can say why it is here. */
  protectedFiles: string[];
  protectedFileCount: number;
  /** The change itself, as `collectDiff` bounded it and with secrets redacted. */
  patch: string;
  /** `DiffStats.truncated`: a change too large to show is one nobody can honestly accept. */
  patchTruncated: boolean;
  /** Over the patch before redaction, which is what the machine re-derives at settle time. */
  patchSha256: string;
  commit: string;
  workerId: string;
  taskKey: string;
  title: string;
  /** False when accepting is not on offer at all — a workflow file, or a patch that was cut. */
  acceptable: boolean;
  unacceptableReason: string;
  state: TaskDecisionState;
  decidedBy: Types.ObjectId | IUser | null;
  decidedAt: Date | null;
  prUrl: string;
  error: string;
  attempts: number;
  /** When the machine last delivered a change a person accepted here, this one or one before it. */
  deliveredAt?: Date;
  /** The accepted changes delivered before this one, each with the machine that did it. */
  accepted?: { commit: string; workerId: string }[];
  createdAt: Date;
}

export const TASK_QUESTION_KINDS = ["question", "plan"] as const;
export type TaskQuestionKind = (typeof TASK_QUESTION_KINDS)[number];

/** `open` waits on a person. `closed` was never answered here: a run took the task up again first, or the session that asked no longer holds it. */
export const TASK_QUESTION_STATES = ["open", "answered", "closed"] as const;
export type TaskQuestionState = (typeof TASK_QUESTION_STATES)[number];

export const PLAN_VERDICTS = ["approved", "rejected"] as const;
export type PlanVerdict = (typeof PLAN_VERDICTS)[number];

/** What the page needs to know of the task's newest plan besides its text */
export interface ApiPlanStanding {
  /** The task text a reader has in front of them; sent back with an approval */
  basis: string;
  /** The task's title, description or checklist changed since the plan was written, or since it was approved */
  edited: boolean;
  /** The agent the task names now has a Plan step */
  agentPlans: boolean;
  /** The task reached a done column after the approval, which used it up */
  finished: boolean;
  /** A run has started since, whatever it did */
  ranSince: boolean;
}

export const TASK_QUESTION_ASKERS = ["worker", "session"] as const;

export interface ITaskQuestion {
  _id: Types.ObjectId;
  kind: TaskQuestionKind;
  askedBy: {
    kind: (typeof TASK_QUESTION_ASKERS)[number];
    workerId: string;
    runId: string;
    /** The block that asked, and its place in the agent's sequence: a sequence may hold one block twice */
    step: string;
    stepName: string;
    stepIndex: number | null;
    /** The asking machine can go on from what the run had done, so it is offered the answered task first */
    workKept?: boolean;
  };
  text: string;
  reason: string;
  options: string[];
  /** One of `options`, or empty */
  recommended: string;
  state: TaskQuestionState;
  /** The column the question left the task in, and the one an answer sends it back to */
  askedIn: string;
  returnTo: string;
  askedAt: Date;
  /** For a plan: the fingerprint (planBasis) of the task text it was written for */
  basis?: string;
  /** For a plan, `verdict`, with the remarks or the reason in `text` and the task text it was judged against in `basis` */
  answer?: { option: string; text: string; by: Types.ObjectId | IUser; at: Date; verdict?: PlanVerdict; basis?: string };
}

/** What sent delivered work back: so far only a person, with remarks */
export const SEND_BACK_REASONS = ["remarks", "ci"] as const;

/** A check that stands in the way of a commit */
export interface FailedCheck {
  name: string;
  /** GitHub's own page of it, null where somebody else reported the check */
  url: string | null;
  /** Of a GitHub Actions job, whose log can be read */
  job: number | null;
}

/** One of all that failed on a commit */
export interface FailedOnCommit extends FailedCheck {
  /** It is why the commit counts as failed; any other failed beside it */
  blocks: boolean;
  cancelled: boolean;
}

/** Delivered work sent back, to be corrected on the pull request it is on (BP-1269) */
export interface ITaskSentBack {
  _id: Types.ObjectId;
  reason: (typeof SEND_BACK_REASONS)[number];
  /** What a person asks for; empty where no person sent it */
  remarks: string;
  by: Types.ObjectId | IUser;
  at: Date;
  pullRequest: string;
  /** Comments on the pull request that the person picked, with the text they saw (BP-1286) */
  comments?: PickedComment[];
  /** The last run before it, whose record may arrive later */
  afterRun: string;
  /** Of a round no person started (BP-1274): the commit that was judged, what stood in its way and which round it is */
  round?: { number: number; head: string; failed: FailedCheck[] };
}

/** A comment on a pull request. Anybody may have written it, so it is data wherever it goes. */
export interface PickedComment {
  author: string;
  bot: boolean;
  /** `path:line`, or empty for one on the whole pull request */
  place: string;
  resolved: boolean;
  /** Written on lines the pull request has changed since */
  outdated: boolean;
  text: string;
  at: string;
  /** Empty where GitHub gave none on its own site */
  url: string;
}

export interface ApiPullRequestComment extends PickedComment {
  id: string;
  /** Names all a person is shown of it, so that what is sent is what was shown */
  version: string;
  /** Only the start of it is here, and it cannot be picked */
  tooLong: boolean;
}

export interface ApiPullRequestComments {
  comments: ApiPullRequestComment[];
  /** There are more than these on GitHub */
  incomplete: boolean;
  /** GitHub failed to answer for some, so one that is not here may still be there */
  partial?: true;
}

export interface ApiSendBack {
  /** The open pull request the work is on */
  pullRequest?: { url: string; number: number; title: string; branch?: string };
  /** Whether this reader could send it back now: a person in the app who may edit and move the task */
  canSend: boolean;
  /** Whether the board has a token to read the pull request's comments with; only where this reader can send */
  canPick?: true;
  /** Set while the task waits for the run that corrects it, or that run is under way */
  sent?: {
    remarks: string;
    comments?: PickedComment[];
    /** Set where CI sent it and not a person */
    round?: { number: number; of: number; failed: Pick<FailedCheck, "name" | "url">[] };
    by: { _id: string; username: string; fullName: string } | null;
    at: string;
    /** Absent while a run has it */
    handover?: ApiHandoverVerdict;
    /** Every machine that could take it has a worker from before it could continue a pull request */
    machineNeedsUpdate?: true;
  };
}

export interface ApiTaskQuestion {
  id: string;
  kind: TaskQuestionKind;
  askedBy: { kind: (typeof TASK_QUESTION_ASKERS)[number]; stepName: string };
  text: string;
  reason: string;
  options: string[];
  recommended: string;
  state: TaskQuestionState;
  /** The column the task waits in for an answer */
  askedIn: string;
  /** The approved column the run took it from */
  returnTo: string;
  /** Whether this reader could answer it now: a person in the app who may edit and move the task */
  canAnswer: boolean;
  askedAt: string;
  answer: {
    option: string;
    text: string;
    by: { _id: string; username: string; fullName: string } | null;
    at: string;
    verdict?: PlanVerdict;
  } | null;
  /** On the task's newest plan only */
  plan?: ApiPlanStanding;
}

export type ApiHandoverVerdict = { willRun: true } | { willRun: false; why: string };

export interface ApiTaskDecision {
  gate: string;
  /**
   * The whole change is a COUNT here and not a list. The panel renders only the count and the
   * subset that tripped the gate, and the full list — up to five hundred paths — would otherwise
   * travel on every task-detail read and on the poll that exists to be narrow.
   */
  fileCount: number;
  protectedFiles: string[];
  protectedFileCount: number;
  patch: string;
  patchTruncated: boolean;
  commit: string;
  workerId: string;
  workerName?: string;
  /** When that machine was last heard from, so the panel can say nobody is coming back. */
  workerLastSeenAt?: string | null;
  taskKey: string;
  title: string;
  acceptable: boolean;
  unacceptableReason: string;
  /**
   * Whether the reader may answer at all. Computed where the machine's owner is known, so the
   * screen does not offer a button that answers 403 — the bar is the owner or an instance admin,
   * which is above project membership and above what reading this record takes.
   */
  canDecide: boolean;
  state: TaskDecisionState;
  decidedBy?: { _id: string; username: string; fullName: string } | null;
  decidedAt: string | null;
  prUrl: string;
  /**
   * Whether that url names this project's own repository. The url is worker-supplied and its shape
   * is checked at the settle route, but not which repository it names — so the panel offers it as
   * a link only when this is true, and prints it as text otherwise (BP-604). A project that names
   * no repository has nothing to disagree with, and this is true there.
   */
  prUrlNamesRepo: boolean;
  error: string;
  createdAt: string;
}

export interface GroupRole {
  group: string;
  role: ProjectRole;
}

/** What the board knows about a provider token's health; never the token itself (BP-1108). */
export interface RepositoryConnection {
  rejectedAt: Date | null;
  login: string;
  expiresAt: Date | null;
  lastSyncAt: Date | null;
  lastSyncLinked: number;
  lastSyncTasks: number;
  /** The expiry an owner has already been told about, so one token is announced once */
  expiryNotifiedFor: Date | null;
  /** What GitHub refused this token when CI results were asked for; absent before BP-1289 */
  missingAccess?: ("checks" | "statuses")[];
  /** GitHub's rate limit refused a reread a delivery asked for, and this is when it lifts */
  pausedUntil?: Date | null;
}

export type GithubDeliveryResult =
  | "reading"
  | "stored"
  | "ci_unread"
  | "no_task"
  | "ping"
  | "ignored_event"
  | "other_repository"
  | "no_token"
  | "token_rejected"
  | "paused"
  | "capped"
  | "failed";

export interface GithubWebhook {
  secret: string;
  createdAt: Date | null;
  lastDelivery?: {
    at: Date;
    event: string;
    result: GithubDeliveryResult;
    detail: string;
    /** What it was about, empty when there was nothing to ask GitHub */
    repository: string;
    sha: string;
  } | null;
}

export interface ApiGithubWebhook {
  /** Where GitHub sends deliveries; null on an instance that does not know its own address */
  address: string | null;
  configured: boolean;
  /** The stored secret no longer opens, so every delivery is refused until it is replaced */
  unreadable: boolean;
  /** Whether this instance also syncs in the background, which is what makes up for a lost delivery */
  syncs: boolean;
  createdAt: string | null;
  lastDelivery: { at: string; event: string; result: GithubDeliveryResult; detail: string } | null;
}

export type ApiRepositoryConnection = {
  [K in keyof RepositoryConnection]: RepositoryConnection[K] extends Date | null ? string | null : RepositoryConnection[K];
};

export interface IProject {
  _id: Types.ObjectId;
  /** Which identity provider groups give which role on the board; empty means the board is not mapped. */
  groupRoleMap?: GroupRole[];
  name: string;
  key: string;
  /** Keys this project used to have, so a rename does not orphan its pull requests */
  formerKeys: string[];
  description: string;
  icon: string;
  categories: IProjectCategory[];
  columns: IProjectColumn[];
  /** Absent on a board that never had any */
  columnRules?: IColumnRule[];
  /** Only where it is asked for by name */
  boardRules?: IBoardRule[];
  taskTemplates: ITaskTemplate[];
  savedViews: ISavedView[];
  customFields: ICustomField[];
  // Which custom field's numeric value sums as this project's estimate. "" means the
  // project does not estimate. Must always name a live number field — cleared by the
  // custom-fields route the moment that field is archived or deleted.
  estimateFieldId: string;
  webhookSigningVersion?: number;
  webhooks: IWebhook[];
  notificationChannels: INotificationChannel[];
  worker: ProjectWorkerConfig;
  repositoryUrl: string;
  repositories: { _id: Types.ObjectId; url: string; name?: string }[];
  /** @deprecated superseded by repositoryUrl; read only as a migration fallback */
  githubRepo: string;
  githubToken: string;
  deploymentEnvironment: string;
  triageMode: TriageMode;
  doneWindowDays?: number;
  deploymentSync: { syncedThrough: Date | null; blockedUntil: Date | null; lastError?: string };
  githubConnection?: RepositoryConnection;
  githubWebhook?: GithubWebhook | null;
  gitlabConnection?: RepositoryConnection;
  /** @deprecated superseded by repositoryUrl; read only as a migration fallback */
  gitlabRepo: string;
  gitlabHost: string;
  gitlabToken: string;
  codaHost: string;
  codaDocId: string;
  codaTableId: string;
  codaToken: string;
  jiraHost: string;
  jiraEmail: string;
  jiraProjectKey: string;
  /** The type of issue a new task makes in Jira; empty makes none */
  jiraIssueType: string;
  jiraIssueTypeSince: Date | null;
  jiraStatuses: Record<string, string>;
  jiraToken: string;
  taskCounter: number;
  /** Moves with every change to the board; read only by board-watch.ts */
  boardVersion?: number;
  sortOrder: number;
  pm?: IPmConfig;
  createdBy: Types.ObjectId | IUser | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface IPmAction {
  tool: string;
  taskKey?: string;
  summary: string;
  at: Date;
}

export const PM_PROPOSAL_STATES = ["pending", "applying", "applied", "dismissed", "failed"] as const;
export type PmProposalState = (typeof PM_PROPOSAL_STATES)[number];

export interface IPmProposalOperation {
  kind: string;
  args: Record<string, unknown>;
  summary: string;
  applied: boolean;
}

export interface IPmProposal {
  status: PmProposalState;
  operations: IPmProposalOperation[];
  decidedBy: Types.ObjectId | null;
  decidedAt: Date | null;
  error: string;
}

export const PM_TRIGGER_TYPES = ["chat", "daily_review", "needs_human_review"] as const;
export type PmTriggerType = (typeof PM_TRIGGER_TYPES)[number];

export interface PmMessageTrigger {
  type: PmTriggerType;
  taskKey?: string;
}

/** What a PM turn records about itself; its cost is the gateway's usage rows */
export interface IPmUsage {
  /** The turn stopped because it ran out of steps, not because it was finished */
  hitStepLimit: boolean;
}

export interface IPmMessage {
  _id: Types.ObjectId;
  project: Types.ObjectId;
  role: "user" | "assistant";
  content: string;
  usage?: IPmUsage;
  actions: IPmAction[];
  proposal?: IPmProposal | null;
  attachments: PmAttachment[];
  trigger: PmMessageTrigger;
  triggeredBy: Types.ObjectId | IUser | null;
  createdAt: Date;
}

export const PM_TRIGGER_STATES = ["pending", "running", "done", "failed"] as const;
export type PmTriggerState = (typeof PM_TRIGGER_STATES)[number];

export interface IPmTrigger {
  _id: Types.ObjectId;
  project: Types.ObjectId;
  type: "needs_human_review";
  taskKey: string;
  task: Types.ObjectId;
  state: PmTriggerState;
  active: boolean;
  attempts: number;
  lastError: string;
  createdAt: Date;
  updatedAt: Date;
}

/** What CI says about a linked pull request's head commit. `unknown` means this instance could not ask. */
export type CiState = "none" | "running" | "success" | "failure" | "unknown";

export interface ILinkedPR {
  _id: Types.ObjectId;
  provider?: "github" | "gitlab";
  number: number;
  title: string;
  state: "open" | "closed" | "merged";
  url: string;
  mergedAt: Date | null;
  updatedAt: Date;
  // Optional across the wire and in the database: a link stored before BP-443 has none of the three
  ci?: CiState;
  ciLabel?: string | null;
  /** The page of the check `ciLabel` names, absent on a link no sync has rewritten since BP-1291 */
  ciUrl?: string | null;
  headSha?: string | null;
  // Since BP-1289, so absent on a link no sync has rewritten since
  /** Something ran and passed. `ci` alone is not proof: it reads `success` when every check was skipped. */
  ciPassed?: boolean;
  /** `ciLabel` is a required check that has not reported. Only ever with `ci: "running"`. */
  ciNotReported?: boolean;
  /** `ci` is from an earlier read: a newer run may have replaced it, and GitHub did not say */
  ciDoubted?: boolean;
  /** When `ci` was read, null where it has not been */
  ciReadAt?: Date | null;
  baseBranch?: string | null;
  draft?: boolean;
  /** `owner/name` the head came from. Null or absent is "unknown or deleted", never "the same repository". */
  headRepository?: string | null;
  headBranch?: string | null;
}

/** A person's approval of one pull request as it stood at one commit, given on the board (BP-1290). One for each pull request of a board. */
export interface IPullRequestApproval {
  _id: Types.ObjectId;
  project: Types.ObjectId;
  /** `host/owner/name#number`, in lower case */
  pullRequest: string;
  /** Its address when it was approved */
  url: string;
  commit: string;
  /** The branch it went into then; null when the board had not read it */
  baseBranch?: string | null;
  user: Types.ObjectId | IUser;
  approvedAt: Date;
}

export interface ApiPullRequestApproval {
  /** The linked pull request it is about, by the address of the link */
  url: string;
  commit: string;
  /** The branch it went into when it was approved; null when that was not known */
  baseBranch: string | null;
  /** It counts for nothing now: a later commit came, it goes into another branch, or its latest commit is not known */
  outOfDate: boolean;
  /** Null once the account is deleted */
  by: ApiUserSummary | null;
  at: string;
}

export interface ApiLinkedPR {
  _id: string;
  provider?: "github" | "gitlab";
  number: number;
  title: string;
  state: "open" | "closed" | "merged";
  url: string;
  mergedAt: string | null;
  updatedAt: string;
  ci?: CiState;
  ciLabel?: string | null;
  /** The page of the check `ciLabel` names, absent on a link no sync has rewritten since BP-1291 */
  ciUrl?: string | null;
  headSha?: string | null;
  // Since BP-1289, so absent on a link no sync has rewritten since
  /** Something ran and passed. `ci` alone is not proof: it reads `success` when every check was skipped. */
  ciPassed?: boolean;
  /** `ciLabel` is a required check that has not reported. Only ever with `ci: "running"`. */
  ciNotReported?: boolean;
  /** `ci` is from an earlier read: a newer run may have replaced it, and GitHub did not say */
  ciDoubted?: boolean;
  /** When `ci` was read, null where it has not been */
  ciReadAt?: string | null;
  baseBranch?: string | null;
  draft?: boolean;
  /** `owner/name` the head came from. Null or absent is "unknown or deleted", never "the same repository". */
  headRepository?: string | null;
  headBranch?: string | null;
}

export interface IChecklistItem {
  _id: Types.ObjectId;
  text: string;
  done: boolean;
}

export interface ApiChecklistItem {
  _id: string;
  text: string;
  done: boolean;
}

// Sprint statuses
export type SprintStatus = "planned" | "active" | "completed";

export const SPRINT_STATUSES: SprintStatus[] = ["planned", "active", "completed"];

export const SPRINT_STATUS_LABELS: Record<SprintStatus, string> = {
  planned: "Planned",
  active: "Active",
  completed: "Completed",
};

export interface ISprint {
  _id: Types.ObjectId;
  project: Types.ObjectId | IProject;
  name: string;
  startDate: Date;
  endDate: Date;
  goal: string;
  status: SprintStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface ApiSprint {
  _id: string;
  project: string;
  name: string;
  startDate: string;
  endDate: string;
  goal: string;
  status: SprintStatus;
  taskCount?: number;
  doneCount?: number;
  // Present only when the project designates an estimate field
  estimateTotal?: number;
  estimateDone?: number;
  createdAt: string;
  updatedAt: string;
}

export type RecurrenceFrequency = "daily" | "weekly" | "monthly";

export const RECURRENCE_FREQUENCIES: RecurrenceFrequency[] = ["daily", "weekly", "monthly"];

export interface IRecurrence {
  frequency: RecurrenceFrequency;
  interval: number;
  /** The day the series stops after. Null — and absent, on a task stored before BP-463 — is a series with no end. */
  endDate?: Date | null;
  /** The day of the month a monthly series was set to, so a short month's clamp is not permanent (BP-486). Server-side; no client sends it. */
  anchorDay?: number | null;
}

export interface ITask {
  _id: Types.ObjectId;
  project: Types.ObjectId | IProject;
  taskNumber: number;
  title: string;
  description: string;
  priority: Priority;
  category: Category;
  status: string;
  assignee: Types.ObjectId | IUser | null;
  // Who set assignee; absent on a task assigned before BP-358
  assignedBy?: Types.ObjectId | null;
  pmAssignedFor?: Types.ObjectId | null;
  dueDate: Date | null;
  checklist: IChecklistItem[];
  linkedPRs: ILinkedPR[];
  blockedBy: (Types.ObjectId | ITask)[];
  relations: ITaskRelation[];
  watchers: Types.ObjectId[];
  sprint: Types.ObjectId | ISprint | null;
  agent: Types.ObjectId | IAgent | null;
  customFieldValues: Map<string, unknown>;
  recurrence: IRecurrence | null;
  recurringParentId: Types.ObjectId | null;
  order: number;
  execution: ITaskExecution;
  // Absent unless the read asks for it, and on every task no agent session holds
  hold?: ITaskHold | null;
  // The same, and on every task nobody took back from a session
  holdTakenBack?: ITaskHoldTakenBack | null;
  // Absent on every task that has never had a change refused, which is nearly all of them
  decision?: ITaskDecision | null;
  // Absent until a run ends with a question for a person; never selected unless asked for
  question?: ITaskQuestion;
  /** Answered ones a newer question took the place of, oldest first */
  earlierQuestions?: ITaskQuestion[];
  /** Oldest first; never selected unless asked for */
  sentBack?: ITaskSentBack[];
  // Absent on a task created while its board's triage was off
  triage?: ITaskTriage;
  // Absent or null on a task nobody archived, which is nearly all of them
  archivedAt?: Date | null;
  archivedBy?: Types.ObjectId | IUser | null;
  generatedBy?: GeneratedBy;
  createdBy: Types.ObjectId | IUser;
  createdAt: Date;
  updatedAt: Date;
  externalRef?: ExternalRef;
}

export interface IReaction {
  emoji: string;
  user: Types.ObjectId | IUser;
}

export interface IComment {
  _id: Types.ObjectId;
  task: Types.ObjectId | ITask;
  author: Types.ObjectId | IUser;
  body: string;
  reactions: IReaction[];
  source?: ActivitySource;
  sourceDetail?: string;
  editedSource?: ActivitySource;
  editedSourceDetail?: string;
  generatedBy?: GeneratedBy;
  createdAt: Date;
  updatedAt: Date;
  externalRef?: ExternalRef;
}

// API response types (serialized, no ObjectId)
export interface LegalTerms {
  version: string;
  terms: string;
  privacy: string;
}

export interface ApiUser {
  _id: string;
  username: string;
  fullName: string;
  email: string;
  emailNotifications: boolean;
  emailDigest?: boolean;
  collapseEmptyColumns?: boolean;
  role: UserRole;
  createdAt: string;
  /** When the address was last proven to reach the account; null for an address only typed in */
  emailVerifiedAt?: string | null;
  deactivatedAt?: string | null;
  lastSignInAt?: string | null;
  lastActiveAt?: string | null;
  /** How the account can sign in: "Password" and each configured provider it linked (BP-831) */
  signInMethods?: string[];
}

/** What GET /api/projects/:id/assignable-users returns: enough to name someone and assign them */
export interface ApiUserSummary {
  _id: string;
  username: string;
  fullName: string;
  /** False for a viewer or commenter: readable and mentionable, never given work */
  assignable?: boolean;
}

// Enough to NAME the agent a task carries. `/api/agents` answers only with agents the reader may
// choose, so a personal agent belonging to somebody else is absent from that list — and a picker
// that cannot resolve the id renders its empty state, which says "No agent" over a task that has
// one. The name has to travel with the task itself.
export interface ApiAgentSummary {
  _id: string;
  name: string;
}

export interface ApiLabel {
  _id: string;
  name: string;
  color: string;
}

export interface ApiTaskTemplate {
  _id: string;
  name: string;
  title: string;
  description: string;
  category: Category;
  acceptanceCriteria: string;
}

export interface ApiProject {
  worker: ProjectWorkerConfig;
  _id: string;
  name: string;
  key: string;
  // Every key this board has answered to. Renaming a project renames all its task keys at once
  // while the text people already wrote keeps the old prefix, so recognising a written reference
  // needs both — see remarkTaskReferences.
  formerKeys?: string[];
  description: string;
  icon: string;
  categories?: ApiProjectCategory[];
  columns?: ApiProjectColumn[];
  columnRules?: IColumnRule[];
  taskTemplates: ApiTaskTemplate[];
  customFields: ApiCustomField[];
  estimateFieldId: string;
  webhooks: ApiWebhook[];
  notificationChannels: ApiNotificationChannel[];
  repositoryUrl: string;
  /** The first is the primary, which repositoryUrl mirrors (BP-986) */
  repositories?: { id: string; url: string; name: string }[];
  // Which of the two integrations that URL's host resolves to, "" when neither
  repositoryProvider: "github" | "gitlab" | "";
  // This instance's GitHub web origin, so a draft URL is classified the way the server will
  githubWebBase?: string;
  githubTokenSet: boolean;
  githubConnection?: ApiRepositoryConnection;
  gitlabConnection?: ApiRepositoryConnection;
  deploymentEnvironment?: string;
  triageMode?: TriageMode;
  doneWindowDays?: number;
  gitlabHost?: string;
  gitlabTokenSet?: boolean;
  codaHost?: string;
  codaDocId?: string;
  codaTableId?: string;
  codaTokenSet?: boolean;
  jiraHost?: string;
  jiraEmail?: string;
  jiraProjectKey?: string;
  jiraIssueType?: string;
  jiraStatuses?: Record<string, string>;
  jiraTokenSet?: boolean;
  taskCounter: number;
  sortOrder?: number;
  // Sidebar badges, computed by the list endpoint only
  taskCount?: number;
  hasActiveSprint?: boolean;
  pm?: ApiPmConfig;
  pmAvailable?: boolean;
  // The PM agent would run if the organisation had a key of its own or a plan that includes ours
  pmNeedsPlan?: boolean;
  // The key the organisation stored can no longer be read, so it has to be entered again
  pmKeyUnreadable?: boolean;
  // The operator has switched its AI key off for this organisation, which has none of its own
  pmLocked?: boolean;
  createdBy?: ApiUser | string;
  canAdmin?: boolean;
  permissions?: Permission[];
  createdAt: string;
  updatedAt: string;
}

export interface ApiProjectMember {
  _id: string;
  username: string;
  fullName: string;
  relation: ProjectRole | null;
  /** Set by the identity provider's group mapping, until somebody changes it by hand. */
  source?: GrantSource;
  instanceAdmin: boolean;
  deactivated?: boolean;
}

export interface ApiMemberCandidate {
  _id: string;
  username: string;
  fullName: string;
}

export interface ApiPmMcpServer {
  name: string;
  url: string;
  authType: PmMcpAuthType;
  allowWrites: boolean;
  toolAllowlist: string[];
  enabled: boolean;
  hasAuthToken: boolean;
  oauthStatus?: PmMcpOauthStatus;
  oauthClientId?: string;
}

export interface ApiPmConfig {
  enabled: boolean;
  lockedByInstance?: boolean;
  model: string;
  contextNotes: string;
  links: IPmLink[];
  mcpServers?: ApiPmMcpServer[];
  autonomy?: IPmAutonomy;
}

export interface ApiPmAction {
  tool: string;
  taskKey?: string;
  summary: string;
  at: string;
}

export interface PmAttachment {
  fileId: string;
  mimeType: string;
  width?: number;
  height?: number;
  bytes?: number;
}

export interface ApiPmProposal {
  status: PmProposalState;
  operations: { kind: string; summary: string; applied: boolean }[];
  decidedBy: string | null;
  decidedAt: string | null;
  error: string;
}

export interface ApiPmMessage {
  _id: string;
  project: string;
  role: "user" | "assistant";
  content: string;
  actions: ApiPmAction[];
  proposal?: ApiPmProposal | null;
  attachments?: PmAttachment[];
  trigger: PmMessageTrigger;
  triggeredBy: ApiUser | string | null;
  createdAt: string;
}

export const RELATION_TYPES = ["relates", "duplicates", "parent_of"] as const;
export type RelationType = (typeof RELATION_TYPES)[number];

// Every dependency kind the UI can add, including the one stored as blockedBy
export const DEPENDENCY_TYPES = ["blocked_by", ...RELATION_TYPES] as const;
export type DependencyType = (typeof DEPENDENCY_TYPES)[number];

export interface ITaskRelation {
  task: Types.ObjectId | ITask;
  type: RelationType;
}

export interface ApiTaskRelation {
  task: ApiTaskLink;
  type: RelationType;
}

export interface ApiTaskLink {
  _id: string;
  taskNumber: number;
  title: string;
  status: TaskStatus;
  category?: Category;
  archivedAt?: string | null;
  assignee?: { _id: string; username: string; fullName: string } | null;
  createdBy?: unknown;
}

/** Children of an epic, counted on the server; `done` is the board's done column role, not an id */
export interface ApiEpicProgress {
  total: number;
  done: number;
  byStatus: Record<string, number>;
}

export interface ApiRecurrence {
  frequency: RecurrenceFrequency;
  interval: number;
  endDate?: string | null;
  anchorDay?: number | null;
}

export interface ApiTask {
  _id: string;
  project: string;
  taskKey: string;
  taskNumber: number;
  title: string;
  description: string;
  priority: Priority;
  category: Category;
  status: TaskStatus;
  assignee: ApiUser | null;
  // Who set the assignee, and the only thing that says whether a machine may act on it: a task is
  // run unattended when its assignee handed it to themselves. Absent on anything assigned before
  // BP-358, where the answer is not recorded anywhere and is deliberately not guessed.
  assignedBy?: ApiUserSummary | string | null;
  pmAssignedFor?: ApiUserSummary | string | null;
  dueDate: string | null;
  checklist: ApiChecklistItem[];
  linkedPRs: ApiLinkedPR[];
  blockedBy: ApiTaskLink[];
  blocking: ApiTaskLink[];
  relations: ApiTaskRelation[];
  relatedFrom: ApiTaskRelation[];
  /**
   * The task's parent, resolved on the server from the far end that stores the link. Optional
   * because only the list route supplies it — the detail screen reads the same fact out of its own
   * `relatedFrom`, and the board derives that in the browser for the tasks it loaded. This field
   * is what answers when the parent is not one of them, which a sprint-scoped board is full of.
   */
  parent?: ApiTaskLink | null;
  /** Present on a task that has children; the list route and the task GET supply it */
  progress?: ApiEpicProgress;
  watchers: string[];
  sprint: string | null;
  // Populated where the task is read whole, a bare id where a writer echoes back what it sent —
  // the same union `assignedBy` above carries, and for the same reason
  agent?: ApiAgentSummary | string | null;
  customFieldValues: Record<string, unknown>;
  recurrence: ApiRecurrence | null;
  recurringParentId: string | null;
  order: number;
  createdBy: ApiUser | string;
  createdAt: string;
  updatedAt: string;
  execution?: ApiTaskExecution;
  /** Of the linked pull requests a person has approved (GET task only) */
  approvals?: ApiPullRequestApproval[];
  /** When the last run began, where it left a journal; only while none is under way (GET task). Then `proof.lastRunWithoutPullRequest` is of the same run */
  lastRunJournal?: string;
  /** The agent session working on it, live or expired (GET task and the hold route) */
  hold?: ApiTaskHold;
  decision?: ApiTaskDecision;
  /** GET task only */
  question?: ApiTaskQuestion;
  earlierQuestions?: ApiTaskQuestion[];
  /** Set only while an answered question waits for the run that will read it */
  handover?: ApiHandoverVerdict;
  /** GET task only, and only where there is something to send back or something was sent */
  sendBack?: ApiSendBack;
  triage?: ApiTaskTriage;
  /** Machines have spent every attempt on it; no claim takes it again (GET task only) */
  attemptsExhausted?: boolean;
  /** Absent when the task has neither a pull request nor a finished run (GET task only) */
  proof?: ApiTaskProof;
  /** Set while the task is archived: hidden from every list until someone restores it */
  archivedAt?: string | null;
  archivedBy?: ApiUserSummary | string | null;
  generatedBy?: GeneratedBy;
}

export interface ApiBoardRelation {
  type: ApiTaskRelation["type"];
  task: { _id: string } | null;
}

export type ApiBoardLinkedPR = Omit<
  ApiLinkedPR,
  "_id" | "updatedAt" | "headSha" | "ciUrl" | "ciReadAt" | "baseBranch" | "draft" | "headRepository" | "headBranch"
> & {
  /** Whether CI was read, not when: the time would make every read a changed list */
  ciRead?: boolean;
};

export type WaitingReason = "question" | "plan" | "verdict" | "handover" | "blocked" | "escalated";

/** What a task waits for a person for. Worked out when the board is read, never stored */
export interface ApiWaitingFor {
  reason: WaitingReason;
  /** When the question was asked or the refused change offered, else when the task entered its column; absent when that is not known */
  since?: string;
}

/** One task that waits for the reader, from `GET /api/tasks/review` */
export interface ApiReviewRow {
  _id: string;
  /** The key of `boards` in the same answer */
  project: string;
  taskNumber: number;
  title: string;
  status: string;
  waitsFor: "review" | "question" | "verdict";
  /** Since when; absent when the history does not show it */
  since?: string;
  may: { edit: boolean; move: boolean; approve: boolean };
  /** On a review: what the board has read and is not closed */
  linkedPRs?: ApiLinkedPR[];
  approvals?: ApiPullRequestApproval[];
  /** A done column asks for an approval, so a merged pull request can be approved too: those of which one is enough */
  approvalAsked?: string[];
  /** With the few reports a row shows; the others are counted in `omitted` */
  proof?: Omit<ApiTaskProof, "lastRunWithoutPullRequest">;
  /** The task's page offers this reader to send the work back; what goes with it is read from the task */
  sendBack?: true;
  question?: ApiTaskQuestion;
}

export interface ApiReviewBoard {
  _id: string;
  name: string;
  key: string;
  columns: Omit<ApiProjectColumn, "_id">[];
}

export interface ApiReviewQueue {
  /** Oldest first */
  rows: ApiReviewRow[];
  /** How many newer ones were left out */
  omitted: number;
  boards: Record<string, ApiReviewBoard>;
}

/** What `GET /tasks?view=board` answers: a task without what no card, row or filter reads */
export interface ApiBoardTask
  extends Pick<
    ApiTask,
    | "_id"
    | "project"
    | "taskNumber"
    | "title"
    | "status"
    | "priority"
    | "category"
    | "assignee"
    | "createdBy"
    | "dueDate"
    | "parent"
    | "progress"
    | "sprint"
    | "customFieldValues"
    | "recurrence"
    | "order"
    | "execution"
    | "archivedAt"
    | "createdAt"
    | "updatedAt"
  > {
  checklist: Pick<ApiChecklistItem, "done">[];
  linkedPRs: ApiBoardLinkedPR[];
  blockedBy: { _id: string }[];
  relations: ApiBoardRelation[];
  hold?: ApiBoardHold;
  waitingFor?: ApiWaitingFor;
  /** When a task a person works on entered its active column; absent when the history does not show it */
  activeSince?: string;
  /** The server's clock when the list was read, put here by the page; absent from a server that does not tell it */
  asOf?: string;
  /** Derived in the browser from the other tasks on the board */
  relatedFrom?: ApiBoardRelation[];
}

// Only what a reader needs. lastError is deliberately absent — task-service writes it as "" and
// never anything else — and so is attempts, which is decremented on refund and therefore counts
// remaining budget, not the attempt number.
// Returned with a 409 when a status change would take a task off the worker running it, so the
// caller can name who holds it and offer to take it anyway
export interface RunConflict {
  workerId: string;
  workerName?: string;
  phase: string;
  phaseAt: string | null;
}

export interface ApiTaskExecution {
  workerId?: string;
  workerName?: string;
  phase?: string;
  phaseAt?: string | null;
  startedAt?: string | null;
  // the server's clock when this was serialised, so ages can be measured against it rather than
  // against the reader's, which may be minutes off in either direction
  asOf?: string;
  // Worked out by the server, in a board's list only, where phaseAt then comes with a quiet run alone
  quiet?: boolean;
  stopAskedAt?: string;
  // Only on the task's own page
  stop?: ApiRunStop;
}

/** What a machine is told about a run of its own that somebody stopped */
export interface WorkerRunStop {
  runId: string;
  projectId: string;
  taskId: string;
  by: string;
}

export interface ApiRunStop {
  askedBy?: string;
  allowed: boolean;
  unavailable?: string;
  machineSilent: boolean;
  // Past the two hours a run may hold a task, so asking ends it without waiting for the machine
  leaseOver: boolean;
}

export interface ApiReaction {
  emoji: string;
  user: ApiUser | string;
}

export interface ApiComment {
  _id: string;
  task: string;
  author: ApiUser | string;
  body: string;
  reactions: ApiReaction[];
  source: ShownActivitySource;
  sourceDetail?: string;
  editedSource?: ActivitySource;
  editedSourceDetail?: string;
  generatedBy?: GeneratedBy;
  createdAt: string;
  updatedAt: string;
}

// Sort options for board columns
export type SortField =
  | "manual"
  | "key"
  | "updatedAt"
  | "createdAt"
  | "dueDate"
  | "priority"
  | "category"
  | "title"
  | "status"
  | "assignee"
  | "sprint";
export type SortDir = "asc" | "desc";

/** A sort key is a built-in field or a project field's id (CP-212). The `string & {}`
 * keeps editor completion for the built-ins instead of collapsing to plain string. */
export type SortKey = SortField | (string & {});

export const SORT_OPTIONS: { value: SortField; label: string; defaultDir: SortDir }[] = [
  { value: "manual", label: "Manual Order", defaultDir: "asc" },
  { value: "key", label: "Key", defaultDir: "asc" },
  { value: "updatedAt", label: "Last Updated", defaultDir: "desc" },
  { value: "createdAt", label: "Created", defaultDir: "desc" },
  { value: "dueDate", label: "Due Date", defaultDir: "asc" },
  { value: "priority", label: "Priority", defaultDir: "asc" },
  { value: "category", label: "Category", defaultDir: "asc" },
  { value: "title", label: "Title", defaultDir: "asc" },
  { value: "status", label: "Status", defaultDir: "asc" },
  { value: "assignee", label: "Assignee", defaultDir: "asc" },
  { value: "sprint", label: "Sprint", defaultDir: "asc" },
];

// The board already groups by status and shows no assignee, sprint or component
// column, so those four read as nonsense in its dropdown. The list offers all.
export const BOARD_SORT_FIELDS: SortField[] = [
  "manual",
  "key",
  "updatedAt",
  "createdAt",
  "dueDate",
  "priority",
  "category",
  "title",
];

export const LIST_SORT_FIELDS: SortField[] = SORT_OPTIONS.map((o) => o.value);

export function defaultSortDir(field: SortKey): SortDir {
  return SORT_OPTIONS.find((o) => o.value === field)?.defaultDir ?? "asc";
}

export const ACTIVITY_SOURCES = ["web-ui", "pm-agent", "ai-triage", "worker", "mcp", "api", "import", "sync", "system"] as const;
export type ActivitySource = (typeof ACTIVITY_SOURCES)[number];
// What a row written before sources were recorded reads as (BP-824)
export type ShownActivitySource = ActivitySource | "legacy";

// Activity log
export type ActivityAction =
  | "created"
  | "updated"
  | "status_changed"
  | "comment_added"
  | "comment_edited"
  | "comment_deleted"
  // A sync gave this task a pull request, or took one away. The only two a machine writes, and
  // the only two whose `user` may be absent (BP-628).
  | "pr_linked"
  | "pr_unlinked"
  // A dependency between two tasks appeared or went away. `field` holds a LinkDirection rather
  // than the stored relation type, because one write lands on both ends and each end reads it
  // from its own side (BP-658).
  | "link_added"
  | "link_removed"
  // Taken off every list, and put back
  | "archived"
  | "unarchived"
  // The assignee consented to a hand-over somebody else made; `oldValue` is who made it (BP-420)
  | "handover_accepted"
  // An agent session and its hold (BP-1246); `oldValue` is the username of whoever held it before, when somebody did
  | HoldAction
  | RuleAction
  | "question_answered"
  | ApprovalAction
  | "stop_asked"
  | "plan_approved"
  | "plan_rejected"
  | "sent_back"
  // `field` holds the criterion's id, so an edit is folded per criterion rather than per list
  | CriterionAction;

export type HoldAction =
  | "hold_taken"
  // The session before it went quiet past the lease
  | "hold_taken_over"
  // The same connection, in a new session
  | "hold_resumed"
  | "hold_released"
  // Ended by a person in the app
  | "hold_taken_back";

// A done column's rules (BP-1253). `field` is the rules that were not met, `merged,ci`, and `newValue` says what was missing
export type RuleAction =
  // `oldValue` is the column the task was not let into
  | "rule_refused"
  // `oldValue` is the reason the person gave
  | "rule_overridden";

// A person's approval of a pull request (BP-1290). `oldValue` is the commit, `newValue` the pull request's address
export type ApprovalAction = "approval_given" | "approval_withdrawn";

export type CriterionAction =
  | "criterion_added"
  | "criterion_removed"
  | "criterion_edited"
  | "criterion_checked"
  | "criterion_unchecked";

/**
 * A relation as the task whose timeline you are reading experiences it. The stored types are
 * one-directional — `A.relations = [{ task: B, type: "parent_of" }]` is on A only — so B's own
 * row has to name the same fact from the other end.
 */
export type LinkDirection =
  | "blocked_by"
  | "blocks"
  | "relates"
  | "duplicates"
  | "duplicated_by"
  | "parent_of"
  | "child_of";

export interface IActivityLog {
  _id: Types.ObjectId;
  task: Types.ObjectId;
  project: Types.ObjectId;
  // Null for a row a scheduler tick wrote: there is no person to name, and naming one would be
  // the invention the auto-transition refuses to make.
  user: Types.ObjectId | IUser | null;
  action: ActivityAction;
  field: string;
  oldValue: string;
  newValue: string;
  customField?: boolean;
  fieldType?: string;
  source?: ActivitySource;
  sourceDetail?: string;
  generatedBy?: GeneratedBy;
  createdAt: Date;
}

// What History says for an agent that no longer exists, where a stored row names it only by id
export const DELETED_AGENT = "a deleted agent";

export interface ApiActivityLog {
  _id: string;
  task: string;
  user: { _id: string; username: string; fullName: string } | string | null;
  action: ActivityAction;
  field: string;
  oldValue: string;
  newValue: string;
  customField?: boolean;
  fieldType?: string;
  cleared?: boolean;
  source: ShownActivitySource;
  sourceDetail?: string;
  generatedBy?: GeneratedBy;
  createdAt: string;
}

// Project audit log
export const PROJECT_AUDIT_ACTIONS = [
  "settings_updated",
  "component_added",
  "component_removed",
  "label_added",
  "label_removed",
  "template_added",
  "template_removed",
  "template_updated",
  "member_added",
  "member_role_changed",
  "member_removed",
  "member_invited",
  "member_invitation_removed",
  "task_created",
  "task_deleted",
  "bulk_delete",
  "bulk_move",
  "worker_updated",
  "webhook_secret_revealed",
  "webhook_secret_rotated",
  "github_webhook_secret_created",
  "github_webhook_secret_replaced",
  "github_webhook_secret_removed",
  "project_exported",
  "tasks_imported",
  "project_imported",
  // A task refused by a column's rules before it existed, so it has no history to say it in
  "task_creation_refused",
  "board_rule_added",
  "board_rule_changed",
  "board_rule_removed",
] as const;

export type ProjectAuditAction = (typeof PROJECT_AUDIT_ACTIONS)[number];

// The kill switch first, because "who stopped this machine" is the question this log exists to
// answer. Separate verbs rather than one worker_updated with a detail column: an operator scanning
// the list should not have to read the next column to find out what happened.
//
// `worker_locked` and `worker_unlocked` went with the second kill switch they recorded (BP-693);
// a row still carrying either renders through the view's fallback, as a sentence without the verb.
export const INSTANCE_AUDIT_ACTIONS = [
  "worker_enabled",
  "worker_disabled",
  "worker_renamed",
  "worker_released",
  "worker_deleted",
  "worker_poll_interval_changed",
  "enrolment_token_minted",
  "enrolment_token_spent",
  "project_workers_enabled",
  "project_workers_disabled",
  "project_workers_locked",
  "project_workers_unlocked",
  "worker_command_sent",
  "user_password_reset",
  "user_email_changed",
  // Distinct from the admin action above, because the audit page has to name the right actor: an
  // account moving its own recovery address is the borrowed-session case, and a row reading
  // "changed by an admin" would send an investigator looking at the wrong person (BP-354)
  "user_email_changed_self",
  "user_password_reset_by_email",
  // A display name is not authority — it is never matched on, and the username it sits beside is.
  // It is what a comment is signed with, though, so this row is the only place the change is
  // recorded at all (BP-410)
  "user_full_name_changed_self",
  // The account's own life. A display name was already worth a row (above); being made an
  // administrator, and being deleted, are the two that decide what an account can do and whether
  // it exists — and neither was recorded anywhere at all.
  "user_created",
  "user_deleted",
  "user_role_changed",
  "invitation_sent",
  "invitation_resent",
  "invitation_link_issued",
  "invitation_revoked",
  "invitation_accepted",
  "identity_linked",
  "identity_unlinked",
  "user_email_confirmed",
  "user_signed_out_everywhere",
  "user_deactivated",
  "user_reactivated",
  // A refused change accepted, declined, or given up on. Audited at the instance rather than the
  // project, because what accepting spends is the machine owner's pinned GitHub identity and the
  // CI minutes of whatever repository the push lands in — neither of which belongs to the board.
  "worker_decision_accepted",
  "worker_decision_declined",
  "worker_decision_abandoned",
  "instance_settings_changed",
  "licence_stored",
  "organisation_exported",
  "organisation_renamed",
  "user_email_confirmed_self",
  "upload_deleted",
  "role_created",
  "role_updated",
  "role_deleted",
  "skill_created",
  "skill_updated",
  "skill_deleted",
  "gate_created",
  "gate_updated",
  "gate_deleted",
  "step_created",
  "step_updated",
  "step_deleted",
] as const;

export type InstanceAuditAction = (typeof INSTANCE_AUDIT_ACTIONS)[number];

export interface IInstanceAuditLog {
  _id: Types.ObjectId;
  // Absent when a machine did it: a worker spends its enrolment token with no session behind it
  user: Types.ObjectId | IUser | null;
  // The actor's username as it was at the time, for the same reason `target` is denormalised: the
  // reference above resolves to null once that account is deleted, which used to rewrite every row
  // they ever wrote as "system" — the word this log reserves for a machine
  actorUsername: string;
  action: InstanceAuditAction;
  target: string;
  detail: string;
  createdAt: Date;
}

export interface ApiInstanceAuditLog {
  _id: string;
  user: { _id: string; username: string; fullName: string } | null;
  // Optional because `/api/admin/audit` reads with `.lean()`, which applies no schema default: a
  // row written before this field existed comes back without the key at all
  actorUsername?: string;
  action: InstanceAuditAction;
  target: string;
  detail: string;
  createdAt: string;
}

export const SKILL_SOURCES = ["manual", "github"] as const;

export interface SkillSource {
  kind: (typeof SKILL_SOURCES)[number];
  /** Where it came from and the commit it was taken at; both empty for one written here */
  address: string;
  /** The branch or tag, and the folder: apart from the address, since a branch name may hold a slash */
  ref?: string;
  path?: string;
  commit: string;
}

export interface FoundSkill {
  /** The skill's folder in the repository, empty for its root */
  path: string;
  name: string;
  description: string;
  files: { path: string; bytes: number; sha: string; isScript: boolean }[];
  /** More than a skill may hold, so counted and not listed; `bytes` has them too */
  filesMore: number;
  bytes: number;
  leftOut: { path: string; reason: string }[];
  leftOutMore: number;
  /** Why it cannot be added as it is */
  problem: string | null;
}

export interface FoundSkills {
  /** Where in the repository was looked: its own address, the branch or tag, the folder and the commit */
  address: string;
  ref?: string;
  folder: string;
  commit: string;
  skills: FoundSkill[];
  library: { skills: number; bytes: number };
}

export interface SkillAddResult {
  path: string;
  added: boolean;
  error?: string;
}

/** What a check of an installed skill found: a commit with other text, a reason it was not checked, or neither */
export interface SkillCheck {
  skillId: string;
  /** The version it was checked at, so an answer about an older one is not shown for a newer one */
  revision: number;
  commit: string | null;
  problem: string | null;
  /** What the problem is: a failure, a newer version that breaks a rule, a skill that follows nothing, or one the hour's requests did not reach */
  reason: "failed" | "refused" | "fixed" | "waiting" | null;
}

export interface SkillText {
  name: string;
  description: string;
  files: { path: string; text: string }[];
}

/** A newer version of an installed skill, whole, beside nothing changed yet */
export interface SkillUpdate {
  revision: number;
  commit: string;
  files: { path: string; sha: string }[];
  before: SkillText;
  /** Absent when it cannot be taken, and `problem` says why */
  after: SkillText | null;
  problem: string | null;
  /** The files of its folder that are not kept, when they are others than at the stored version */
  leftOut: FoundSkill["leftOut"];
  leftOutMore: number;
  /** How many agents use the skill, and so get the new text with their next run */
  agents: number;
}

export interface ISkillVersion {
  name: string;
  description: string;
  files: { path: string; text: string }[];
  source: SkillSource;
  /** Goes up by one with every saved change */
  revision: number;
  editedBy: Types.ObjectId | null;
  editedAt: Date;
}

export interface ISkill extends ISkillVersion {
  _id: Types.ObjectId;
  previous: ISkillVersion | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * A skill as a claim hands it over (`agent.skills`), with its text as it is at that moment. Every
 * writing step of the run gets it; the worker's own rules stand above it, and the reviewer gets none.
 * The worker treats it as it does a skill of the repository: it writes the files as they are, none of them
 * executable, writes no header into `SKILL.md`, which comes without one, and tells the agent in the prompt the
 * name, the description and where the file is. So no tool's own skill loader reads any of it. The name is
 * lower-case letters, digits and hyphens, and the description one line with no hidden character.
 *
 * `agent.skillsLeftOut` names the chosen skills that are not among these because they break a rule made after
 * they were saved. The board puts them on the run's record by itself; the worker may say so in its log.
 *
 * Beside `agent`, a claim has `boardRules`: the board's own rules, each a sentence on one line, in the order
 * they were added and empty for none. They are text for the prompt and no file. Every writing step gets them
 * and so does the reviewer, below the worker's own rules; they are never read as part of the change under review.
 */
export interface ClaimedSkill extends SkillText {
  id: string;
  source: SkillSource;
  revision: number;
}

/** A skill of the library, or one from a folder of the repository the run worked in */
export const RUN_SKILL_SOURCES = [...SKILL_SOURCES, "repository"] as const;

/**
 * A skill a run was given, as the worker sends it with the run's record and as it is kept: without the
 * text, and true after the skill is changed or deleted. A claimed skill goes back with its own `name`,
 * `source` and `revision`; one from a repository has its address, folder and commit, and no revision.
 */
export interface RunSkill {
  name: string;
  source: Omit<SkillSource, "kind"> & { kind: (typeof RUN_SKILL_SOURCES)[number] };
  revision?: number;
}

export interface ApiSkillSummary {
  _id: string;
  name: string;
  description: string;
  source: SkillSource;
  revision: number;
  editedBy: { username: string; fullName: string } | null;
  editedAt: string;
  files: { path: string; bytes: number }[];
  bytes: number;
  /** Why no agent is given it: saved before a rule it breaks */
  unusable?: string;
}

export interface ApiSkill extends Omit<ApiSkillSummary, "files"> {
  files: { path: string; text: string; bytes: number }[];
  /** The version before this one, for an administrator, who may bring it back */
  previous?: SkillText | null;
}

export interface IProjectAuditLog {
  _id: Types.ObjectId;
  project: Types.ObjectId;
  user: Types.ObjectId | IUser;
  action: ProjectAuditAction;
  detail: string;
  lines?: string[];
  createdAt: Date;
}

export interface ApiProjectAuditLog {
  _id: string;
  project: string;
  user: { _id: string; username: string; fullName: string } | string;
  action: ProjectAuditAction;
  detail: string;
  lines?: string[];
  createdAt: string;
}

// In-app notification types
export type NotificationType =
  | "task_assigned"
  | "status_changed"
  | "comment_added"
  | "mentioned"
  | "task_created"
  | "task_linked"
  | "board_access"
  | "token_expiring"
  | "agent_asks";

// The order the settings grid renders them in. task_created is last because it is the only row
// that selects its recipients by the tick itself; board_access has exactly one, the person whose
// grant changed, and with token_expiring is one of the two rows that name no task.
export const NOTIFICATION_TYPES: NotificationType[] = [
  "task_assigned",
  "mentioned",
  "agent_asks",
  "status_changed",
  "comment_added",
  "task_linked",
  "board_access",
  "token_expiring",
  "task_created",
];

export const PERSONAL_CHAT_KINDS = ["slack", "discord"] as const;
export type PersonalChatKind = (typeof PERSONAL_CHAT_KINDS)[number];

/** One row of the grid: where a single event is allowed to go. */
export interface NotificationChannels {
  inApp: boolean;
  email: boolean;
  chat: boolean;
}

export type NotificationMatrix = Record<NotificationType, NotificationChannels>;

export interface ProjectNotificationOverride {
  project: Types.ObjectId;
  matrix: NotificationMatrix;
}

export interface UserNotificationPrefs {
  defaults?: NotificationMatrix;
  /** A row here IS the override switch for that project — there is no separate flag to disagree with. */
  projects: ProjectNotificationOverride[];
  chat: { kind: PersonalChatKind | ""; webhookUrl: string };
}

export interface INotification {
  _id: Types.ObjectId;
  recipient: Types.ObjectId;
  type: NotificationType;
  task?: Types.ObjectId | ITask;
  project: Types.ObjectId | IProject;
  actor?: Types.ObjectId | IUser;
  title: string;
  digestTitle?: string;
  body: string;
  read: boolean;
  /** Whether the bell shows this row. The document is stored either way, because the digest is
   *  assembled from these and hiding one must not empty tomorrow's mail. */
  inApp: boolean;
  /** Set only on hidden rows, which nothing can mark read — it is what expires them. */
  hiddenAt?: Date;
  createdAt: Date;
}

export interface ApiNotification {
  _id: string;
  recipient: string;
  type: NotificationType;
  task?: { _id: string; taskNumber: number; title: string } | string | null;
  project: { _id: string; key: string; name: string } | string;
  actor?: { _id: string; username: string; fullName: string } | string;
  title: string;
  body: string;
  read: boolean;
  createdAt: string;
}

// Parsed markdown task for import
export interface ParsedTask {
  title: string;
  category: Category;
  priority?: Priority;
  status?: TaskStatus;
  assignee?: string;
  description?: string;
  acceptanceCriteria?: string;
}

// ---------------------------------------------------------------------------
// Agents: what a worker does between claiming a task and delivering it. Until
// BP-331 this was a hardcoded array in worker/src.

export const AGENT_BUCKETS = ["analysis", "implementation", "verification", "delivery"] as const;
export type AgentBucket = (typeof AGENT_BUCKETS)[number];

export const AGENT_SCOPES = ["global", "user", "project"] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];

export const BLOCK_KINDS = ["step", "gate"] as const;
export type BlockKind = (typeof BLOCK_KINDS)[number];

// What a step may touch. The worker owns these; the server names one and never composes a tool list.
export const STEP_CAPABILITIES = ["read-only", "edit", "plan"] as const;
export type { ProviderId };
export type StepCapability = (typeof STEP_CAPABILITIES)[number];

/**
 * One position in a sequence. A block says what it does; an entry says how it does it *here* —
 * which is why this is an object and not the key alone. Two Size gates with different limits, or a
 * step told something extra for this agent only, need somewhere to put it that is not the catalog.
 */
export interface CompositionEntry {
  key: string;
  /** Overrides the block's own parameters, for this position only. */
  params?: Record<string, string>;
}

export type AgentComposition = Record<AgentBucket, CompositionEntry[]>;

/** What a stored composition may look like: entries, or the bare keys written before entries. */
export type StoredComposition = Partial<Record<AgentBucket, (CompositionEntry | string)[]>>;

export interface IAgentBlock {
  _id: Types.ObjectId;
  key: string;
  kind: BlockKind;
  name: string;
  description: string;
  builtIn: boolean;
  /** gate only — the worker implementation this configures */
  gateKind: string;
  params: Record<string, string>;
  /** step only */
  prompt: string;
  capability: StepCapability;
  /** the coding CLI the step runs on */
  provider: ProviderId;
  model: string;
  fallbackModel: string;
  /** a worker action rather than a model call */
  deterministic: boolean;
  createdBy: Types.ObjectId | IUser | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface IAgent {
  _id: Types.ObjectId;
  name: string;
  description: string;
  scope: AgentScope;
  owner: Types.ObjectId | IUser | null;
  project: Types.ObjectId | IProject | null;
  composition: AgentComposition;
  /** Of the library. Absent on an agent nobody has chosen any for */
  skills?: Types.ObjectId[];
  /** Failed CI on a pull request it delivered goes back to it */
  followUp: boolean;
  builtIn: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ApiAgentBlock {
  _id: string;
  key: string;
  kind: BlockKind;
  name: string;
  description: string;
  builtIn: boolean;
  gateKind: string;
  params: Record<string, string>;
  prompt: string;
  capability: StepCapability;
  provider: ProviderId;
  model: string;
  fallbackModel: string;
  deterministic: boolean;
}

export type MachineState =
  | "none"
  | "disabled"
  | "stale"
  | "held"
  | "unbound"
  | "paused"
  | "stopped"
  | "failing"
  | "live";

export interface ApiHandoverReadiness {
  permissions: string[];
  repositoryUrl: string;
  workerEnabled: boolean;
  lockedByInstance: boolean;
  columns: { role: ColumnRole }[];
  /** The reader's own machines only, against this board's repository */
  machine: MachineState;
  /** Why the reader's machine cannot use its checkout of this board, when `machine` is "unbound" */
  bindingError: string;
  /** Who halted the reader's machine, when `machine` is "paused" or "stopped" */
  haltedBy: WorkerHaltSource | null;
  /** For a board that lists several repositories: those the reader's best machine has no checkout of, by name */
  machineMissing?: string[];
  /** For such a board: the reader's machine has every checkout but its worker cannot run several at once */
  machineNeedsUpdate?: boolean;
  /** The agents none of the reader's live machines can run, with the coding CLIs (`claude`, `codex`) they lack */
  agentsOutOfReach?: { agent: string; lacks: string[]; together?: true }[];
  /** The agents with a Plan step that no live machine of the reader's is offered, because its worker does not know the step */
  plansOutOfReach?: string[];
  /** When every live machine of the reader's refuses this board's build and test gates: the agents that have one, and why */
  gatesOutOfReach?: { agents: string[]; reason: string };
  /** The agents each live machine of the reader's refuses for a reason of its own: some lack a CLI, the others' checkouts refuse the gates */
  splitOutOfReach?: { agent: string; lacks: string[]; reason: string }[];
}

export type SetupGuideStepId =
  | "tasks" | "team" | "columns" | "fields" | "sprint"
  | "repository" | "channel" | "webhook" | "mcp"
  | "pm" | "aiKey"
  | "runs" | "machine" | "handover"
  | "sso" | "plan";

export type SetupGuideGroupId = "board" | "connections" | "ai" | "agents" | "organisation";

export interface ApiSetupGuideStep {
  id: SetupGuideStepId;
  group: SetupGuideGroupId;
  done: boolean;
  /** Only an instance admin can take this step: they locked agent runs off for the board */
  locked: boolean;
  /** The machine step: one is connected, but cannot do this board's work, and the agent setup screen says why */
  fallsShort?: true;
}

/** What GET /setup-guide answers: the guide for this reader on this board, or nothing to show */
export interface ApiSetupGuide {
  show: boolean;
  steps: ApiSetupGuideStep[];
}

/** One of the reader's own machines, as Settings → Machines lists it */
export interface ApiMyMachine {
  _id: string;
  name: string;
  host: string;
  version: string;
  lastSeenAt: string | null;
  state: ApiMachineCondition["state"];
  haltedBy: WorkerHaltSource | null;
  checkouts: number;
}

export type FleetState = "running" | "quiet" | "idle" | "paused" | "failing" | "offline" | "off";

/** A machine as the sidebar shows it; `task` names nothing when the reader cannot see its project */
export interface ApiFleetMachine {
  _id: string;
  name: string;
  state: FleetState;
  task?: { key: string; title: string; phase?: string; projectKey: string; taskNumber: number } | { hidden: true };
}

export interface ApiAgent {
  _id: string;
  name: string;
  description: string;
  scope: AgentScope;
  projectId: string | null;
  projectName: string | null;
  composition: AgentComposition;
  /** Ids of skills in the library */
  skills: string[];
  followUp: boolean;
  builtIn: boolean;
}

// A run that finished, kept after the task's own execution fields are cleared.
export const AGENT_RUN_OUTCOMES = [
  "delivered",
  "merged",
  "refused",
  "blocked",
  "failed",
  "requeued",
  "released",
  // The machine could not do the work — distinct from `released`, which is this account waiting
  // for a clock or an operator's stop. Not `faulted`: one syllable from `failed` is too close for
  // a value hand-written into queries, and nothing else maps onto it, so there is no second
  // concept for a second word to name (BP-609).
  "machineFault",
  // A person ended it from the task, so it says nothing about the work or the machine (BP-1278)
  "stopped",
  // Sent back to correct its pull request, the agent added nothing to it (BP-1269)
  "unchanged",
] as const;
export type AgentRunOutcome = (typeof AGENT_RUN_OUTCOMES)[number];

export const RUN_CHECK_RESULTS = ["passed", "refused"] as const;

export interface RunCheck {
  /** The gate's key, as in `refusedBy` */
  name: string;
  result: (typeof RUN_CHECK_RESULTS)[number];
}

export interface DeliveredPullRequest {
  url: string;
  commit: string;
  /**
   * What the run's gates said of `commit` and of no other. A gate that is not in the list has no result
   * for it, which is not a pass. Absent when nobody reported them. A gate that passed started on
   * the commit's files; what it changed while it ran, and files git ignores, are not checked.
   */
  checks?: RunCheck[];
}

/** The pull request a run was sent back to had been merged or closed before it began */
export interface PullRequestGone {
  url: string;
  state: "merged" | "closed";
}

/** What a run pushed to the task's branch without a pull request of its own. Never a delivery. */
export interface PushedCommit {
  commit: string;
  /** The repository's address, when the run was in several and the board knows the one it named */
  repository?: string;
  /** As in `DeliveredPullRequest` */
  checks?: RunCheck[];
}

/** What a run's coding steps were told around the task, beside its own text. */
export interface SentTaskContext {
  epic: boolean;
  links: number;
  fields: number;
  /** Something did not fit */
  cut: boolean;
  characters: number;
}

/** What one run record says of one pull request. Who sent it is stated, not vouched for: see `fromWorker`. */
export interface ApiCheckReport {
  /** The commit the checks judged; null when the record does not name one */
  commit: string | null;
  /**
   * Against the pull request's head: that commit, one reported after the board last saw the pull request
   * change, or an older one. `unknown` when one of the two commits is.
   */
  standing: "current" | "newer" | "outOfDate" | "unknown";
  /** Null when nobody reported them. A gate that is not in the list has no result, which is not a pass. */
  checks: RunCheck[] | null;
  /**
   * The run was refused, by nothing listed in `checks`: what refused it, or an empty string. It holds this commit
   * back whatever `checks` says, though what was refused can be a later commit the run did not push.
   */
  refusedBy?: string;
  /** False: posted with a person's credential and no machine behind it */
  fromWorker: boolean;
  /** Null when no machine sent it, or when that machine has been removed since */
  machine: string | null;
  owner: string | null;
  at: string;
}

/**
 * Why a pull request is not proven whatever CI says:
 * `checkRefused` a check refused the current commit; `runRefused` the run that reported it was refused; `newerCommit` a run reported a commit the
 * board has not seen; `laterRunRefused` a later run was refused and named no commit; `fork`,
 * `headRepositoryGone` its author may have changed the workflow that made it green; `nothingRan`,
 * `ciIncomplete` green without a pass; `passNotRecorded` green, stored before BP-1289; `tooManyRuns` not every record was read.
 */
export type ProofObjection =
  | "checkRefused"
  | "runRefused"
  | "newerCommit"
  | "laterRunRefused"
  | "fork"
  | "headRepositoryGone"
  | "nothingRan"
  | "ciIncomplete"
  | "passNotRecorded"
  | "tooManyRuns";

export interface ApiPullRequestProof {
  url: string;
  /** Null for a pull request a run reported and the board has not read yet */
  state: ApiLinkedPR["state"] | null;
  /** Its head as the board last read it: the commit that would be merged, or was */
  commit: string | null;
  /**
   * `proven` only when something in CI ran and passed on `commit`, and `against` is empty. A passing report
   * never proves anything, since whoever enrolled a machine can send one. Null once closed unmerged.
   */
  verdict: "proven" | "waiting" | "notProven" | null;
  against: ProofObjection[];
  baseBranch: string | null;
  /** `owner/name` the commit comes from; null when the board does not know it */
  headRepository: string | null;
  /** What CI said of `commit`. Null when the board has no way to read it. */
  ci: CiState | null;
  /** Where to open that result: the failed check's own page, else the pull request's checks. Null when there is none. */
  ciUrl: string | null;
  /** The check that failed, when CI failed and GitHub named it */
  failedCheck?: string;
  /** The required check that has not reported, when CI is waiting for one. There is nothing to open then. */
  waitingFor?: string;
  /** Those for `commit` first, a refusal before a pass, then the newest */
  reports: ApiCheckReport[];
  /** Reports left out of the list, when there are too many */
  omitted?: number;
  /** How many of those are refusals; absent when none is */
  omittedRefused?: number;
}

export interface ApiTaskProof {
  pullRequests: ApiPullRequestProof[];
  /** Pull requests only a run named, left out of the list when there are too many */
  omitted?: number;
  /** An agent has run on the task, so a pull request nobody reported on is worth saying */
  expectsReports: boolean;
  /** Since when GitHub refuses the board's token: what is known of an open pull request stopped there */
  githubRejectedAt?: string;
  /** The newest run, when it reported on none of the pull requests above: one that was refused, say */
  lastRunWithoutPullRequest:
    | (Pick<ApiAgentRun, "outcome" | "refusedBy" | "mergeRefused"> & Pick<ApiCheckReport, "fromWorker" | "machine" | "owner" | "at">)
    | null;
}

export interface IAgentRun {
  _id: Types.ObjectId;
  project: Types.ObjectId | IProject;
  task: Types.ObjectId | ITask;
  taskKey: string;
  worker: Types.ObjectId | null;
  runId?: string;
  agent: Types.ObjectId | IAgent | null;
  agentName: string;
  outcome: AgentRunOutcome;
  refusedBy: string;
  detail: string;
  startedAt: Date;
  /** The machine's clock, which may be wrong */
  finishedAt: Date;
  /** The same moment by this server's clock. Absent from an older worker and on a person's record. */
  endedAt?: Date;
  costUsd: number;
  /** Absent on a record from a worker that could not say; false when part of the cost is missing from `costUsd`. */
  costReported?: boolean;
  /** Absent from an older worker. The commit is the one the run pushed, and may be blank. */
  pullRequests?: DeliveredPullRequest[];
  /** Absent from an older worker, and when the worker could not tell whether its push landed. */
  pushedCommits?: PushedCommit[];
  /** The merge step is what failed, every pull request being open. Absent from an older worker. */
  stoppedAtMerge?: boolean;
  /** How often the run sent a change its own checks refused back to the agent. Absent from an older worker. */
  repairs?: number;
  /** What those calls said they cost. It is part of `costUsd`. */
  repairCostUsd?: number;
  /** Absent from an older worker or board, and from a run that never reached a coding step */
  taskContext?: SentTaskContext;
  /** How many pictures of the task its coding steps could open; absent for none */
  pictures?: number;
  /** What the run was given. Absent when the worker did not say */
  skills?: RunSkill[];
  skillsUnsupported?: Withheld["skillsUnsupported"];
  skillsLeftOut?: Withheld["skillsLeftOut"];
  rulesUnsupported?: Withheld["rulesUnsupported"];
  rulesLeftOut?: Withheld["rulesLeftOut"];
  pullRequestGone?: PullRequestGone;
  /** False on a machine's record of a task it was not given last; absent before this was kept. */
  held?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export const RUN_JOURNAL_KINDS = ["step", "check", "file", "command", "limit"] as const;
export const RUN_JOURNAL_STATES_OF = {
  step: ["started", "done", "failed", "stopped", "asked", "timed-out", "unfinished"],
  check: ["started", "passed", "failed", "stopped", "unfinished"],
  file: ["read", "written"],
} as const;
export const RUN_JOURNAL_STATES = [...new Set(Object.values(RUN_JOURNAL_STATES_OF).flat())];
export type RunJournalState = (typeof RUN_JOURNAL_STATES)[number];

/** One thing a run did. Its words are the board's own, but for a path inside the repository and a program's name. */
export interface RunJournalEntry {
  seq: number;
  at: Date;
  kind: (typeof RUN_JOURNAL_KINDS)[number];
  state?: RunJournalState;
  /** A step's, a check's or a program's. */
  name?: string;
  repair?: boolean;
  path?: string;
  /** A file in none of the run's repositories, which is all that is said of it. */
  outside?: boolean;
  /** Where the project has several. */
  repository?: string;
}

export interface IRunJournal {
  _id: Types.ObjectId;
  project: Types.ObjectId;
  task: Types.ObjectId;
  worker: Types.ObjectId;
  runId: string;
  startedAt: Date;
  first: number;
  last: number;
  entries: RunJournalEntry[];
}

export type ApiRunJournalEntry = Omit<RunJournalEntry, "at"> & { at: string };

export interface ApiRunJournal {
  /** Null when no run holds the task. */
  runningSince: string | null;
  /** Which run the entries are of: the one under way, or the last that left any. */
  startedAt: string | null;
  entries: ApiRunJournalEntry[];
}

export interface ApiAgentRun {
  _id: string;
  taskKey: string;
  agentName: string;
  outcome: AgentRunOutcome;
  refusedBy: string;
  /** Only for a reader who manages the board's workers: it can carry gate output */
  detail?: string;
  /** Recorded as failed, though it opened its pull request and stopped only at the merge */
  mergeRefused?: boolean;
  minutes: number;
  /**
   * Sent with an enrolled machine's credential, which the machine's owner could use too. When false, what
   * the record says of its checks is the word of whoever posted it.
   */
  fromWorker: boolean;
  /** Absent when the record does not say */
  pullRequests?: DeliveredPullRequest[];
  /** Absent when the record does not say */
  pushedCommits?: PushedCommit[];
  /** Null when the run named no price, which includes one that called no model */
  costUsd: number | null;
  /** False when the run cost more than `costUsd`, or may have */
  costComplete?: boolean;
  /** How often the run sent a change its own checks refused back to the agent. Absent when the record does not say */
  repairs?: number;
  /** The part of `costUsd` those repairs took, null when they named no price */
  repairCostUsd?: number | null;
  skills?: RunSkill[];
  skillsUnsupported?: boolean;
  skillsLeftOut?: string[];
  rulesUnsupported?: boolean;
  rulesLeftOut?: number;
  finishedAt: string;
}

/** A run read from the fleet console, where the project and the machine are not implied. */
export interface ApiFleetRun extends ApiAgentRun {
  projectKey: string;
  projectName: string;
  projectDeleted: boolean;
  workerName: string;
}

export interface ApiAgentSetup {
  /** When this screen started counting; a board created before it is not the agent's */
  since: string;
  variant: import("@/lib/agent-setup").SetupVariant;
  /** Whether the app still puts this screen in the person's way: false once a machine of theirs has finished a run */
  offered: boolean;
  /** The prompt leaves the install and the enrolment out: a machine of this person's is reporting */
  machineConnected: boolean;
  prompt: string;
  /** The board the checklist is reading, once there is one */
  projectId: string | null;
  projectKey: string | null;
  steps: import("@/lib/agent-setup").SetupStep[];
  /** What Run hands over once there is a board, its default agent and a first task */
  run: {
    projectId: string;
    projectKey: string;
    taskId: string;
    taskNumber: number;
    agentId: string;
    /** The board's first approved column, or null when it has none */
    status: string | null;
  } | null;
  /** The first task still waits, and Run is kept away because neither it nor the board names an agent */
  needsAgent: { taskNumber: number; maySetDefault: boolean } | null;
}
