import mongoose, { Schema, Model } from "mongoose";
import { withOrganisation } from "@/lib/organisation-field";
import { MAX_JOURNAL_PATH } from "@/lib/run-journal-shapes";
import { IRunJournal, RUN_JOURNAL_KINDS, RUN_JOURNAL_STATES, RunJournalEntry } from "@/types";

export const RUN_JOURNAL_KEPT_SECONDS = 30 * 24 * 60 * 60;

const entrySchema = new Schema<RunJournalEntry>(
  {
    seq: { type: Number, required: true },
    at: { type: Date, required: true },
    kind: { type: String, enum: RUN_JOURNAL_KINDS, required: true },
    state: { type: String, enum: RUN_JOURNAL_STATES },
    name: { type: String },
    repair: { type: Boolean },
    path: { type: String, maxlength: MAX_JOURNAL_PATH },
    outside: { type: Boolean },
    repository: { type: String },
  },
  { _id: false }
);

// One document per batch a worker sent: an append is an insert, and an export never holds a whole run
const runJournalSchema = new Schema<IRunJournal>({
  project: { type: Schema.Types.ObjectId, ref: "Project", required: true },
  task: { type: Schema.Types.ObjectId, ref: "Task", required: true },
  worker: { type: Schema.Types.ObjectId, ref: "Worker", required: true },
  runId: { type: String, required: true },
  startedAt: { type: Date, required: true },
  first: { type: Number, required: true },
  last: { type: Number, required: true },
  entries: { type: [entrySchema], required: true },
});

// Serves every read, a task's newest run and one run in order, and stores a batch sent twice once
runJournalSchema.index({ task: 1, startedAt: 1, first: 1 }, { unique: true });
runJournalSchema.index({ startedAt: 1 }, { expireAfterSeconds: RUN_JOURNAL_KEPT_SECONDS });

withOrganisation(runJournalSchema);

export const RunJournal: Model<IRunJournal> =
  mongoose.models.RunJournal || mongoose.model<IRunJournal>("RunJournal", runJournalSchema);
