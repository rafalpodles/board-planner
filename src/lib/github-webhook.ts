import crypto from "crypto";
import { Types } from "mongoose";
import type { ScopedDb } from "./db-scope";
import { decryptSecret } from "./encryption";
import { parseRemote } from "./repo-match";
import type { GithubDeliveryResult } from "@/types";

/** A check run's payload is tens of kilobytes and a pull request carries its whole description */
export const MAX_DELIVERY_BYTES = 1024 * 1024;

const SIGNATURE = /^sha256=([0-9a-f]{64})$/i;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_REPOSITORY_LENGTH = 300;
const MAX_NUMBERS = 10;

const PULL_REQUEST_ACTIONS = new Set([
  "opened",
  "edited",
  "closed",
  "reopened",
  "synchronize",
  "ready_for_review",
  "converted_to_draft",
]);

export const newWebhookSecret = (): string => crypto.randomBytes(32).toString("hex");

export function presentedSignature(request: Request): Buffer | null {
  const hex = SIGNATURE.exec(request.headers.get("x-hub-signature-256") ?? "")?.[1];
  return hex ? Buffer.from(hex, "hex") : null;
}

/**
 * The sealed secret the body was signed with, or null. An unknown project, one without a secret and a
 * wrong signature all do the same work and give the same answer.
 */
export async function secretThatSigned(
  db: ScopedDb,
  projectId: string,
  signature: Buffer,
  body: Uint8Array
): Promise<string | null> {
  const project = /^[0-9a-f]{24}$/i.test(projectId)
    ? await db.Project.findById(new Types.ObjectId(projectId), "githubWebhook.secret").lean()
    : null;
  const sealed = project?.githubWebhook?.secret || null;
  const secret = (sealed && readable(db, projectId, sealed)) || null;
  const expected = crypto.createHmac("sha256", secret ?? crypto.randomBytes(32)).update(body).digest();
  const signed = crypto.timingSafeEqual(expected, signature);
  return secret && signed ? sealed : null;
}

function readable(db: ScopedDb, projectId: string, sealed: string): string | null {
  try {
    return decryptSecret(sealed, db.organisation);
  } catch {
    console.error(`The GitHub webhook secret of project ${projectId} could not be decrypted`);
    return null;
  }
}

/** GitHub sends JSON, or the same JSON in a form field when the webhook was left on its default content type. */
export function parseDelivery(body: Uint8Array, contentType: string | null): Record<string, unknown> | null {
  const text = new TextDecoder().decode(body);
  const json = contentType?.toLowerCase().includes("application/x-www-form-urlencoded")
    ? new URLSearchParams(text).get("payload")
    : text;
  try {
    return record(JSON.parse(json ?? ""));
  } catch {
    return null;
  }
}

export type DeliverySubject = { repository: string; sha: string; pulls: number[]; mentioned: number[] };

/** What to ask GitHub about. The delivery's own account of the pull request or of CI is not read: it can be replayed. */
export function readDelivery(event: string, payload: Record<string, unknown>): DeliverySubject | "ping" | "ignored_event" {
  if (event === "ping") return "ping";
  const repository = repositoryOf(payload);
  const about = subjectOf(event, payload);
  if (!repository || !about || !SHA.test(about.sha)) return "ignored_event";
  return { repository, ...about };
}

function subjectOf(event: string, payload: Record<string, unknown>): Omit<DeliverySubject, "repository"> | null {
  if (event === "pull_request") {
    if (!PULL_REQUEST_ACTIONS.has(String(payload.action))) return null;
    const pull = record(payload.pull_request);
    const pulls = numbersOf([pull]);
    return pulls.length === 1 ? { sha: text(record(pull?.head)?.sha), pulls, mentioned: [] } : null;
  }
  if (event === "check_run" || event === "check_suite") {
    const check = record(payload[event]);
    return { sha: text(check?.head_sha), pulls: [], mentioned: numbersOf(check?.pull_requests) };
  }
  if (event === "status") return { sha: text(payload.sha), pulls: [], mentioned: [] };
  return null;
}

function repositoryOf(payload: Record<string, unknown>): string | null {
  const url = text(record(payload.repository)?.html_url).replace(/\/+$/, "").toLowerCase();
  if (!url || url.length > MAX_REPOSITORY_LENGTH || !/^https?:\/\//.test(url)) return null;
  return /^[^/]+\/[^/]+$/.test(parseRemote(url).repo) ? url : null;
}

function numbersOf(pulls: unknown): number[] {
  if (!Array.isArray(pulls)) return [];
  const numbers = pulls.map((pull) => record(pull)?.number).filter((n): n is number => Number.isSafeInteger(n) && (n as number) > 0);
  return [...new Set(numbers)].slice(0, MAX_NUMBERS);
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** False when the secret that signed the delivery has been replaced or removed meanwhile. */
export async function recordDelivery(
  db: ScopedDb,
  projectId: string,
  sealed: string,
  delivery: { id: string; event: string; result: GithubDeliveryResult }
): Promise<boolean> {
  const { matchedCount } = await db.Project.updateOne(
    { _id: projectId, "githubWebhook.secret": sealed },
    { $set: { "githubWebhook.lastDelivery": { ...delivery, event: delivery.event.slice(0, 50), at: new Date(), detail: "" } } },
    { timestamps: false }
  );
  return matchedCount === 1;
}

/** Only onto the delivery it answers: a later one has a result of its own. */
export async function recordDeliveryResult(
  db: ScopedDb,
  projectId: Types.ObjectId,
  deliveryId: string,
  result: GithubDeliveryResult,
  detail = ""
): Promise<void> {
  await db.Project.updateOne(
    { _id: projectId, "githubWebhook.lastDelivery.id": deliveryId },
    { $set: { "githubWebhook.lastDelivery.result": result, "githubWebhook.lastDelivery.detail": detail.slice(0, 200) } },
    { timestamps: false }
  );
}
