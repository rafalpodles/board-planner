import { createHash } from "node:crypto";
import type { ScopedDb } from "@/lib/db-scope";
import { decryptSecret } from "@/lib/encryption";
import { askGraphql, GitHubAnswerTooLong, GitHubRateLimited, GitHubRefused } from "@/lib/github";
import { rendersBlank } from "@/lib/identifiers";
import { printableLine, printableText } from "@/lib/printable-text";
import { countInWindow } from "@/lib/rate-limit";
import { MAX_PICKED_COMMENT_CHARS, type CommentsUnread } from "@/lib/send-back-words";
import type { ApiPullRequestComment, ApiPullRequestComments, IProject } from "@/types";

const THREADS_READ = 50;
const REPLIES_READ = 20;
const COMMENTS_READ = 50;
/** Every comment on a line makes a review, nearly always one without words */
const REVIEWS_READ = 100;
const REVIEWS_SHOWN = 30;

const MAX_PLACE_CHARS = 300;
export const COMMENT_READS = 30;
const READ_WINDOW_MS = 10 * 60_000;

const QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(last: ${THREADS_READ}) {
        pageInfo { hasPreviousPage }
        nodes {
          isResolved isOutdated path line originalLine diffSide
          comments(first: ${REPLIES_READ}) {
            pageInfo { hasNextPage }
            nodes { id body createdAt url isMinimized state author { login __typename } }
          }
        }
      }
      reviews(last: ${REVIEWS_READ}) {
        pageInfo { hasPreviousPage }
        nodes { id body createdAt url isMinimized state author { login __typename } }
      }
      comments(last: ${COMMENTS_READ}) {
        pageInfo { hasPreviousPage }
        nodes { id body createdAt url isMinimized author { login __typename } }
      }
    }
  }
}`;

interface Written {
  id: string;
  body: string;
  createdAt: string;
  url?: string;
  isMinimized?: boolean;
  state?: string;
  author?: { login?: string; __typename?: string } | null;
}
interface Connection<T> {
  pageInfo?: { hasPreviousPage?: boolean; hasNextPage?: boolean };
  nodes?: (T | null)[] | null;
}
interface Thread {
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line?: number | null;
  originalLine?: number | null;
  diffSide?: string;
  comments?: Connection<Written> | null;
}
interface Answer {
  repository?: {
    pullRequest?: { reviewThreads?: Connection<Thread> | null; reviews?: Connection<Written> | null; comments?: Connection<Written> | null } | null;
  } | null;
}

type Read = ({ ok: true } & ApiPullRequestComments) | { ok: false; why: CommentsUnread };

const nodesOf = <T>(connection: Connection<T> | null | undefined): T[] => (connection?.nodes ?? []).filter((node): node is NonNullable<typeof node> => node != null);

// A review that was not sent yet is its writer's alone, and the token may be theirs
const isPublished = ({ state, isMinimized }: Written): boolean => state !== "PENDING" && !isMinimized;

function placeOf({ path, line, originalLine, diffSide }: Thread): string {
  const at = line ?? originalLine;
  const place = `${printableLine(path)}${at ? `:${at}` : ""}`.slice(-MAX_PLACE_CHARS);
  return diffSide === "LEFT" ? `${place} (before the change)` : place;
}

function toComment(written: Written, pullRequest: string, { place = "", resolved = false, outdated = false } = {}): ApiPullRequestComment | null {
  const whole = printableText(written.body ?? "");
  if (rendersBlank(whole)) return null;
  // A deleted account is "ghost" on GitHub's own pages too
  const author = printableLine(written.author?.login ?? "") || "ghost";
  const tooLong = whole.length > MAX_PICKED_COMMENT_CHARS;
  return {
    id: written.id,
    author,
    bot: written.author?.__typename === "Bot",
    place,
    resolved,
    outdated,
    text: tooLong ? printableText(whole.slice(0, MAX_PICKED_COMMENT_CHARS)) : whole,
    at: written.createdAt,
    url: written.url?.startsWith(`${pullRequest}#`) ? written.url : "",
    version: createHash("sha256").update(JSON.stringify([author, place, resolved, outdated, whole])).digest("hex"),
    tooLong,
  };
}

/** Newest conversation first, and each in the order it was written. */
function inConversations(answer: NonNullable<NonNullable<Answer["repository"]>["pullRequest"]>, pullRequest: string): ApiPullRequestComments {
  const known = (each: ApiPullRequestComment | null): each is ApiPullRequestComment => each !== null;
  const alone = (written: Written) => [toComment(written, pullRequest)].filter(known);
  const threads = nodesOf(answer.reviewThreads);
  const reviews = nodesOf(answer.reviews).filter(isPublished).map(alone).filter((found) => found.length > 0);
  const conversations = [
    ...threads.map((thread) =>
      nodesOf(thread.comments)
        .filter(isPublished)
        .map((written) => toComment(written, pullRequest, { place: placeOf(thread), resolved: thread.isResolved, outdated: thread.isOutdated }))
        .filter(known)
    ),
    ...reviews.slice(-REVIEWS_SHOWN),
    ...nodesOf(answer.comments).filter(isPublished).map(alone),
  ].filter((found) => found.length > 0);
  const kinds = [answer.reviewThreads, answer.reviews, answer.comments];
  const lastAt = (conversation: ApiPullRequestComment[]) => conversation[conversation.length - 1].at;
  return {
    comments: conversations.sort((a, b) => lastAt(b).localeCompare(lastAt(a))).flat(),
    incomplete:
      kinds.some((connection) => !connection || connection.pageInfo?.hasPreviousPage === true) ||
      threads.some(({ comments }) => comments?.pageInfo?.hasNextPage === true) ||
      reviews.length > REVIEWS_SHOWN,
    ...(kinds.some((connection) => !connection) ? { partial: true as const } : {}),
  };
}

const REFUSED = new Set(["FORBIDDEN", "NOT_FOUND", "INSUFFICIENT_SCOPES"]);

/** What is written on a pull request, asked of GitHub now. */
export async function readPullRequestComments(db: ScopedDb, project: Pick<IProject, "_id" | "githubToken">, pullRequest: string, asker: string): Promise<Read> {
  if (!project.githubToken) return { ok: false, why: "none" };
  const [, owner, name, number] = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(pullRequest) ?? [];
  if (!number) return { ok: false, why: "answer" };
  const { count } = await countInWindow(`pr-comments:${String(project._id)}:${asker}`, READ_WINDOW_MS);
  if (count > COMMENT_READS) return { ok: false, why: "often" };
  try {
    const token = decryptSecret(project.githubToken, db.organisation);
    const { data, errors } = await askGraphql<Answer>(QUERY, { owner, name, number: Number(number) }, token);
    const found = data?.repository?.pullRequest;
    if (found && (found.reviewThreads || found.reviews || found.comments)) {
      const read = inConversations(found, pullRequest);
      if (errors.length === 0) return { ok: true, ...read };
      if (read.comments.length > 0) return { ok: true, ...read, incomplete: true, partial: true };
    }
    return { ok: false, why: errors.length === 0 || errors.some((type) => REFUSED.has(type)) ? "access" : "answer" };
  } catch (error) {
    if (error instanceof GitHubRateLimited) return { ok: false, why: "limit" };
    if (error instanceof GitHubAnswerTooLong) return { ok: false, why: "size" };
    if (error instanceof GitHubRefused && error.status === 401) return { ok: false, why: "token" };
    if (error instanceof GitHubRefused && (error.status === 403 || error.status === 404)) return { ok: false, why: "access" };
    console.error(`Could not read the comments of ${pullRequest}`, error);
    return { ok: false, why: "answer" };
  }
}
