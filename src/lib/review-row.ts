import type { ApiCheckReport, ApiLinkedPR, ApiPullRequestApproval } from "@/types";

/** What a review can still be about: a closed pull request is nobody's to approve */
export const underReview = <L extends Pick<ApiLinkedPR, "state">>(links: readonly L[] | null | undefined): L[] =>
  (links ?? []).filter(({ state }) => state !== "closed");

/** Merged, it is past approving, unless its task still needs the approval to be done (`approvalNeeded`) */
export const mayBeApproved = ({ state }: Pick<ApiLinkedPR, "state">, needed: boolean): boolean =>
  state === "open" || (state === "merged" && needed);

/** As its own host writes it */
export const pullRequestNumber = ({ provider, number }: Pick<ApiLinkedPR, "provider" | "number">): string => `${provider === "gitlab" ? "!" : "#"}${number}`;

type Links = readonly Pick<ApiLinkedPR, "url" | "state">[];

type Approvals = readonly Pick<ApiPullRequestApproval, "url" | "outOfDate">[] | undefined;

const isApproved = (url: string, approvals: Approvals) => !!approvals?.some((approval) => approval.url === url && !approval.outOfDate);

/** A done column asks for an approval and none of those that would be enough is given; `asked` is `approvalAsked` of the task */
export const approvalNeeded = (asked: readonly string[] | undefined, approvals: Approvals): boolean =>
  !!asked && !asked.some((url) => isApproved(url, approvals));

/** No pull request of the task is left that somebody could approve. One with none at all still waits for a person to look. */
export function isReviewed(links: Links | null | undefined, approvals: Approvals, asked: readonly string[] | undefined): boolean {
  const needed = approvalNeeded(asked, approvals);
  return !!links?.length && !links.some((link) => mayBeApproved(link, needed) && !isApproved(link.url, approvals));
}

export const isRefusal = ({ checks, refusedBy }: Pick<ApiCheckReport, "checks" | "refusedBy">): boolean =>
  refusedBy !== undefined || (checks ?? []).some(({ result }) => result === "refused");

/** The first reports, and how many were left out, refusals said apart: one that is not listed must still be known of */
export function cutReports(reports: readonly ApiCheckReport[], listed: readonly ApiCheckReport[]) {
  const left = reports.filter((report) => !listed.includes(report));
  const refused = left.filter(isRefusal).length;
  return { reports: [...listed], ...(left.length > 0 ? { omitted: left.length } : {}), ...(refused > 0 ? { omittedRefused: refused } : {}) };
}

/** Of the reports on a pull request, those said at once: on its latest commit, else the newest there is */
export function reportsToShow(reports: readonly ApiCheckReport[]): ApiCheckReport[] {
  const comparable = reports.filter(({ standing }) => standing !== "outOfDate");
  return comparable.length > 0 ? comparable : reports.slice(0, 1);
}

/** Approvals learnt since the list was loaded, by `asItStands` */
export type KnownApprovals = ReadonlyMap<string, ApiPullRequestApproval[]>;

/** A pull request of a board at its commit and branch: two tasks that have it share its approval */
export const asItStands = (project: string, { url, headSha, baseBranch }: ApiLinkedPR) => [project, url, headSha, baseBranch].join(" ");

export const approvalsNow = (known: KnownApprovals, project: string, links: readonly ApiLinkedPR[], given: readonly ApiPullRequestApproval[] = []) =>
  links.flatMap((link) => known.get(asItStands(project, link)) ?? given.filter(({ url }) => url === link.url));
