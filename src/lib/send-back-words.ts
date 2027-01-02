/** Of comments picked from the pull request. One over its limit is not cut: half of it can say the opposite. */
export const MAX_PICKED = 20;
export const MAX_PICKED_COMMENT_CHARS = 4_000;
export const MAX_PICKED_CHARS = 12_000;

export const COMMENTS_CHANGED = "Comments you picked have changed on GitHub.";
export const COMMENTS_UNREAD = {
  token: "GitHub refused the board's token.",
  access: "The board's token may not read comments.",
  limit: "GitHub's request limit is reached. Try again later.",
  answer: "GitHub did not answer. Try again.",
  size: "Too many comments to list.",
  often: "Comments were read too often. Try again in ten minutes.",
  none: "The board has no GitHub token to read comments with.",
} as const;
export type CommentsUnread = keyof typeof COMMENTS_UNREAD;

export const NO_PULL_REQUEST = "The task has no one open pull request that an agent could correct.";
export const ANOTHER_PULL_REQUEST = "The task's pull request is another one now. Read the task again.";
export const NO_AGENT_TO_CORRECT = "The task has no agent, so nothing would correct the pull request.";
export const RUN_UNDER_WAY = "A run has the task already.";
export const QUESTION_WAITS = "An agent waits for an answer on this task. Answer it instead.";
export const CHANGE_UNDER_WAY = "A change a person accepted waits for its machine to deliver it.";
export const NOTHING_DELIVERED_HERE = "Work is sent back from a review or blocked column.";
export const ARCHIVED = "The task is archived. Restore it to send its work back.";
export const wasSettled = (state: "merged" | "closed"): string => `The pull request was ${state}, so nothing can be added to it.`;
