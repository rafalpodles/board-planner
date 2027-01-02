import type { ILinkedPR, IPullRequestApproval } from "@/types";
import { parseRemote, prUrlNamesProjectRepo, repositoryOfPullRequest } from "@/lib/repo-match";
import { escapeRegex } from "@/lib/escape-regex";
import type { RepositoryFields } from "@/lib/repository";

export type GivenApproval = Pick<IPullRequestApproval, "pullRequest" | "url" | "commit" | "baseBranch" | "approvedAt">;
type Ends = Partial<Pick<ILinkedPR, "headSha" | "baseBranch">>;
type Change = Pick<ILinkedPR, "url"> & Ends;

const numberIn = (url: string) => /\/(?:pull|merge_requests)\/(\d+)\/*$/.exec(url)?.[1] ?? "";

/** A pull request by its host, repository and number: `github.com/acme/app#12` */
export function pullRequestKey(url: string): string {
  const { host, repo } = parseRemote(repositoryOfPullRequest(url));
  return `${host}/${repo}#${numberIn(url)}`;
}

/** Keys of this number in any repository of the same host */
export function sameNumberKeys(url: string): RegExp {
  const { host } = parseRemote(repositoryOfPullRequest(url));
  return new RegExp(`^${escapeRegex(host)}/.*#${numberIn(url)}$`);
}

const atHead = (approval: Pick<GivenApproval, "commit">, link: Ends): boolean => !!link.headSha && approval.commit === link.headSha;

/**
 * A repository renamed since leaves the approval under the old address and the link under the new one.
 * Two repositories the board lists are two, whatever their pull requests share.
 */
function beforeRename(board: RepositoryFields, approval: GivenApproval, link: Change): boolean {
  return (
    atHead(approval, link) &&
    numberIn(approval.url) === numberIn(link.url) &&
    parseRemote(repositoryOfPullRequest(approval.url)).host === parseRemote(repositoryOfPullRequest(link.url)).host &&
    !(prUrlNamesProjectRepo(approval.url, board) && prUrlNamesProjectRepo(link.url, board))
  );
}

/** Moved onto another base it is another change, though its commit is the same. A base nobody had read is no proof of a move. */
const movedBase = (approval: Pick<GivenApproval, "baseBranch">, link: Ends): boolean =>
  !!approval.baseBranch && !!link.baseBranch && approval.baseBranch !== link.baseBranch;

/** What a history row keeps of an approval: a branch has no space in its name */
export const approvedAs = ({ commit, baseBranch }: Pick<GivenApproval, "commit" | "baseBranch">): string => (baseBranch ? `${commit} ${baseBranch}` : commit);
export function readApprovedAs(value: string): Pick<GivenApproval, "commit" | "baseBranch"> {
  const [commit, baseBranch = null] = value.split(" ");
  return { commit, baseBranch };
}

/** Whether it is about the pull request as it stands now. Never stored: a push makes it false, a push back makes it true. */
export const isCurrent = (approval: Pick<GivenApproval, "commit" | "baseBranch">, link: Ends): boolean => atHead(approval, link) && !movedBase(approval, link);

/** Under an address the board no longer lists: once this one is approved or withdrawn, a push back must not bring that one back */
export const isLeftBehind = (board: RepositoryFields, approval: Pick<GivenApproval, "pullRequest" | "url">, link: Change): boolean =>
  approval.pullRequest !== pullRequestKey(link.url) && !prUrlNamesProjectRepo(approval.url, board);

export function approvalsAbout<A extends GivenApproval>(board: RepositoryFields, link: Change, approvals: readonly A[]): A[] {
  const key = pullRequestKey(link.url);
  return approvals.filter((approval) => approval.pullRequest === key || beforeRename(board, approval, link));
}

export function approvalOf<A extends GivenApproval>(board: RepositoryFields, link: Change, approvals: readonly A[]): A | null {
  const about = approvalsAbout(board, link, approvals);
  return about.find((approval) => isCurrent(approval, link)) ?? about[0] ?? null;
}
