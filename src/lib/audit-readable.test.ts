import { describe, expect, it } from "vitest";
import { changedLine, readableAuditLine, settingLabel } from "./audit-readable";

// BP-1218: an audit row says which setting changed in words, never by its stored path
describe("readable audit lines", () => {
  it("names a changed setting by its label, and a subtree written whole by what it holds", () => {
    expect(changedLine(["pm.enabled", "pm.model"])).toBe("Changed: PM Agent, PM Model");
    expect(readableAuditLine("Changed: pm")).toBe("Changed: PM Agent Settings");
    expect(readableAuditLine("Changed: worker.enabled, doneWindowDays")).toBe(
      "Changed: Workers, Done Tasks on the Board (days, 0 is all)"
    );
  });

  it("puts words on a key this build has no label for, rather than its path", () => {
    expect(settingLabel("pm.autonomy.someNewThing")).toBe("Some New Thing");
    expect(settingLabel("constructor")).toBe("Constructor");
    expect(readableAuditLine("Changed: swimlaneField")).toBe("Changed: Swimlane Field");
  });

  it("names the instance's AI model setting in an older instance row", () => {
    expect(readableAuditLine("aiModel: openai/gpt-6-luna")).toBe("AI Model: openai/gpt-6-luna");
    expect(readableAuditLine("openrouterKey: set")).toBe("OpenRouter Key: set");
  });

  it("leaves a sentence alone, colons and commas included", () => {
    for (const line of [
      "Name: Old → New",
      "Changed: the team's deploy channel, and its events",
      "Admin console",
      "single sign-on: Google, GitHub",
      "url: https://example.com/hook",
      "state: done",
      "toString: a → b",
    ]) {
      expect(readableAuditLine(line)).toBe(line);
    }
  });
});
