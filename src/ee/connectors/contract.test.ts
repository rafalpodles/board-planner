import { describe, expect, it } from "vitest";
import { clearedSettings, externalKeyOf, isConfigured, missingSettings, usesConnector, type Connector } from "./contract";
import { settleConnectorUpdates } from "./updates";

const tracker = {
  id: "coda",
  feature: "integrations.jira",
  brand: "coda",
  name: "Tracker",
  shortName: "Tracker",
  blurb: "",
  upsell: "",
  fields: [
    { kind: "text", name: "trackerProject", label: "Project" },
    { kind: "host", name: "trackerHost", label: "Site", fallback: "https://new.example.com", formerFallback: "https://old.example.com" },
    { kind: "secret", name: "trackerToken", label: "Token", host: "trackerHost" },
    { kind: "map", name: "trackerStatuses", label: "Statuses", host: "trackerHost" },
  ],
  target: "trackerProject",
  required: ["trackerProject", "trackerToken"],
  match: { by: "external-ref", source: "tracker" },
} as const satisfies Connector;

describe("usesConnector", () => {
  it.each([
    ["nothing of its own", { name: "Board" }],
    ["what Disconnect sends", clearedSettings(tracker)],
    ["the former default host", { trackerHost: "https://old.example.com/" }],
    ["an empty map", { trackerStatuses: {} }],
  ])("is false for %s", (_label, updates) => {
    expect(usesConnector(tracker, updates)).toBe(false);
  });

  it.each([
    ["a text", { trackerProject: "ABC" }],
    ["a host of its own", { trackerHost: "https://elsewhere.example.com" }],
    ["a token beside cleared fields", { ...clearedSettings(tracker), trackerToken: "t" }],
    ["a map with an entry", { trackerStatuses: { "1": "todo" } }],
    ["a value of the wrong type", { trackerProject: { $gt: "" } }],
  ])("is true for %s", (_label, updates) => {
    expect(usesConnector(tracker, updates)).toBe(true);
  });
});

describe("settleConnectorUpdates", () => {
  const settle = (updates: Record<string, unknown>) => ({ problem: settleConnectorUpdates(updates, [tracker]), updates });

  it("trims a host and puts the default where it was emptied", () => {
    expect(settle({ trackerHost: " https://a.example.com/ " }).updates.trackerHost).toBe("https://a.example.com");
    expect(settle({ trackerHost: "" }).updates.trackerHost).toBe("https://new.example.com");
  });

  it.each(["http://a.example.com", "https://10.0.0.1", "https://localhost.internal"])("refuses the host %s", (trackerHost) => {
    expect(settle({ trackerHost }).problem).toBe("trackerHost must be a public https URL");
  });

  it.each([
    ["an object for a text", { trackerProject: { $gt: "" } }, "trackerProject must be a string"],
    ["a number for a token", { trackerToken: 7 }, "trackerToken must be a string"],
    ["a list for a map", { trackerStatuses: ["1"] }, "trackerStatuses must map one id to another"],
    ["an operator in a map", { trackerStatuses: { $set: "x" } }, "trackerStatuses must map one id to another"],
    ["a dotted id in a map", { trackerStatuses: { "a.b": "x" } }, "trackerStatuses must map one id to another"],
    ["a nested value in a map", { trackerStatuses: { "1": { a: 1 } } }, "trackerStatuses must map one id to another"],
  ])("refuses %s", (_label, updates, problem) => {
    expect(settle(updates).problem).toBe(problem);
  });

  it("takes a map of ids", () => {
    expect(settle({ trackerStatuses: { "10001": "in_progress", "712020:ab-c": "x" } }).problem).toBeNull();
  });
});

describe("what a board has connected", () => {
  it("is configured by its target or by a stored token alone", () => {
    expect(isConfigured(tracker, { trackerProject: "ABC" })).toBe(true);
    expect(isConfigured(tracker, { trackerTokenSet: true })).toBe(true);
    expect(isConfigured(tracker, { trackerHost: "https://a.example.com" })).toBe(false);
  });

  it("names what is still missing by its label", () => {
    expect(missingSettings(tracker, { trackerProject: "ABC" })).toEqual(["Token"]);
    const mapped = { ...tracker, required: ["trackerStatuses"] };
    expect(missingSettings(mapped, { trackerStatuses: {} })).toEqual(["Statuses"]);
    expect(missingSettings(mapped, { trackerStatuses: { "1": "todo" } })).toEqual([]);
  });
});

describe("externalKeyOf", () => {
  const task = { taskNumber: 7, externalRef: { source: "tracker", id: "ABC-1" } };

  it("is the reference the task carries, only when that tracker gave it", () => {
    expect(externalKeyOf(tracker, { key: "BP" }, task)).toBe("ABC-1");
    expect(externalKeyOf(tracker, { key: "BP" }, { taskNumber: 7, externalRef: { source: "trello", id: "ABC-1" } })).toBeNull();
    expect(externalKeyOf(tracker, { key: "BP" }, { taskNumber: 7 })).toBeNull();
  });

  it("is the board's own key for a connector matched on it", () => {
    expect(externalKeyOf({ ...tracker, match: { by: "task-key" } }, { key: "BP" }, task)).toBe("BP-7");
  });
});
