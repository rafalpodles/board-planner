import { randomUUID } from "node:crypto";
import { Migration, type IMigration, type MigrationPhase, type MigrationReport } from "@/models/migration";
import pkg from "../../package.json";
import { resolveSha } from "./build-info";
import { connectDB } from "./db";
import { scoped, type ScopedDb } from "./db-scope";
import { servedOrganisations, type ServedOrganisation } from "./organisation-jobs";
import { inOrganisation } from "./organisation-log";

export interface DataMigration {
  id: string;
  phase: MigrationPhase;
  up(db: ScopedDb): Promise<Record<string, number>>;
}

export type MigrationOutcome =
  | { id: string; outcome: "applied"; report: MigrationReport }
  | { id: string; outcome: "already"; report: MigrationReport | null };

export class MigrationFailed extends Error {
  constructor(readonly migration: string, reason: string) {
    super(`Migration ${migration} failed: ${reason}`);
    this.name = "MigrationFailed";
  }
}

export const MIGRATION_LEASE_MS = 5 * 60_000;
const OLD_DEPLOY_DRAIN_MS = 60_000;
const LONGEST_TIMEOUT_MS = 2 ** 31 - 1;
const HEARTBEAT_MS = 30_000;
const POLL_MS = 2_000;
const ERROR_LENGTH = 500;
const DUPLICATE_KEY = 11000;

export interface RunOptions {
  migrations: DataMigration[];
  build: string;
  organisations: () => Promise<ServedOrganisation[]>;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  leaseMs: number;
  heartbeatMs: number;
  pollMs: number;
}

// A restart keeps Railway's deployment id, and a redeploy of the same commit gets a new one
export function currentBuild(env: Record<string, string | undefined> = process.env): string {
  const deployment = env.RAILWAY_DEPLOYMENT_ID?.trim();
  if (deployment) return deployment;
  const sha = resolveSha(env);
  return sha === "unknown" ? `v${pkg.version}` : sha;
}

export function afterMigrationsDelayMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.DATA_MIGRATIONS_AFTER_MS?.trim();
  if (!raw) return OLD_DEPLOY_DRAIN_MS;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= 0 && value <= LONGEST_TIMEOUT_MS) return value;
  console.warn(`DATA_MIGRATIONS_AFTER_MS=${raw} is not a whole number of milliseconds from 0 to ${LONGEST_TIMEOUT_MS}: using ${OLD_DEPLOY_DRAIN_MS}`);
  return OLD_DEPLOY_DRAIN_MS;
}

function defaults(migrations: DataMigration[]): RunOptions {
  return {
    migrations,
    build: currentBuild(),
    organisations: () => servedOrganisations({ includeSuspended: true }),
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    leaseMs: MIGRATION_LEASE_MS,
    heartbeatMs: HEARTBEAT_MS,
    pollMs: POLL_MS,
  };
}

export async function runMigrations(
  phase: MigrationPhase,
  migrations: DataMigration[],
  overrides: Partial<Omit<RunOptions, "migrations">> = {}
): Promise<MigrationOutcome[]> {
  const options = { ...defaults(migrations), ...overrides };
  await connectDB();
  const outcomes: MigrationOutcome[] = [];
  for (const migration of migrations.filter((m) => m.phase === phase)) {
    outcomes.push(await runOne(migration, options));
  }
  return outcomes;
}

async function runOne(migration: DataMigration, options: RunOptions): Promise<MigrationOutcome> {
  for (;;) {
    const row = await Migration.findById(migration.id).lean<IMigration>();
    if (row?.state === "applied") return { id: migration.id, outcome: "already", report: row.report };
    if (row?.state === "failed" && row.build === options.build) {
      throw new MigrationFailed(migration.id, `it failed in this deploy (${row.build}) with "${row.error}"; a new deploy runs it again`);
    }

    const runner = randomUUID();
    if (!row) {
      if (await claimNew(migration, runner, options)) return execute(migration, runner, options);
      continue;
    }

    const abandoned = row.state === "running" && options.now().getTime() - new Date(row.heartbeatAt).getTime() > options.leaseMs;
    if (row.state === "failed" || abandoned) {
      if (abandoned) console.warn(`Migration ${migration.id}: its runner stopped answering, taking it over`);
      if (await takeOver(row, migration, runner, options)) return execute(migration, runner, options);
      continue;
    }

    await options.sleep(options.pollMs);
  }
}

function claim(migration: DataMigration, runner: string, options: RunOptions) {
  const now = options.now();
  return {
    phase: migration.phase,
    state: "running" as const,
    build: options.build,
    runner,
    startedAt: now,
    heartbeatAt: now,
    finishedAt: null,
    report: null,
    error: null,
  };
}

async function claimNew(migration: DataMigration, runner: string, options: RunOptions): Promise<boolean> {
  try {
    await Migration.create({ _id: migration.id, ...claim(migration, runner, options) });
    return true;
  } catch (err) {
    if ((err as { code?: number }).code === DUPLICATE_KEY) return false;
    throw err;
  }
}

async function takeOver(row: IMigration, migration: DataMigration, runner: string, options: RunOptions): Promise<boolean> {
  const taken = await Migration.updateOne(
    { _id: migration.id, state: row.state, runner: row.runner, heartbeatAt: row.heartbeatAt },
    { $set: claim(migration, runner, options) }
  );
  return taken.modifiedCount === 1;
}

function describe(err: unknown): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return text.length > ERROR_LENGTH ? `${text.slice(0, ERROR_LENGTH)}…` : text;
}

async function execute(migration: DataMigration, runner: string, options: RunOptions): Promise<MigrationOutcome> {
  console.log(`Migration ${migration.id}: running (build ${options.build})`);
  const mine = { _id: migration.id, runner };
  const heartbeat = setInterval(() => {
    Migration.updateOne(mine, { $set: { heartbeatAt: options.now() } }).catch((err) =>
      console.error(`Migration ${migration.id}: heartbeat failed:`, err)
    );
  }, options.heartbeatMs);
  heartbeat.unref();

  try {
    const report: MigrationReport = { organisations: 0, counts: {} };
    for (const organisation of await options.organisations()) {
      const counts = await inOrganisation(organisation._id, async () => {
        const done = await migration.up(scoped(organisation._id));
        console.log(`Migration ${migration.id}: ${JSON.stringify(done)}`);
        return done;
      });
      report.organisations += 1;
      for (const [name, count] of Object.entries(counts)) report.counts[name] = (report.counts[name] ?? 0) + count;
    }
    const finished = await Migration.updateOne(mine, { $set: { state: "applied", finishedAt: options.now(), report } });
    if (finished.modifiedCount !== 1) {
      console.warn(`Migration ${migration.id}: finished after another instance took it over; both runs were idempotent`);
    }
    console.log(`Migration ${migration.id}: applied in ${report.organisations} organisation(s): ${JSON.stringify(report.counts)}`);
    return { id: migration.id, outcome: "applied", report };
  } catch (err) {
    const reason = describe(err);
    await Migration.updateOne(mine, { $set: { state: "failed", finishedAt: options.now(), error: reason } }).catch((writeErr) =>
      console.error(`Migration ${migration.id}: could not record the failure:`, writeErr)
    );
    throw new MigrationFailed(migration.id, reason);
  } finally {
    clearInterval(heartbeat);
  }
}

export async function describeMigrations(migrations: DataMigration[]): Promise<string> {
  await connectDB();
  const rows = await Migration.find({}).lean<IMigration[]>();
  const byId = new Map(rows.map((row) => [row._id, row]));
  const entries = migrations.map((migration) => {
    const row = byId.get(migration.id);
    if (!row) return `${migration.id} pending`;
    if (row.state === "applied") {
      return `${migration.id} applied ${row.finishedAt?.toISOString().slice(0, 10)} in ${row.report?.organisations ?? 0} organisation(s) ${JSON.stringify(row.report?.counts ?? {})}`;
    }
    return `${migration.id} ${row.state} (build ${row.build})${row.error ? `: ${row.error}` : ""}`;
  });
  return `Migrations: ${entries.length ? entries.join("; ") : "none"}`;
}
