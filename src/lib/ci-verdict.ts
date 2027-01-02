import type { CiState } from "@/types";

export type CiVerdict =
  | "passed"
  | "failed"
  | "running"
  /** A required check has not reported */
  | "notReported"
  /** Every check was skipped or neutral */
  | "nothingRan"
  /** Nothing failed, but a check that counts was skipped or did not finish */
  | "incomplete"
  /** Green, stored before the board recorded whether anything passed (BP-1289) */
  | "passNotRecorded"
  | "unread"
  | "none";

export interface CiResult {
  ci?: CiState;
  ciLabel?: string | null;
  ciPassed?: boolean;
  ciNotReported?: boolean;
  ciDoubted?: boolean;
  ciReadAt?: Date | string | null;
  /** What a card has in place of `ciReadAt` */
  ciRead?: boolean;
}

/**
 * What CI says about a pull request: the one answer behind the badge, the proof line and the column rules.
 * A skipped required check lets GitHub merge, so it is no failure; only `passed` is a pass.
 * A result that a newer run may have replaced is not known, whatever it was.
 */
export function ciVerdict({ ci, ciLabel, ciPassed, ciNotReported, ciDoubted, ciReadAt, ciRead = !!ciReadAt }: CiResult): CiVerdict {
  if (ciDoubted) return "unread";
  switch (ci) {
    case "failure":
      return "failed";
    case "unknown":
      return "unread";
    case "running":
      return ciNotReported ? "notReported" : "running";
    case "success":
      if (ciNotReported) return "notReported";
      if (ciPassed) return "passed";
      if (!ciRead) return "passNotRecorded";
      return ciLabel ? "incomplete" : "nothingRan";
    default:
      return "none";
  }
}
