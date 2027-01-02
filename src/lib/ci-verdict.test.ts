import { describe, expect, it } from "vitest";
import { ciVerdict } from "./ci-verdict";

const readAt = "2027-01-02T08:00:00.000Z";

describe("ciVerdict", () => {
  it.each([
    ["passed", { ci: "success", ciPassed: true, ciLabel: "e2e", ciReadAt: readAt }],
    ["passed", { ci: "success", ciPassed: true, ciLabel: null, ciReadAt: null }],
    ["failed", { ci: "failure", ciLabel: "e2e", ciReadAt: readAt }],
    ["running", { ci: "running", ciLabel: "e2e" }],
    ["notReported", { ci: "running", ciLabel: "gate", ciNotReported: true }],
    ["nothingRan", { ci: "success", ciPassed: false, ciLabel: null, ciReadAt: readAt }],
    ["incomplete", { ci: "success", ciPassed: false, ciLabel: "unit", ciReadAt: new Date(readAt) }],
    ["passNotRecorded", { ci: "success", ciPassed: false, ciLabel: null, ciReadAt: null }],
    ["passNotRecorded", { ci: "success", ciLabel: "e2e" }],
    ["unread", { ci: "unknown" }],
    ["none", { ci: "none" }],
    ["none", {}],
  ] as const)("says %s", (verdict, link) => {
    expect(ciVerdict(link)).toBe(verdict);
  });

  it.each(["success", "failure", "running"] as const)("knows nothing once a newer run may have replaced a %s", (ci) => {
    expect(ciVerdict({ ci, ciPassed: ci === "success", ciLabel: "e2e", ciReadAt: readAt, ciDoubted: true })).toBe("unread");
  });

  it("takes no mark of a pass over a failure or a check that has not reported", () => {
    expect(ciVerdict({ ci: "failure", ciPassed: true, ciNotReported: true })).toBe("failed");
    expect(ciVerdict({ ci: "success", ciPassed: true, ciNotReported: true })).toBe("notReported");
    expect(ciVerdict({ ci: "running", ciPassed: true, ciNotReported: true })).toBe("notReported");
  });
});
