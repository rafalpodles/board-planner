import { approvalOf, isCurrent, pullRequestKey, type GivenApproval } from "@/lib/approval";
import { RULE_PATHS, rulesOf, type RuleBoard, type RuledTask } from "@/lib/column-rules";
import type { ScopedDb } from "@/lib/db-scope";
import type { RepositoryFields } from "@/lib/repository";
import type { ApiPullRequestApproval, ILinkedPR, IPullRequestApproval, IUser } from "@/types";

type Links = readonly Pick<ILinkedPR, "url" | "headSha" | "baseBranch">[];
export type ReadApproval = GivenApproval & Pick<IPullRequestApproval, "_id" | "user">;

/** By address, and by commit for one given before its repository was renamed */
export const aboutAny = (projectId: string | { $in: string[] }, links: Links) => ({
  project: projectId,
  $or: [
    { pullRequest: { $in: links.map(({ url }) => pullRequestKey(url)) } },
    { commit: { $in: links.flatMap(({ headSha }) => (headSha ? [headSha] : [])) } },
  ],
});

/** What people approved of these pull requests, read only when one of the board's columns asks for an approval */
export async function approvalsFor(db: ScopedDb, projectId: string, board: RuleBoard | null | undefined, links: Links): Promise<ReadApproval[]> {
  if (links.length === 0 || !(board?.columnRules ?? []).some(({ rule }) => rule === "approved")) return [];
  return db.PullRequestApproval.find(aboutAny(projectId, links)).lean<ReadApproval[]>();
}

/** The task as the rules of a column judge it, with the approvals of its pull requests */
export async function withApprovals<T extends RuledTask>(db: ScopedDb, projectId: string, board: RuleBoard | null | undefined, column: string, task: T): Promise<T> {
  if (!rulesOf(board, column).some(({ rule }) => rule === "approved")) return task;
  return { ...task, approvals: await approvalsFor(db, projectId, board, (task.linkedPRs ?? []) as Links) };
}

const named = (user: unknown): ApiPullRequestApproval["by"] => {
  const person = user as Pick<IUser, "_id" | "username" | "fullName"> | null;
  return person?.username ? { _id: String(person._id), username: person.username, fullName: person.fullName } : null;
};

/** One at most for each pull request, out of date or not */
function approvalsFrom(board: RepositoryFields, links: Links, stored: readonly ReadApproval[]): ApiPullRequestApproval[] {
  return links.flatMap((link) => {
    const approval = approvalOf(board, link, stored);
    if (!approval) return [];
    return [{ url: link.url, commit: approval.commit, baseBranch: approval.baseBranch ?? null, outOfDate: !isCurrent(approval, link), by: named(approval.user), at: new Date(approval.approvedAt).toISOString() }];
  });
}

/** What a task says about the approvals of its pull requests */
export async function approvalsOn(db: ScopedDb, projectId: string, links: Links | null | undefined): Promise<ApiPullRequestApproval[]> {
  if (!links?.length) return [];
  const [board, stored] = await Promise.all([
    db.Project.findById(projectId, RULE_PATHS).lean<RuleBoard>(),
    db.PullRequestApproval.find(aboutAny(projectId, links)).populate("user", "username fullName").lean<ReadApproval[]>(),
  ]);
  return board ? approvalsFrom(board, links, stored) : [];
}

/** approvalsOn() for tasks of several boards, by task id. */
export async function approvalsAcrossBoards(
  db: ScopedDb,
  boards: ReadonlyMap<string, RepositoryFields>,
  tasks: { _id: unknown; project: unknown; linkedPRs?: Links | null }[]
): Promise<Map<string, ApiPullRequestApproval[]>> {
  const linked = tasks.filter(({ linkedPRs }) => linkedPRs?.length);
  if (linked.length === 0) return new Map();
  const projects = [...new Set(linked.map(({ project }) => String(project)))];
  const stored = await db.PullRequestApproval.find(aboutAny({ $in: projects }, linked.flatMap(({ linkedPRs }) => linkedPRs!)))
    .populate("user", "username fullName")
    .lean<(ReadApproval & { project: unknown })[]>();
  const onBoard = Map.groupBy(stored, ({ project }) => String(project));
  return new Map(
    linked.flatMap(({ _id, project, linkedPRs }) => {
      const board = boards.get(String(project));
      return board ? [[String(_id), approvalsFrom(board, linkedPRs!, onBoard.get(String(project)) ?? [])] as const] : [];
    })
  );
}
