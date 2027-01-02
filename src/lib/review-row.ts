import type { ApiLinkedPR, ApiPullRequestApproval } from "@/types";

type Links = readonly Pick<ApiLinkedPR, "url" | "state">[];

/** What a review can still be about: a closed pull request is nobody's to approve */
export const underReview = <L extends Pick<ApiLinkedPR, "state">>(links: readonly L[] | null | undefined): L[] =>
  (links ?? []).filter(({ state }) => state !== "closed");

/** Every pull request of the task is approved as it stands now. A task with none is never done this way. */
export function isReviewed(links: Links | null | undefined, approvals: readonly ApiPullRequestApproval[] | undefined): boolean {
  const open = underReview(links);
  return open.length > 0 && open.every(({ url }) => approvals?.some((approval) => approval.url === url && !approval.outOfDate));
}
