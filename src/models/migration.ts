import mongoose, { Schema, Model } from "mongoose";

export const MIGRATION_PHASES = ["before", "after"] as const;
export type MigrationPhase = (typeof MIGRATION_PHASES)[number];

export const MIGRATION_STATES = ["running", "applied", "failed"] as const;
export type MigrationState = (typeof MIGRATION_STATES)[number];

export interface MigrationReport {
  organisations: number;
  counts: Record<string, number>;
}

export interface IMigration {
  _id: string;
  phase: MigrationPhase;
  state: MigrationState;
  build: string;
  runner: string;
  startedAt: Date;
  heartbeatAt: Date;
  finishedAt: Date | null;
  report: MigrationReport | null;
  error: string | null;
}

const migrationSchema = new Schema<IMigration>(
  {
    _id: { type: String },
    phase: { type: String, enum: MIGRATION_PHASES, required: true },
    state: { type: String, enum: MIGRATION_STATES, required: true },
    build: { type: String, required: true },
    runner: { type: String, required: true },
    startedAt: { type: Date, required: true },
    heartbeatAt: { type: Date, required: true },
    finishedAt: { type: Date, default: null },
    report: { type: Schema.Types.Mixed, default: null },
    error: { type: String, default: null },
  },
  { versionKey: false }
);

export const Migration: Model<IMigration> =
  mongoose.models.Migration || mongoose.model<IMigration>("Migration", migrationSchema);
