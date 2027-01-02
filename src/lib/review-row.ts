import type { ApiCheckReport, ApiLinkedPR, ApiPullRequestApproval } from "@/types";

/** What a review can still be about: a closed pull request is nobody's to approve */
export const underReview = <L extends Pick<ApiLinkedPR, "state">>(links: readonly L[] | null | undefined): L[] =>
  (links ?? []).filter(({ state }) => state !== "closed");

type Links = readonly Pick<ApiLinkedPR, "url" | "state">[];

/** Every pull request of the task is approved as it stands now. A task with none is never done this way. */
export function isReviewed(links: Links | null | undefined, approvals: readonly ApiPullRequestApproval[] | undefined): boolean {
  const open = underReview(links);
  return open.length > 0 && open.every(({ url }) => approvals?.some((approval) => approval.url === url && !approval.outOfDate));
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
