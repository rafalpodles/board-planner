import type { ClaimedTask } from "./types.js";

/** Whether the run is told remarks on delivered work, wherever it starts: they may hold words from outside the task. */
export function wasSentBack({ sentBack, lastQuestion, answeredBefore, goesOnFromSentBack }: Pick<ClaimedTask, "sentBack" | "lastQuestion" | "answeredBefore" | "goesOnFromSentBack">): boolean {
  return Boolean(goesOnFromSentBack) || sentBack !== null || [lastQuestion, ...answeredBefore].some((stop) => stop?.sentBack);
}
