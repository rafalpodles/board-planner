import { repositoryProvider, storedRepositories } from "@/lib/repository";

/** Corrections CI may start on one pull request before a person has to send the work back themselves */
export const MAX_ROUNDS = 2;

type Board = Parameters<typeof repositoryProvider>[0] & Parameters<typeof storedRepositories>[0];

/** Why failed CI is never sent back on this board, whatever its agents are set to. Empty where it is. */
export function whyNoFollowUp(board: Board, hasGithubToken: boolean): string {
  if (storedRepositories(board).length > 1) return "this board has several repositories";
  if (repositoryProvider(board) === "gitlab") return "it works on GitHub only";
  return hasGithubToken ? "" : "this board has no GitHub token";
}
