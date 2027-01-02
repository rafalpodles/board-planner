import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { NextResponse } from "next/server";
import { withoutHttpCredentials } from "@/lib/project-setup";
import { connectDB } from "@/lib/db";
import type { ScopedDb } from "@/lib/db-scope";
import { entitlementRefusal, withProjectPermission, withProjectAccessOrWorker } from "@/lib/middleware";
import { CONNECTOR_FIELDS, CONNECTOR_MAPS, CONNECTOR_SECRETS, CONNECTOR_STAMPS } from "@/ee/connectors";
import { connectorsUsedBy, forgetWhereItWas, settleConnectorUpdates, stampConnectorUpdates } from "@/ee/connectors/updates";
import { permissionsIn } from "@/lib/grants";
import { permissionForProjectField } from "@/lib/project-field-permissions";
import { parseProjectWorkerConfig } from "@/lib/project-worker-config";
import { isWorkerLockedByInstance, projectRunsWorkers, WORKERS_LOCKED_MESSAGE } from "@/lib/worker-gate";
import { machineRefusal } from "@/lib/machine-refusal";
import { PROJECT_POLICY_FIELDS_MOVED_TO_BLOCKS } from "@/lib/worker-policy";
import { logInstanceAudit } from "@/lib/instanceAudit";
import { refuseModel } from "@/lib/model-check";
import { InstanceAuditAction } from "@/types";
import { dropProjectReferences } from "@/lib/project-references";
import { logProjectAudit } from "@/lib/projectAudit";
import { describeSettingsChanges } from "@/lib/settings-audit";
import { projectWriteImages } from "@/lib/project-write-images";
import { HOST_BOUND_SECRETS, mapsInvalidatedByHostChange, tokensInvalidatedByHostChange } from "@/lib/host-bound-secrets";
import { encryptSecret, isEncryptionConfigured } from "@/lib/encryption";
import { isAllowedMcpServerUrl } from "@/lib/url-validation";
import { validatePmConfig, pmAvailability, mergeMcpServerTokens, sanitizeMcpServers } from "@/lib/pm/config";
import { sanitizeProjectSecrets } from "@/lib/project-secrets";
import { PROJECT_ICONS, TRIAGE_MODES, type IColumnRule, type IPmMcpServer } from "@/types";
import { DONE_WINDOW_DAYS, isDoneWindowDays } from "@/lib/done-window";
import {
  projectRepositories,
  planRepositories,
  describeRepositoryChanges,
  repositoryFingerprint,
  STORED_REPOSITORY_FINGERPRINT,
  type StoredRepository,
  MAX_REPOSITORY_URL_LENGTH,
} from "@/lib/repositories";
import { projectRepositoryUrl, repositoryProvider } from "@/lib/repository";
import { githubWebBase } from "@/lib/github-host";
import { releaseProjectUploads } from "@/lib/upload-cleanup";
import { DEFAULT_DEPLOYMENT_ENVIRONMENT } from "@/lib/github-deployments";
import { checkGithubToken, parseRepoString } from "@/lib/github";
import { checkGitlabToken, parseGitlabRepo } from "@/lib/gitlab";
import { freshConnection, hideConnectionIdentity } from "@/lib/repository-connection";
import { repositoriesOfProvider } from "@/lib/repo-match";
import type { RepositoryFields } from "@/lib/repository";
import { changedLine } from "@/lib/audit-readable";
import { describeRuleChanges, parseColumnRules, RULE_PATHS, sameRules, weakensRules } from "@/lib/column-rules";

const MAX_DEPLOYMENT_ENVIRONMENT = 255;

function repositoryIdentity(url: string): string {
  const bare = url.trim().replace(/\/+$/, "");
  const parsed = parseRepoString(bare);
  return parsed ? `${parsed.owner}/${parsed.repo}`.toLowerCase() : bare.toLowerCase();
}

export const GET = withProjectAccessOrWorker("project.read", async (_request, { params, user, db }) => {
  await connectDB();
  const { projectId } = await params;

  const project = await db.Project.findById(projectId)
    .populate("createdBy", "username fullName");

  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const obj: any = sanitizeProjectSecrets(project.toObject(), db.organisation);
  // One repository field, resolved here so no consumer has to know the legacy pair still exists
  obj.repositoryUrl = projectRepositoryUrl(obj);
  obj.repositories = projectRepositories(obj);
  obj.repositoryProvider = repositoryProvider(obj);
  obj.githubWebBase = githubWebBase();
  delete obj.githubRepo;
  delete obj.gitlabRepo;
  if (obj.pm) obj.pm.mcpServers = sanitizeMcpServers(obj.pm.mcpServers);
  const pmAccess = await pmAvailability(db);
  if (pmAccess) {
    obj.pmAvailable = pmAccess.available;
    obj.pmNeedsPlan = pmAccess.needsPlan;
    obj.pmKeyUnreadable = pmAccess.keyUnreadable;
    obj.pmLocked = pmAccess.locked;
  }
  obj.permissions = await permissionsIn(db, user, String(project._id));
  obj.canAdmin = obj.permissions.includes("project.settings");
  hideConnectionIdentity(obj);
  return NextResponse.json(obj);
}, { reach: "board" });

const PM_SAVED_FIELDS = [
  "enabled",
  "model",
  "contextNotes",
  "links",
] as const;

const PM_SAVED_AUTONOMY_FIELDS = [
  "dailyReview",
  "reviewHour",
  "reviewIntervalHours",
  "timezone",
  "handleNeedsHumanReview",
] as const;

const MCP_SERVERS_WRITE_ATTEMPTS = 3;

const RULES_CHANGED = "The column rules have changed meanwhile. Nothing was saved; reload and repeat the edit.";

// The MCP list is written only over the one its tokens were merged from: a refresh rotates them on its own
// The list mirrors repositoryUrl, which is described already; a connection is what a new token
// resets, and the token itself is the change the trail names
const UNAUDITED = new Set(["repositories", "columnRules", "githubConnection", "gitlabConnection", ...CONNECTOR_STAMPS.map(({ since }) => since)]);

const MOST_REPOSITORIES_CHECKED = 10;

function gitlabProjectsOf(project: RepositoryFields): string[] {
  const listed = repositoriesOfProvider(project, "gitlab");
  const urls = listed.length > 0 ? listed : repositoryProvider(project) === "gitlab" ? [projectRepositoryUrl(project)] : [];
  return urls
    .slice(0, MOST_REPOSITORIES_CHECKED)
    .map((url) => parseGitlabRepo(url))
    .filter((path): path is string => !!path);
}

function githubRepositoriesOf(project: RepositoryFields): { owner: string; repo: string }[] {
  const listed = repositoriesOfProvider(project, "github");
  const urls = listed.length > 0 ? listed : repositoryProvider(project) === "github" ? [projectRepositoryUrl(project)] : [];
  return urls
    .slice(0, MOST_REPOSITORIES_CHECKED)
    .map((url) => parseRepoString(url))
    .filter((parsed): parsed is { owner: string; repo: string } => parsed !== null);
}

async function writeProjectSettings(
  db: ScopedDb,
  projectId: string,
  updates: Record<string, unknown>,
  pmServers: { incoming: IPmMcpServer[]; stored: unknown } | null,
  // The list the new one was worked out from: the whole array is replaced, so a save that raced this
  // one would otherwise lose its entries without either of them knowing
  repositoriesBefore?: StoredRepository[],
  // The same, and for a machine also what "not weaker" was judged against
  rulesBefore?: IColumnRule[]
) {
  for (let attempt = 1; ; attempt++) {
    const conditions: unknown[] = [];
    if (pmServers) conditions.push({ $eq: [{ $ifNull: ["$pm.mcpServers", []] }, { $literal: pmServers.stored }] });
    if (repositoriesBefore) {
      conditions.push({ $eq: [STORED_REPOSITORY_FINGERPRINT, { $literal: repositoryFingerprint(repositoriesBefore) }] });
    }
    if (rulesBefore) conditions.push({ $eq: [{ $ifNull: ["$columnRules", []] }, { $literal: rulesBefore }] });
    const before = await db.Project.findOneAndUpdate(
      conditions.length > 0 ? { _id: projectId, $expr: conditions.length === 1 ? conditions[0] : { $and: conditions } } : { _id: projectId },
      updates,
      { returnDocument: "before" }
    ).lean();
    if (before) return { before };
    if (!pmServers && !repositoriesBefore && !rulesBefore) return { error: "Project not found", status: 404 as const };

    const fresh = await db.Project.findById(projectId).select("pm.mcpServers repositories columnRules").lean();
    if (!fresh) return { error: "Project not found", status: 404 as const };
    if (rulesBefore && JSON.stringify(fresh.columnRules ?? []) !== JSON.stringify(rulesBefore)) {
      return {
        error: RULES_CHANGED,
        status: 409 as const,
      };
    }
    if (repositoriesBefore) {
      const now = repositoryFingerprint(fresh.repositories ?? []);
      const was = repositoryFingerprint(repositoriesBefore);
      if (now.length !== was.length || now.some((entry, at) => entry !== was[at])) {
        return {
          error: "The repositories changed while this was saved. Nothing was saved; reload and save again.",
          status: 409 as const,
        };
      }
    }
    if (!pmServers) return { error: "Project not found", status: 404 as const };
    if (attempt === MCP_SERVERS_WRITE_ATTEMPTS) {
      return {
        error: "The PM agent's MCP connections kept changing while this was saved. Nothing was saved; save again.",
        status: 409 as const,
      };
    }
    pmServers.stored = fresh.pm?.mcpServers ?? [];
    const merged = mergeMcpServerTokens(pmServers.incoming, fresh.pm?.mcpServers, db.organisation);
    if (!merged.valid) return { error: merged.error, status: 400 as const };
    updates["pm.mcpServers"] = merged.value;
  }
}

export const PUT = withProjectPermission("project.read", async (request, { params, user, db }) => {
  await connectDB();
  const { projectId } = await params;
  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const body = read.value;

  const held = new Set(await permissionsIn(db, user, projectId));
  const named = Object.keys(body).filter((f) => body[f] !== undefined);
  const needed = named.length > 0 ? named.map(permissionForProjectField) : ["project.settings" as const];
  const missing = [...new Set(needed)].filter((p) => !held.has(p));
  if (missing.length > 0) {
    return NextResponse.json({ error: "Your role on this board does not let you change these settings", permissions: missing }, { status: 403 });
  }

  const allowed = ["name", "description", "icon", "estimateFieldId", "repositoryUrl", "githubToken", "deploymentEnvironment", "gitlabHost", "gitlabToken", ...CONNECTOR_FIELDS];
  const updates: Record<string, unknown> = {};
  for (const field of allowed) {
    if (body[field] !== undefined) {
      // null clears a field, the way "" does
      updates[field] = body[field] === null ? "" : body[field];
    }
  }
  for (const connector of connectorsUsedBy(updates)) {
    const refusal = await entitlementRefusal(db, connector.feature);
    if (refusal) return refusal;
  }
  if (body.triageMode !== undefined) {
    if (!(TRIAGE_MODES as readonly unknown[]).includes(body.triageMode)) {
      return NextResponse.json({ error: `triageMode must be one of ${TRIAGE_MODES.join(", ")}` }, { status: 400 });
    }
    if (body.triageMode !== "off") {
      const refusal = await entitlementRefusal(db, "ai.triage");
      if (refusal) return refusal;
    }
    updates.triageMode = body.triageMode;
  }
  if (body.key !== undefined) {
    return NextResponse.json(
      { error: "Project key cannot be changed" },
      { status: 403 }
    );
  }

  if (updates.icon !== undefined) {
    const icon = updates.icon;
    if (typeof icon !== "string" || (icon !== "" && !PROJECT_ICONS.includes(icon))) {
      return NextResponse.json(
        { error: "icon must be empty or one of the supported project icons" },
        { status: 400 }
      );
    }
  }

  if (updates.estimateFieldId !== undefined) {
    const id = updates.estimateFieldId;
    if (typeof id !== "string") {
      return NextResponse.json(
        { error: "estimateFieldId must be a string" },
        { status: 400 }
      );
    }
    if (id !== "") {
      const existing = await db.Project.findById(projectId).select("customFields");
      if (!existing) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
      const field = (existing.customFields || []).find((f) => f._id.toString() === id);
      if (!field || field.fieldType !== "number" || field.archived) {
        return NextResponse.json(
          { error: "estimateFieldId must name a numeric field that is not archived" },
          { status: 400 }
        );
      }
    }
  }

  // Mongoose would cast an object to the string it carries, and the token branch below encrypts only
  // what is already a string — so an object here was stored in the clear
  const notText = Object.keys(updates).find((field) => typeof updates[field] !== "string" && !CONNECTOR_MAPS.includes(field));
  if (notText) {
    return NextResponse.json({ error: `${notText} must be a string` }, { status: 400 });
  }
  if (updates.name !== undefined && !String(updates.name).trim()) {
    return NextResponse.json({ error: "A project needs a name" }, { status: 400 });
  }
  if (body.doneWindowDays !== undefined) {
    if (!isDoneWindowDays(body.doneWindowDays)) {
      return NextResponse.json(
        { error: `doneWindowDays must be one of ${DONE_WINDOW_DAYS.join(", ")} (0 shows every done task)` },
        { status: 400 }
      );
    }
    updates.doneWindowDays = body.doneWindowDays;
  }
  if (typeof updates.repositoryUrl === "string" && updates.repositoryUrl.trim().length > MAX_REPOSITORY_URL_LENGTH) {
    return NextResponse.json(
      { error: `repositoryUrl must be at most ${MAX_REPOSITORY_URL_LENGTH} characters` },
      { status: 400 }
    );
  }
  if (typeof updates.repositoryUrl === "string") updates.repositoryUrl = withoutHttpCredentials(updates.repositoryUrl.trim());
  // With workers on, a new repository sends agent-written code into another checkout its owner has (BP-1186)
  // And on a board with rules, a pull request merged in a repository of the machine's own would meet them (BP-1253)
  const repoints = updates.repositoryUrl !== undefined || body.additionalRepositories !== undefined;
  if (user.viaMachineCredential && (repoints || updates.gitlabHost !== undefined)) {
    const running = await db.Project.findById(projectId).select("worker columnRules");
    if ((running?.columnRules ?? []).length > 0) {
      return machineRefusal(user, "A token or connection may not change the repositories of a board whose done columns have rules")!;
    }
    if (repoints && projectRunsWorkers(running?.worker)) {
      return machineRefusal(user, "A token or connection may change the repositories only while workers are off for this board")!;
    }
  }

  if (body.worker !== undefined) {
    // withProjectPermission has already required the project-admin grant: the owner, or an instance
    // admin. A machine credential is refused because enabling commits somebody's machine to
    // running agent-written code, and an API token read off that machine must not decide it (BP-306).
    if (user.viaMachineCredential) {
      return NextResponse.json(
        { error: "Interactive session required to change worker settings" },
        { status: 403 }
      );
    }
    const existing = await db.Project.findById(projectId).select("worker key");
    if (!existing) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const parsed = parseProjectWorkerConfig(
      body.worker,
      existing.worker?.policyOverrides ?? []
    );
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const isInstanceAdmin = user.role === "admin";
    if ("worker.lockedByInstance" in parsed.update && !isInstanceAdmin) {
      return NextResponse.json(
        { error: "Only an admin can lock or unlock workers for a project" },
        { status: 403 }
      );
    }
    const blockFields = Object.keys(
      (body.worker as { policy?: Record<string, unknown> }).policy ?? {}
    ).filter((field) => PROJECT_POLICY_FIELDS_MOVED_TO_BLOCKS.has(field));
    if (blockFields.length > 0 && !isInstanceAdmin) {
      return NextResponse.json(
        {
          error: `Only an admin can set ${blockFields.join(", ")}; they belong to the agent's steps and gates now`,
        },
        { status: 403 }
      );
    }
    if (
      parsed.update["worker.enabled"] === true &&
      !isInstanceAdmin &&
      isWorkerLockedByInstance(existing.worker)
    ) {
      return NextResponse.json({ error: WORKERS_LOCKED_MESSAGE }, { status: 403 });
    }
    Object.assign(updates, parsed.update);
  }

  // A save writes the PM paths it sent and nothing else: the lock, the scheduler's slot and the
  // OAuth tokens are other writers', and copying them from a read put back whatever they had
  // written in between (BP-786)
  let pmServers: { incoming: IPmMcpServer[]; stored: unknown } | null = null;
  if (body.pm !== undefined) {
    if (typeof body.pm !== "object" || body.pm === null || Array.isArray(body.pm)) {
      return NextResponse.json({ error: "pm must be an object" }, { status: 400 });
    }
    const sent = new Set(Object.keys(body.pm));
    const existing = await db.Project.findById(projectId).select("pm").lean();
    if (!existing) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    if (user.role !== "admin") {
      const instanceFields = ["enabled", "model", "mcpServers"];
      const rejected = instanceFields.filter((f) => body.pm[f] !== undefined);
      if (rejected.length > 0) {
        return NextResponse.json(
          { error: `Only an admin can change PM ${rejected.join(", ")}` },
          { status: 403 }
        );
      }
    }
    // Only so validation passes: what was not sent is not written, so a save that leaves the
    // switch or part of the schedule out cannot put back a value somebody else changed meanwhile
    if (body.pm.enabled === undefined) body.pm.enabled = existing.pm?.enabled ?? false;
    const autonomySent = body.pm.autonomy;
    const sentAutonomy =
      typeof autonomySent === "object" && autonomySent !== null && !Array.isArray(autonomySent)
        ? new Set(Object.keys(autonomySent))
        : null;
    const pmResult = validatePmConfig(body.pm);
    if (!pmResult.valid) {
      return NextResponse.json({ error: pmResult.error }, { status: 400 });
    }
    const pm = pmResult.value;
    // Only a model that changes is judged: an unrelated save must not fail on one stored earlier
    if (sent.has("model") && typeof pm.model === "string" && pm.model.trim() !== (existing.pm?.model ?? "")) {
      const refused = await refuseModel(db, pm.model);
      if (refused) return NextResponse.json({ error: refused }, { status: 400 });
    }
    for (const key of PM_SAVED_FIELDS) {
      if (sent.has(key)) updates[`pm.${key}`] = pm[key];
    }
    if (sentAutonomy && pm.autonomy) {
      for (const key of PM_SAVED_AUTONOMY_FIELDS) {
        const stored = (existing.pm?.autonomy as Record<string, unknown> | undefined)?.[key];
        if (sentAutonomy.has(key) || stored === undefined) updates[`pm.autonomy.${key}`] = pm.autonomy[key];
      }
    }
    if (sent.has("mcpServers")) {
      const stored = existing.pm?.mcpServers ?? [];
      const merged = mergeMcpServerTokens(pm.mcpServers ?? [], stored, db.organisation);
      if (!merged.valid) {
        return NextResponse.json({ error: merged.error }, { status: 400 });
      }
      updates["pm.mcpServers"] = merged.value;
      pmServers = { incoming: pm.mcpServers ?? [], stored };
    }
  }

  if (updates.deploymentEnvironment !== undefined) {
    const environment = String(updates.deploymentEnvironment).trim();
    if (environment.length > MAX_DEPLOYMENT_ENVIRONMENT) {
      return NextResponse.json(
        { error: `deploymentEnvironment must be at most ${MAX_DEPLOYMENT_ENVIRONMENT} characters` },
        { status: 400 }
      );
    }
    updates.deploymentEnvironment = environment || DEFAULT_DEPLOYMENT_ENVIRONMENT;
  }

  if (updates.gitlabHost !== undefined) {
    const host = String(updates.gitlabHost).trim().replace(/\/+$/, "");
    // Same rules as MCP server URLs: public https, localhost allowed outside production
    if (host && !isAllowedMcpServerUrl(host)) {
      return NextResponse.json(
        { error: "gitlabHost must be a public https URL" },
        { status: 400 }
      );
    }
    updates.gitlabHost = host || "https://gitlab.com";
  }

  const connectorProblem = settleConnectorUpdates(updates);
  if (connectorProblem) return NextResponse.json({ error: connectorProblem }, { status: 400 });
  if (CONNECTOR_STAMPS.some(({ field }) => updates[field] !== undefined)) {
    const stamped = CONNECTOR_STAMPS.flatMap(({ field, since }) => [field, since]).join(" ");
    stampConnectorUpdates(updates, (await db.Project.findById(projectId, stamped).lean()) as never);
  }

  // A stored token is issued for one host. It is deliberately unreadable — sanitizeProjectSecrets
  // strips it from every response — but the host it is sent to was an ordinary editable field, so
  // repointing it and triggering a sync delivered the cleartext credential to an address of the
  // caller's choosing. The MCP OAuth branch in mergeMcpServerTokens already draws this line and
  // says why: the credential "was issued for a different resource" (BP-315).
  const clearedByHostChange: string[] = [];
  if (HOST_BOUND_SECRETS.some((pair) => updates[pair.host] !== undefined)) {
    const before = await db.Project.findById(
      projectId,
      HOST_BOUND_SECRETS.flatMap((pair) => [pair.host, pair.token]).join(" ")
    ).lean();

    for (const pair of tokensInvalidatedByHostChange(updates, before as never)) {
      updates[pair.token] = "";
      clearedByHostChange.push(pair.label);
    }
    for (const map of mapsInvalidatedByHostChange(updates, before as never)) updates[map] = {};
  }

  const incomingTokens = ["githubToken", "gitlabToken", ...CONNECTOR_SECRETS];
  for (const field of incomingTokens) {
    if (updates[field] !== undefined && typeof updates[field] !== "string") {
      return NextResponse.json({ error: `${field} must be a string` }, { status: 400 });
    }
  }
  const incomingGithubToken = typeof updates.githubToken === "string" ? updates.githubToken : undefined;
  const incomingGitlabToken = typeof updates.gitlabToken === "string" ? updates.gitlabToken : undefined;
  const storingAToken = incomingTokens.some(
    (field) => typeof updates[field] === "string" && updates[field]
  );
  if (storingAToken && !isEncryptionConfigured()) {
    return NextResponse.json(
      {
        error:
          "ENCRYPTION_KEY is not configured on this server, so integration tokens cannot be stored. Set it to 32 bytes of hex or base64 and try again.",
      },
      { status: 400 }
    );
  }
  for (const field of incomingTokens) {
    if (typeof updates[field] === "string" && updates[field]) {
      updates[field] = encryptSecret(updates[field] as string, db.organisation);
    }
  }

  let repositoriesBefore: StoredRepository[] | undefined;
  if (typeof updates.repositoryUrl === "string" || body.additionalRepositories !== undefined) {
    const found = await db.Project.findById(projectId).select("repositories repositoryUrl githubRepo gitlabRepo gitlabHost");
    if (!found) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    const current = (typeof found.toObject === "function" ? found.toObject() : found) as unknown as {
      repositories?: StoredRepository[];
    };
    repositoriesBefore = current.repositories ?? [];
    const plan = planRepositories({
      stored: repositoriesBefore,
      legacyPrimary: projectRepositoryUrl(current as never),
      primary: typeof updates.repositoryUrl === "string" ? updates.repositoryUrl : undefined,
      additional: Array.isArray(body.additionalRepositories)
        ? body.additionalRepositories.map((entry: unknown) =>
            entry && typeof entry === "object" && typeof (entry as { url?: unknown }).url === "string"
              ? { ...entry, url: withoutHttpCredentials((entry as { url: string }).url) }
              : entry
          )
        : body.additionalRepositories,
    });
    if ("error" in plan) return NextResponse.json({ error: plan.error }, { status: 400 });
    updates.repositories = plan.repositories;
  }

  if (incomingGithubToken) {
    const stored = await db.Project.findById(projectId, "repositoryUrl repositories githubRepo gitlabRepo gitlabHost").lean();
    if (!stored) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    const checked = await checkGithubToken(incomingGithubToken, githubRepositoriesOf({ ...stored, ...updates } as never));
    if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
    updates.githubConnection = freshConnection({
      login: checked.login,
      expiresAt: checked.expiresAt,
      missingAccess: checked.missingAccess,
    });
  } else if (incomingGithubToken === "") {
    updates.githubConnection = freshConnection();
  }
  if (incomingGitlabToken) {
    const stored = await db.Project.findById(projectId, "repositoryUrl repositories githubRepo gitlabRepo gitlabHost").lean();
    if (!stored) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    const after = { ...stored, ...updates } as never as RepositoryFields & { gitlabHost?: string };
    const checked = await checkGitlabToken(after.gitlabHost || "https://gitlab.com", incomingGitlabToken, gitlabProjectsOf(after));
    if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
    updates.gitlabConnection = freshConnection({ login: checked.login, expiresAt: checked.expiresAt });
  } else if (typeof updates.gitlabToken === "string") {
    updates.gitlabConnection = freshConnection();
  }

  let rulesBefore: IColumnRule[] | undefined;
  if (body.columnRules !== undefined) {
    const stored = await db.Project.findById(projectId, `${RULE_PATHS} categories githubToken gitlabToken`).lean();
    if (!stored) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    // The whole list is replaced, so an old page would otherwise take off a rule somebody added since
    if (body.columnRulesBefore !== undefined && !sameRules(body.columnRulesBefore, stored.columnRules)) {
      return NextResponse.json({ error: RULES_CHANGED }, { status: 409 });
    }
    // With the repository and the token this same save sets, since a board is often set up in one
    const parsed = parseColumnRules(body.columnRules, { ...stored, ...updates } as never);
    if ("error" in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 });
    rulesBefore = stored.columnRules ?? [];
    if (weakensRules(rulesBefore, parsed.rules)) {
      const refusal = machineRefusal(user, "A token or connection may add to a column's rules, never take one off or narrow it: a person does that in the app");
      if (refusal) return refusal;
    }
    updates.columnRules = parsed.rules;
  }

  const written = await writeProjectSettings(db, projectId, updates, pmServers, repositoriesBefore, rulesBefore);
  if ("error" in written) {
    return NextResponse.json({ error: written.error }, { status: written.status });
  }
  const beforeImage = written.before;
  await forgetWhereItWas(db, projectId, updates, beforeImage as never);
  const repositoryMoved =
    updates.repositoryUrl !== undefined &&
    repositoryIdentity(String(updates.repositoryUrl)) !== repositoryIdentity(projectRepositoryUrl(beforeImage as never));
  if (repositoryMoved) {
    await db.Deployment.deleteMany({ project: projectId });
  }
  if (
    repositoryMoved ||
    (updates.deploymentEnvironment !== undefined &&
      updates.deploymentEnvironment !== (beforeImage.deploymentEnvironment || DEFAULT_DEPLOYMENT_ENVIRONMENT))
  ) {
    await db.Project.updateOne(
      { _id: projectId },
      { $set: { "deploymentSync.syncedThrough": null, "deploymentSync.lastError": "", "deploymentSync.blockedUntil": null } }
    );
  }
  // Both trails before anything else can fail: the write has landed, and a retry would find
  // nothing left to record
  const workerAudit = pendingWorkerAudit(
    beforeImage as never,
    updates,
    String(beforeImage.key || projectId)
  );
  for (const entry of workerAudit) {
    void logInstanceAudit(db, { ...entry, user: String(user._id), actorUsername: user.username });
  }

  let images: ReturnType<typeof projectWriteImages> | null = null;
  let changes: string[];
  try {
    images = projectWriteImages(beforeImage, updates);
    // The list mirrors repositoryUrl here, which is described already
    changes = describeSettingsChanges(images.before, images.after.toObject(), Object.keys(updates).filter((k) => !UNAUDITED.has(k)));
  } catch {
    changes = [changedLine(Object.keys(updates).filter((k) => !UNAUDITED.has(k)))];
  }
  if (body.additionalRepositories !== undefined || typeof updates.repositoryUrl === "string") {
    changes.push(
      ...describeRepositoryChanges(
        (beforeImage as { repositories?: StoredRepository[] }).repositories,
        (updates.repositories as StoredRepository[] | undefined) ?? undefined
      )
    );
  }
  if (rulesBefore) changes.push(...describeRuleChanges(beforeImage, rulesBefore, updates.columnRules as IColumnRule[]));
  if (changes.length > 0) {
    logProjectAudit(db, projectId, user._id, "settings_updated", changes);
  }

  // Its own entry as well: somebody reading the trail after a suspected leak needs to see that a
  // credential's destination moved, and why the token went with it
  if (clearedByHostChange.length > 0) {
    logProjectAudit(
      db,
      projectId,
      user._id,
      "settings_updated",
      `Integration host changed: stored ${clearedByHostChange.join(" and ")} token cleared, must be re-entered`
    );
  }

  const project = images?.after ?? (await db.Project.findById(projectId));
  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }
  await project.populate({ path: "createdBy", select: "username fullName", match: { organisation: db.organisation } });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const obj: any = sanitizeProjectSecrets(project.toObject(), db.organisation);
  // One repository field, resolved here so no consumer has to know the legacy pair still exists
  obj.repositoryUrl = projectRepositoryUrl(obj);
  obj.repositories = projectRepositories(obj);
  obj.repositoryProvider = repositoryProvider(obj);
  obj.githubWebBase = githubWebBase();
  delete obj.githubRepo;
  delete obj.gitlabRepo;
  if (obj.pm) obj.pm.mcpServers = sanitizeMcpServers(obj.pm.mcpServers);
  const pmAccess = await pmAvailability(db);
  if (pmAccess) {
    obj.pmAvailable = pmAccess.available;
    obj.pmNeedsPlan = pmAccess.needsPlan;
    obj.pmKeyUnreadable = pmAccess.keyUnreadable;
    obj.pmLocked = pmAccess.locked;
  }
  obj.permissions = await permissionsIn(db, user, String(project._id));
  obj.canAdmin = obj.permissions.includes("project.settings");
  hideConnectionIdentity(obj);
  return NextResponse.json(obj);
});

export const DELETE = withProjectPermission("project.delete", async (_request, { params, db }) => {
  await connectDB();
  const { projectId } = await params;

  const project = await db.Project.findById(projectId);
  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  // Delete all comments and activity logs on tasks in this project
  const taskIds = await db.Task.find({ project: projectId }).distinct("_id");
  await Promise.all([
    db.Comment.deleteMany({ task: { $in: taskIds } }),
    db.ActivityLog.deleteMany({ task: { $in: taskIds } }),
  ]);

  // Delete all tasks, sprints, notifications in this project
  await db.Task.deleteMany({ project: projectId });
  // After the tasks, or a run still going could write another
  await db.RunJournal.deleteMany({ task: { $in: taskIds } });
  await db.Sprint.deleteMany({ project: projectId });
  await db.Notification.deleteMany({ project: projectId });
  await db.PmMessage.deleteMany({ project: projectId });
  await db.Deployment.deleteMany({ project: projectId });

  // Delete project audit logs and the project itself
  await db.ProjectAuditLog.deleteMany({ project: projectId });
  await db.Project.findByIdAndDelete(projectId);
  await db.Grant.deleteMany({ objectType: "project", object: projectId });
  await dropProjectReferences(db, project._id);
  await releaseProjectUploads(db, String(project._id));

  return NextResponse.json({ message: "Project deleted" });
});

type PendingWorkerAudit = { action: InstanceAuditAction; target: string; detail?: string };

// Decided from the values already stored, because the update is a dotted patch: a field the request
// never mentioned is not a change, and one carrying the value it already had is not either.
function pendingWorkerAudit(
  existing: { worker?: { enabled?: boolean; lockedByInstance?: boolean } },
  updates: Record<string, unknown>,
  target: string
): PendingWorkerAudit[] {
  const entries: PendingWorkerAudit[] = [];

  const nowEnabled = updates["worker.enabled"];
  if (typeof nowEnabled === "boolean" && nowEnabled !== !!existing.worker?.enabled) {
    // Instance-level as well as project-level: this commits somebody's machine to running
    // agent-written code, and the instance admin who can lock it off reads this log, not the board's.
    entries.push({
      action: nowEnabled ? "project_workers_enabled" : "project_workers_disabled",
      target,
    });
  }

  const nowLocked = updates["worker.lockedByInstance"];
  if (typeof nowLocked === "boolean" && nowLocked !== !!existing.worker?.lockedByInstance) {
    entries.push({
      action: nowLocked ? "project_workers_locked" : "project_workers_unlocked",
      target,
    });
  }

  // The autoMerge/reviewGate pair used to be audited here. Nothing can change them any more:
  // parseProjectWorkerConfig refuses any field outside PROJECT_POLICY_DEFAULTS, and neither is one,
  // so no request reaches a branch that watches them. Removed at BP-579, with the fields still
  // stored as data nothing reads.

  return entries;
}
