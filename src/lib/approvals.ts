import { approvalOf, isCurrent, pullRequestKey, type GivenApproval } from "@/lib/approval";
import { RULE_PATHS, rulesOf, type RuleBoard, type RuledTask } from "@/lib/column-rules";
import type { ScopedDb } from "@/lib/db-scope";
import type { ApiPullRequestApproval, ILinkedPR, IPullRequestApproval, IUser } from "@/types";

type Links = readonly Pick<ILinkedPR, "url" | "headSha" | "baseBranch">[];
export type ReadApproval = GivenApproval & Pick<IPullRequestApproval, "_id" | "user">;

/** By address, and by commit for one given before its repository was renamed */
export const aboutAny = (projectId: string, links: Links) => ({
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

/** What a task says about the approvals of its pull requests: one at most for each, out of date or not */
export async function approvalsOn(db: ScopedDb, projectId: string, links: Links | null | undefined): Promise<ApiPullRequestApproval[]> {
  if (!links?.length) return [];
  const [board, stored] = await Promise.all([
    db.Project.findById(projectId, RULE_PATHS).lean<RuleBoard>(),
    db.PullRequestApproval.find(aboutAny(projectId, links)).populate("user", "username fullName").lean<ReadApproval[]>(),
  ]);
  if (!board) return [];
  return links.flatMap((link) => {
    const approval = approvalOf(board, link, stored);
    if (!approval) return [];
    return [{ url: link.url, commit: approval.commit, baseBranch: approval.baseBranch ?? null, outOfDate: !isCurrent(approval, link), by: named(approval.user), at: new Date(approval.approvedAt).toISOString() }];
  });
}
