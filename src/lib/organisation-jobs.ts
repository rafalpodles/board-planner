import type { Types } from "mongoose";
import { connectDB } from "./db";
import { DEFAULT_ORGANISATION_ID } from "./organisation-field";
import { scoped, type ScopedDb } from "./db-scope";
import { organisationDomain } from "./organisation-host";
import { Organisation } from "@/models/organisation";
import { inOrganisation } from "./organisation-log";

export type ServedOrganisation = { _id: Types.ObjectId; digestHour?: number; timezone?: string };

export async function servedOrganisations({ includeSuspended = false } = {}): Promise<ServedOrganisation[]> {
  await connectDB();
  const single = !organisationDomain();
  const live = includeSuspended ? { deletedAt: null, deletingAt: null } : { suspendedAt: null, deletedAt: null, deletingAt: null };
  const rows = await Organisation.find(single ? { _id: DEFAULT_ORGANISATION_ID } : live)
    .select("digestHour timezone")
    .lean<ServedOrganisation[]>();
  return single && rows.length === 0 ? [{ _id: DEFAULT_ORGANISATION_ID }] : rows;
}

// Asked again inside a long job's loop: a suspension or a delete must stop work that began before it
export async function stillServed(organisation: Types.ObjectId): Promise<boolean> {
  if (!organisationDomain()) return true;
  await connectDB();
  return (await Organisation.exists({ _id: organisation, suspendedAt: null, deletedAt: null, deletingAt: null })) !== null;
}

// Boot's repairs and seeding include a suspended organisation, which nothing would bring them to on resume
export async function forEachServedOrganisation(
  job: string,
  work: (db: ScopedDb, organisation: ServedOrganisation) => Promise<void>,
  { includeSuspended = false, atOnce = 1 }: { includeSuspended?: boolean; atOnce?: number } = {}
): Promise<void> {
  const waiting = await servedOrganisations({ includeSuspended });
  const serve = async (organisation: ServedOrganisation) => {
    try {
      if (!includeSuspended && !(await stillServed(organisation._id))) return;
      await inOrganisation(organisation._id, () => work(scoped(organisation._id), organisation));
    } catch (err) {
      console.error(`${job} failed for organisation ${organisation._id.toHexString()}:`, err);
    }
  };
  const takeTurns = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) await serve(next);
  };
  await Promise.all(Array.from({ length: atOnce }, takeTurns));
}

