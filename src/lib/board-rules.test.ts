import { expect, it } from "vitest";
import { claimedRules } from "./board-rules";

it("hands a claim the rules in their order, and counts those that break a check made since", () => {
  expect(claimedRules(undefined)).toEqual({ boardRules: [], rulesLeftOut: 0 });
  expect(claimedRules([{ text: "One." }, { text: "Two\u202E." }, { text: "Three." }])).toEqual({ boardRules: ["One.", "Three."], rulesLeftOut: 1 });
});
