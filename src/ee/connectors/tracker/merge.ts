// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import type { FieldBaseline } from "@/models/trackerLink";

export interface FieldState {
  remote: string | null;
  local: string | null;
  /** The remote value as this board would hold it; undefined when the board cannot hold it */
  incoming: string | null | undefined;
  agree: boolean;
}

export type Verdict = "settled" | "take" | "keep";

/** Changed on both sides, so only the time of each change can settle it */
export function contested(baseline: FieldBaseline | undefined, state: FieldState): boolean {
  if (state.agree || state.incoming === undefined) return false;
  return !baseline || (baseline.remote !== state.remote && baseline.local !== state.local);
}

/**
 * `take` writes the other side's value here and `keep` leaves this board's to be sent. Without a
 * baseline the two have never agreed, so a difference counts as a change on both sides.
 */
export function judge(baseline: FieldBaseline | undefined, state: FieldState, remoteIsNewer: boolean): Verdict {
  if (state.agree) return "settled";
  if (!baseline) return state.incoming === undefined ? "settled" : remoteIsNewer ? "take" : "keep";
  const remoteChanged = baseline.remote !== state.remote;
  const localChanged = baseline.local !== state.local;
  if (remoteChanged && state.incoming !== undefined && (!localChanged || remoteIsNewer)) return "take";
  return localChanged ? "keep" : "settled";
}

/** What the two agreed on after the verdict; a kept value differs from it, which is how it is found and sent */
export function nextBaseline(baseline: FieldBaseline | undefined, state: FieldState, verdict: Exclude<Verdict, "take">): FieldBaseline {
  if (verdict === "settled") return { remote: state.remote, local: state.local };
  if (baseline && baseline.remote === state.remote) return baseline;
  return { remote: state.remote, local: state.incoming ?? baseline?.local ?? null };
}
