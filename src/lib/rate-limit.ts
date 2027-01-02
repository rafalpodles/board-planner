import type { Types } from "mongoose";
/**
 * The throttle for the endpoints that verify a password.
 *
 * Two dimensions. The account key — caller identity plus username — is refused *before* the
 * credential is read, which is what bounds the work an attacker can make the server do. The source
 * key counts failures from one address across *all* usernames, so spraying one password at fifty
 * accounts is caught even though no account counter ever climbs.
 *
 * Where no client address is available the account key is shared by every caller, so filling it
 * denies the owner their own password — a refusal that can be aimed. BP-353 tried moving the check
 * after a failed verification and it cost more than it bought: ten times the guessing budget
 * against one account, a 429 that had already paid for its own bcrypt, and a login made observable
 * to anyone probing the shared counter. The bound stays in front; the denial has an exit instead,
 * `clearAccountAttempts`, which every password change calls.
 *
 * Three rules the obvious implementation gets wrong, all found in review:
 *
 * - A success clears only the account key, never the source. Clearing the source would let anyone
 *   holding one valid login reset the budget and guess forever, fifty tries per own login.
 * - With no client identity available the account key still applies, at a higher threshold. Skipping
 *   the check there leaves login entirely unthrottled, which is the shape the documented
 *   docker-compose deployment runs in.
 * - A password change must clear the account key from *every* address, not the caller's own: the
 *   caller who filled it is not the one changing the password.
 *
 * The counters live in Mongo. In a module-scope Map they were per-replica, they were wiped by every
 * deploy, and they grew by one entry for every key anybody asked about — and since the key contains
 * a caller-supplied username, an anonymous caller could grow them without bound (BP-318).
 */
import { throttleAddress } from "./client-ip";
import { connectDB } from "./db";
import { sha256 } from "./oauth";
import { RateLimit } from "@/models/rateLimit";

// Exported for the same reason the thresholds below are: a spec imports the real number rather
// than copying it, so the test cannot silently drift from the value it is pinning (BP-409).
export const MAX_ATTEMPTS = 10;
// A source key aggregates every account tried from one address, and addresses are shared — office
// NAT, mobile carrier. At the per-account threshold one colleague's ten typos would refuse the
// whole building, so the source dimension needs room for honest traffic before it bites.
// Two thresholds because two kinds of source identity. An IP is shared; an authenticated account
// is not, so it can be refused as tightly as the account dimension without hitting a bystander.
export const SHARED_SOURCE_ATTEMPTS = 50;
export const EXCLUSIVE_SOURCE_ATTEMPTS = MAX_ATTEMPTS;
// Without a client identity every caller shares the account key, so a refusal there can be aimed at
// somebody else. Bounding the work still matters more than the denial: the threshold is raised so
// aiming it costs five times what it did, it lapses with the window, and since BP-353 a password
// change clears it — so the person aimed at has a way out that does not involve waiting.
export const ANONYMOUS_ACCOUNT_ATTEMPTS = 50;
/**
 * The ceiling on failed credential checks from callers with no identity at all, across every
 * username. Without it the account dimension bounds guessing at *one* account and nothing bounds
 * the instance: a password sprayed at a thousand usernames is a thousand requests, each landing on
 * a bucket at count 1 — and since BP-318 made the miss path pay for bcrypt to close a timing
 * oracle, each of those is ~100 ms of main-thread work an anonymous caller can spend (BP-318
 * review).
 *
 * It is deliberately far above anything honest use produces, because it is reachable: an attacker
 * who spends it denies login to everyone for the rest of the window. That is a worse afternoon
 * than a locked account and a better one than unbounded guessing — and an attacker able to send
 * 500 requests could pin the CPU anyway.
 */
export const ANONYMOUS_GLOBAL_ATTEMPTS = 500;
export const ANONYMOUS_GLOBAL_KEY = "login:source:-";
const WINDOW_MS = 15 * 60 * 1000; // 15 minutes

/**
 * A window that has run out is not a counter — Mongo's TTL reaper runs on its own schedule (up to a
 * minute late), so every read filters on `resetAt` rather than trusting the document's existence.
 */
export async function isRateLimited(key: string, threshold = MAX_ATTEMPTS): Promise<boolean> {
  await connectDB();
  const entry = await RateLimit.findOne({ _id: key, resetAt: { $gt: new Date() } })
    .select("count")
    .lean();
  return (entry?.count ?? 0) >= threshold;
}

export async function countInLiveWindow(key: string): Promise<number> {
  return (await liveWindow(key))?.count ?? 0;
}

/** What a counter stands at and when it starts again, counting nothing */
export async function liveWindow(key: string): Promise<{ count: number; resetAt: Date } | null> {
  await connectDB();
  return RateLimit.findOne({ _id: key, resetAt: { $gt: new Date() } }).select("count resetAt").lean();
}

/**
 * One operation, because two are not enough.
 *
 * The obvious shape — try to `$inc` a live window, else upsert a fresh one — is a read-modify-write
 * whose second step has no `resetAt` guard, so every caller that missed the first step writes
 * `count: 1` over whatever landed in between. That is not a rare interleaving: `bcryptjs` chunks
 * its work through `setImmediate`, so concurrent `compare` calls finish in the same millisecond and
 * arrive here together. Measured on the pre-fix code, 1000 concurrent failed logins recorded a
 * count of **1** (BP-318 review).
 *
 * An update pipeline decides both fields from the stored document in a single atomic write. Mongo
 * 4.2+, and this project targets 4.4+. Note the explicit `$gt` on the date rather than anything
 * that leans on truthiness, and that a pipeline turns off Mongoose casting — every value here is
 * already a native Date or number.
 */
export async function recordFailedAttempt(key: string, windowMs = WINDOW_MS): Promise<void> {
  await connectDB();
  const now = new Date();
  const fresh = new Date(now.getTime() + windowMs);

  await RateLimit.updateOne(
    { _id: key },
    [
      {
        $set: {
          count: {
            $cond: [{ $gt: ["$resetAt", now] }, { $add: [{ $ifNull: ["$count", 0] }, 1] }, 1],
          },
          resetAt: { $cond: [{ $gt: ["$resetAt", now] }, "$resetAt", fresh] },
        },
      },
    ],
    // updatePipeline, because the update above is an aggregation pipeline and mongoose 9 refuses an
    // array without it. Without this every failed login threw, answered 500, and recorded nothing —
    // the counter BP-318 exists to keep. The in-memory model the unit tests use never runs this
    // call, so only a request against a real database shows it.
    { upsert: true, updatePipeline: true }
  );
}

/**
 * Counts one attempt and answers the count it made, in the same atomic write. A check followed by
 * a record is two round trips, and every request arriving between them passes the check — so a
 * budget that must hold under a burst compares this answer rather than asking first (BP-323).
 */
export async function countAttempt(key: string, windowMs = WINDOW_MS): Promise<number> {
  return (await countInWindow(key, windowMs)).count;
}

export async function countInWindow(key: string, windowMs = WINDOW_MS): Promise<{ count: number; resetAt: Date }> {
  await connectDB();
  try {
    return await incrementAttempt(key, windowMs);
  } catch (err) {
    // Two first attempts racing both try to insert the row; the loser finds it there on a retry
    if ((err as { code?: number }).code !== 11000) throw err;
    return incrementAttempt(key, windowMs);
  }
}

async function incrementAttempt(key: string, windowMs: number): Promise<{ count: number; resetAt: Date }> {
  const now = new Date();
  const fresh = new Date(now.getTime() + windowMs);

  const counted = await RateLimit.findOneAndUpdate(
    { _id: key },
    [
      {
        $set: {
          count: {
            $cond: [{ $gt: ["$resetAt", now] }, { $add: [{ $ifNull: ["$count", 0] }, 1] }, 1],
          },
          resetAt: { $cond: [{ $gt: ["$resetAt", now] }, "$resetAt", fresh] },
        },
      },
    ],
    // updatePipeline, because the update is an aggregation pipeline and mongoose 9 refuses an array
    // without it — which once made every failed login answer 500 and record nothing (BP-318)
    { upsert: true, updatePipeline: true, returnDocument: "after" }
  ).lean();
  const { count, resetAt } = (counted as { count?: number; resetAt?: Date } | null) ?? {};
  if (typeof count !== "number" || !(resetAt instanceof Date)) throw new Error(`rate limit row ${key} came back without a count`);
  return { count, resetAt };
}

export async function clearAttempts(key: string): Promise<void> {
  await connectDB();
  await RateLimit.deleteOne({ _id: key });
}

/**
 * Drops every counter. For tests: clearing individual keys means spelling out the key shape, which
 * silently stops matching the moment that shape changes and leaks a counter into an unrelated case.
 */
export async function resetRateLimits(): Promise<void> {
  await connectDB();
  await RateLimit.deleteMany({});
}

/**
 * Scoped so that fumbling your current password in the profile form cannot lock you out of logging
 * in — different doors, different counters.
 *
 * The username is hashed rather than interpolated, for two reasons found in review:
 *
 * - It has to be the *same* account the lookup will find. Mongoose applies `trim` and `lowercase`
 *   from the schema to query filters as well as to saved documents, so `" admin"` and `"admin"` are
 *   one account and used to be two buckets — an unbounded supply of fresh counters against a named
 *   user, reached through the one caller-chosen field the throttle still interpolated.
 * - It ends up as an `_id`, and nothing bounds the length of a posted username. A megabyte of it
 *   became a megabyte of index entry, which moved the unbounded growth from memory to disk rather
 *   than removing it.
 *
 * The digest comes before the address so that every counter for one account shares a prefix.
 * Clearing them all — which is what a password change has to do — is then an indexed range scan on
 * `_id` rather than a scan of the collection looking for a segment in the middle (BP-353).
 */
export function lockoutKey(organisation: Types.ObjectId, clientIp: string, username: string, scope = "login"): string {
  return `${accountPrefix(organisation, username, scope)}${throttleAddress(clientIp)}`;
}

/** Everything a given account's counters share, whichever address they were reached from. */
function accountPrefix(organisation: Types.ObjectId, username: string, scope: string): string {
  return `${scope}:${accountDigest(organisation, username)}:`;
}

/**
 * Forgets every failed attempt recorded against an account, from every address.
 *
 * A password change is the answer to being locked out, so it has to be able to lift the lockout —
 * otherwise somebody who was refused their old password is refused the new one too, for the rest of
 * the window, and the reset link they just spent looks broken (BP-347). The counter is keyed on
 * caller *and* account, and the caller who filled it is not the one changing the password, so there
 * is no single key to delete.
 *
 * Safe to hand a raw username: it is hashed into the prefix, never interpolated into the pattern.
 */
export async function clearAccountAttempts(organisation: Types.ObjectId, username: string, scope = "login"): Promise<void> {
  await connectDB();
  const prefix = accountPrefix(organisation, username, scope);
  // Derived from the prefix's own last character rather than hard-coding the one that follows ":".
  // Written as a literal, a separator later changed to anything ordering above it would make the
  // lower bound exceed the upper, and an empty range clears nothing — leaving everybody locked out,
  // silently. Bounding with a high sentinel character instead would depend on how the comparison
  // orders it, which differs between JavaScript and MongoDB.
  const last = prefix.codePointAt(prefix.length - 1)!;
  const afterPrefix = prefix.slice(0, -1) + String.fromCodePoint(last + 1);
  await RateLimit.deleteMany({ _id: { $gte: prefix, $lt: afterPrefix } });
}

/** Exactly what Mongoose will do to the filter before it looks the user up. */
export function normaliseUsername(username: string): string {
  return username.trim().toLowerCase();
}

function accountDigest(organisation: Types.ObjectId, username: string): string {
  return sha256(`${organisation.toHexString()}:${normaliseUsername(username)}`).slice(0, 32);
}

/**
 * The source dimension: one key per caller, regardless of which account it is guessing at. An IPv6
 * caller is one per /64 (`throttleAddress`).
 */
export function sourceKey(clientIp: string, scope = "login"): string {
  return `${scope}:source:${throttleAddress(clientIp)}`;
}

/** The target dimension: one key per account named, for a route with no caller to tell apart. */
export function targetKey(organisation: Types.ObjectId, identifier: string, scope: string): string {
  return `${scope}:target:${accountDigest(organisation, identifier)}`;
}

/**
 * The per-address budget of a route. True once the caller is past it.
 *
 * With no client address there is nobody to count, and one bucket for every caller would let a
 * single one of them refuse all the others. So by default nobody is counted and the route has to
 * be bounded by what it does (BP-840, BP-847, BP-1030) — fit only where the work is cheap and
 * leaves nothing behind. A route that sends mail to arbitrary people passes `sharedLimit`: callers
 * with no address then share one bucket of that size, because refusing some people beats an open
 * relay.
 */
export async function sourceRefused(
  clientIp: string | null,
  scope: string,
  limit: number,
  sharedLimit?: number
): Promise<boolean> {
  if (!clientIp && sharedLimit === undefined) return false;
  const key = sourceKey(clientIp ?? "-", scope);
  if (await isRateLimited(key, clientIp ? limit : sharedLimit!)) return true;
  await recordFailedAttempt(key);
  return false;
}

/**
 * `key` is the account dimension, `source` the caller. Both are refused *before* the credential is
 * read, which is what bounds the work an attacker can make the server do: since the miss path pays
 * for bcrypt to close a timing oracle, every admitted request is ~100 ms of CPU, and a counter
 * consulted afterwards bounds the status code rather than the work.
 *
 * The cost of that ordering is real and was measured (BP-353). Where no client address is available
 * the account key is shared by every caller, so filling it denies the owner their own correct
 * password: it is a refusal that can be aimed. Moving the check after a failed verification was
 * tried and was worse — it handed a single account ten times the guessing budget, and made the 429
 * a status that had already paid for its own hash.
 *
 * One thing that ordering does NOT fix, so nobody reads this and assumes it does: because a success
 * clears the account key and that key is shared, a caller who parks the counter one short of the
 * threshold can tell whether the owner has since signed in — 429 if not, 401 if so. Closing that
 * needs the key not to be shared, which means an address to put beside the username.
 *
 * So the bound stays in front, and the denial gets an exit instead: `clearAccountAttempts` lets a
 * password change lift the lockout. Somebody aimed at pays for it once and recovers deliberately,
 * rather than waiting out a window they cannot see.
 */
export async function withLockout<T>(
  key: string,
  verify: () => Promise<T | null>,
  source?: string,
  sourceThreshold: number = SHARED_SOURCE_ATTEMPTS
): Promise<{ lockedOut: boolean; result: T | null }> {
  const accountThreshold = source ? MAX_ATTEMPTS : ANONYMOUS_ACCOUNT_ATTEMPTS;
  // With no identity the source dimension would otherwise not exist at all, and it is the one that
  // catches spraying across accounts — on the deployment the README documents, that is the default.
  const effectiveSource = source ?? ANONYMOUS_GLOBAL_KEY;
  const effectiveSourceThreshold = source ? sourceThreshold : ANONYMOUS_GLOBAL_ATTEMPTS;

  if (await isRateLimited(key, accountThreshold)) return { lockedOut: true, result: null };
  if (await isRateLimited(effectiveSource, effectiveSourceThreshold)) {
    return { lockedOut: true, result: null };
  }

  const result = await verify();
  if (result) {
    // Only this account's counter. Clearing the source here would hand anyone with one valid
    // credential an unlimited guessing budget against every other account.
    //
    // Swallowed: this is a database write on the success path, and a counter that fails to clear is
    // harmless where a correct login turned into a 500 is not.
    await clearAttempts(key).catch(() => {});
    return { lockedOut: false, result };
  }

  await recordFailedAttempt(key);
  await recordFailedAttempt(effectiveSource);

  return { lockedOut: await isRateLimited(key, accountThreshold), result: null };
}
