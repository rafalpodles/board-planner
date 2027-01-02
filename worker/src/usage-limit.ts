import type { GateResult } from "./types.js";

// GateResult has no third state, so a gate that could not reach a verdict at all because the
// CLI ran out of subscription is a release, not a rejection a human has to clear
export function hitUsageLimit(verdict: GateResult): boolean {
  return (
    /could not be completed/i.test(verdict.reason) &&
    /usage limit reached/i.test(verdict.reason)
  );
}
