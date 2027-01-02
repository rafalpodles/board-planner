import type { OutdatedWorkers } from "@/types";

/** One line for a board whose workers are told none of its rules yet, or "" */
export const rulesNotFollowed = (outdated: OutdatedWorkers) =>
  outdated && `${outdated === "all" ? "This board's workers" : "Some of this board's workers"} need a newer version to follow rules.`;
